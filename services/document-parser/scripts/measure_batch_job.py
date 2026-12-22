"""Run one Cloud Run Job execution (inspect or batch) locally and report cgroup memory/time.

Meant to run inside the parser image with the same limits as the Cloud Run Job, e.g.:
  docker run --rm --memory 4g --memory-swap 4g --cpus 2 --tmpfs /tmp \
    -v $PWD/scripts:/app/scripts:ro -v BOOK_DIR:/data:ro -v OUT_DIR:/out \
    --entrypoint python IMAGE /app/scripts/measure_batch_job.py batch --start 1 --end 10

The original is copied into /tmp (tmpfs counts against the container memory, as Cloud Run's in-memory
/tmp does) unless --mount-in-place is given (simulates a Cloud Storage FUSE mount: read where it lives).
Only counts and timings are printed; no document text, file names or URLs.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import time
import uuid
from dataclasses import asdict
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from cloud_run_job import JobConfig, JobError, run_job, convert_real  # noqa: E402
from knowledge_profile import KnowledgeProfile  # noqa: E402

DOCUMENT_ID = "11111111-1111-4111-8111-111111111111"
RUN_ID = "22222222-2222-4222-8222-222222222222"


class LocalStore:
    def __init__(self, source: Path, out: Path, in_place: bool):
        self.source, self.out, self.in_place = source, out, in_place

    def read_input_to_file(self, key, generation, limit, target: Path) -> Path:
        if self.source.stat().st_size > limit:
            raise JobError("INPUT_TOO_LARGE")
        if self.in_place:
            return self.source
        with self.source.open("rb") as src, target.open("wb") as dst:
            shutil.copyfileobj(src, dst, 8 * 1024 * 1024)
        return target

    def read_input(self, key, generation, limit):
        raise AssertionError("file modes must not load the whole input in memory")

    def get_output(self, key, limit):
        return None

    def create_output(self, key, body, metadata, content_type):
        path = self.out / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)

    def write_error(self, key, body):
        self.create_output(key, body, {}, "application/json")

    def is_precondition_failed(self, error):
        return False


def cgroup_value(name: str) -> str | None:
    try:
        return Path("/sys/fs/cgroup", name).read_text().strip()
    except OSError:
        return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["inspect", "batch"])
    parser.add_argument("--input", default="/data/book.pdf")
    parser.add_argument("--out", default="/out")
    parser.add_argument("--start", type=int, default=1)
    parser.add_argument("--end", type=int, default=1)
    parser.add_argument("--sha256", default="")
    parser.add_argument("--max-input-bytes", type=int, default=500 * 1000 * 1000)
    parser.add_argument("--mount-in-place", action="store_true")
    args = parser.parse_args()

    source = Path(args.input)
    out = Path(args.out)
    profile = KnowledgeProfile.from_env()
    sha = args.sha256
    request = None
    if args.mode == "batch":
        if not sha:
            digest = hashlib.sha256()
            with source.open("rb") as handle:
                for block in iter(lambda: handle.read(8 << 20), b""):
                    digest.update(block)
            sha = digest.hexdigest()
        request = {
            "documentId": DOCUMENT_ID, "runId": RUN_ID, "contentHash": sha,
            "configurationHash": profile.digest(), "pageStart": args.start, "pageEnd": args.end,
            "profile": asdict(profile),
        }
    key = f"outputs/{args.mode}-{args.start}-{args.end}.json"
    config = JobConfig(
        "originals/book.pdf", 1, key, sha, DOCUMENT_ID, str(uuid.uuid4()), args.mode, request,
        enable_ocr=profile.do_ocr, run_id=RUN_ID, source_bucket="local-originals", max_input=args.max_input_bytes,
    )
    started = time.monotonic()
    error_code = None
    body = b""
    try:
        body = run_job(config, LocalStore(source, out, args.mount_in_place), convert_real).body
    except JobError as error:
        error_code = error.code
    duration_ms = round((time.monotonic() - started) * 1000)
    peak = cgroup_value("memory.peak")
    events = dict(line.split() for line in (cgroup_value("memory.events") or "").splitlines() if line)
    report = {
        "mode": args.mode, "pageStart": args.start, "pageEnd": args.end, "inPlace": args.mount_in_place,
        "durationMs": duration_ms, "cgroupPeakBytes": int(peak) if peak and peak.isdigit() else None,
        "oomKill": int(events.get("oom_kill", 0)), "errorCode": error_code,
    }
    if body and args.mode == "batch":
        payload = json.loads(body)
        manifest = payload["manifest"]
        statuses: dict[str, int] = {}
        for page in manifest["pages"]:
            statuses[page["status"]] = statuses.get(page["status"], 0) + 1
        report.update({
            "pageStatuses": statuses, "converterInitializationMs": manifest.get("converterInitializationMs"),
            "conversionMs": manifest.get("conversionMs"), "childPeakRssBytes": manifest.get("peakRssBytes"),
            "outputBytes": len(body),
            # Parser error messages are fixed templates (no document text); shown only for failed pages.
            "failedPages": {str(p["pageNumber"]): p["errors"][:1] for p in manifest["pages"] if p["status"] == "FAILED"},
        })
    elif body:
        payload = json.loads(body)
        report.update({"pageCount": payload["pageCount"], "contentHash": payload["contentHash"], "sizeBytes": payload["sizeBytes"],
                       "pagesWithoutNativeText": sum(1 for p in payload["pages"] if not p["nativeCharacterCount"])})
    print(json.dumps(report), flush=True)
    return 0 if error_code is None else 2


if __name__ == "__main__":
    raise SystemExit(main())
