"""Private object based Docling job; no HTTP server or external queue consumption."""
from __future__ import annotations

import argparse
import contextlib
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import sys
import tempfile
import time
from typing import Any, Callable
from uuid import UUID

MAX_INPUT = 50 * 1024 * 1024
MAX_OUTPUT = 64 * 1024 * 1024
MAX_CHUNK_OUTPUT = 20 * 1024 * 1024
PARSER_VERSION = '2.122.0'
CONTRACT_VERSION = 'cloud-run-parser-job/v1'
LOG_STREAM = sys.stdout

class JobError(Exception):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)

@dataclass(frozen=True)
class JobConfig:
    input_key: str
    input_generation: int
    output_key: str
    sha256: str
    document_id: str
    request_id: str
    mode: str
    batch_request: dict[str, Any] | None
    enable_ocr: bool = False
    image_digest: str = 'local-test'
    run_id: str | None = None
    queue_attempt: int = 1
    cloud_attempt: int = 0

@dataclass(frozen=True)
class JobResult:
    body: bytes
    reused: bool


def _log(event: str, config: JobConfig, *, _stream: Any = None, **fields: Any) -> None:
    print(json.dumps({'event': event, 'timestamp': datetime.now(timezone.utc).isoformat(), 'request_id': config.request_id, 'document_id': config.document_id, 'run_id': config.run_id or config.request_id, 'queue_attempt': config.queue_attempt, 'cloud_attempt': config.cloud_attempt, 'mode': config.mode, **fields}, separators=(',', ':')), file=_stream or sys.stdout, flush=True)


def _object_scope(value: str, collection: str) -> str:
    if not isinstance(value, str) or len(value) > 512 or not re.fullmatch(r'[A-Za-z0-9._/\-]+', value):
        raise JobError('INVALID_OBJECT_KEY')
    parts = value.split('/')
    if any(part in ('', '.', '..') for part in parts) or collection not in parts[:-1]:
        raise JobError('INVALID_OBJECT_KEY')
    return '/'.join(parts[:parts.index(collection)])


def _validate(config: JobConfig) -> None:
    if _object_scope(config.input_key, 'inputs') != _object_scope(config.output_key, 'outputs'):
        raise JobError('INVALID_OBJECT_KEY')
    if not isinstance(config.input_generation, int) or isinstance(config.input_generation, bool) or config.input_generation < 1:
        raise JobError('INVALID_GENERATION')
    if not re.fullmatch(r'[a-f0-9]{64}', config.sha256): raise JobError('INVALID_SHA256')
    try:
        UUID(config.document_id); UUID(config.request_id); UUID(config.run_id or config.request_id)
    except (ValueError, TypeError, AttributeError): raise JobError('INVALID_ID') from None
    if type(config.queue_attempt) is not int or config.queue_attempt < 1 or type(config.cloud_attempt) is not int or config.cloud_attempt < 0: raise JobError('INVALID_ATTEMPT')
    if config.mode not in ('chunk-v1', 'chunk-v2', 'parse', 'batch'): raise JobError('INVALID_MODE')
    if (config.mode == 'batch') != isinstance(config.batch_request, dict): raise JobError('INVALID_BATCH_REQUEST')
    if config.batch_request and len(json.dumps(config.batch_request, sort_keys=True).encode()) > 16384: raise JobError('INVALID_BATCH_REQUEST')
    if config.mode == 'batch' and (config.batch_request.get('documentId') != config.document_id or str(config.batch_request.get('contentHash', '')).lower() != config.sha256):
        raise JobError('INVALID_BATCH_REQUEST')


def _fingerprint(config: JobConfig) -> str:
    material = {'contract': CONTRACT_VERSION, 'parser': PARSER_VERSION, 'input_key': config.input_key, 'generation': config.input_generation, 'sha256': config.sha256, 'document_id': config.document_id, 'request_id': config.request_id, 'run_id': config.run_id or config.request_id, 'mode': config.mode, 'batch_request': config.batch_request, 'ocr': config.enable_ocr, 'image_digest': config.image_digest}
    return hashlib.sha256(json.dumps(material, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()).hexdigest()


def _verified(existing: tuple[bytes, dict[str, str]], fingerprint: str, limit: int) -> bytes:
    body, metadata = existing
    if metadata.get('job-fingerprint') != fingerprint: raise JobError('OUTPUT_CONFLICT')
    if len(body) > limit or hashlib.sha256(body).hexdigest() != metadata.get('output-sha256'): raise JobError('OUTPUT_CORRUPT')
    return body


def run_job(config: JobConfig, store: Any, convert: Callable[[JobConfig, bytes], tuple[bytes, str] | tuple[bytes, str, dict[str, int]]]) -> JobResult:
    started = time.monotonic()
    _validate(config)
    fingerprint = _fingerprint(config)
    output_limit = MAX_CHUNK_OUTPUT if config.mode in ('chunk-v1', 'chunk-v2') else MAX_OUTPUT
    _log('parser_job.started', config, parser_version=PARSER_VERSION)
    from ocr_intervals import IntervalError
    from doc_chunker import DocChunkerError
    try:
        existing = store.get_output(config.output_key, output_limit)
        if existing is not None:
            body = _verified(existing, fingerprint, output_limit)
            _log('parser_job.completed', config, reused=True, output_bytes=len(body), output_sha256=hashlib.sha256(body).hexdigest(), duration_ms=round((time.monotonic()-started)*1000))
            return JobResult(body, True)
        data = store.read_input(config.input_key, config.input_generation, MAX_INPUT)
        if not data or len(data) > MAX_INPUT: raise JobError('INPUT_TOO_LARGE')
        if not data.startswith(b'%PDF-'): raise JobError('INVALID_PDF')
        if hashlib.sha256(data).hexdigest() != config.sha256: raise JobError('INPUT_HASH_MISMATCH')
        with open(os.devnull, 'w', encoding='utf-8') as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            converted = convert(config, data)
        output, content_type = converted[:2]
        metrics = converted[2] if len(converted) == 3 else {}
        init_ms = metrics.get('converter_initialization_ms') if isinstance(metrics, dict) else None
        safe_metrics = {'converter_initialization_ms': init_ms} if type(init_ms) is int and 0 <= init_ms < 10**12 else {}
        if not isinstance(output, bytes) or len(output) > output_limit: raise JobError('OUTPUT_TOO_LARGE')
        metadata = {
            'job-fingerprint': fingerprint,
            'output-sha256': hashlib.sha256(output).hexdigest(),
            'input-sha256': config.sha256,
            'input-generation': str(config.input_generation),
            'document-id': config.document_id,
            'request-id': config.request_id,
            'run-id': config.run_id or config.request_id,
            'mode': config.mode,
            'image-digest': config.image_digest,
            'contract-version': CONTRACT_VERSION,
            'parser-version': PARSER_VERSION,
        }
        try:
            store.create_output(config.output_key, output, metadata, content_type)
        except Exception as error:
            if not store.is_precondition_failed(error): raise
            existing = store.get_output(config.output_key, output_limit)
            if existing is None: raise JobError('OUTPUT_RACE') from None
            output = _verified(existing, fingerprint, output_limit)
            reused = True
        else: reused = False
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024 * 1024 if sys.platform == 'darwin' else 1024)
        child_rss = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / (1024 * 1024 if sys.platform == 'darwin' else 1024)
        _log('parser_job.completed', config, reused=reused, input_bytes=len(data), output_bytes=len(output), output_sha256=hashlib.sha256(output).hexdigest(), duration_ms=round((time.monotonic()-started)*1000), peak_process_rss_mib=round(rss,2), peak_child_rss_mib=round(child_rss,2), **safe_metrics)
        return JobResult(output, reused)
    except Exception as error:
        code = error.code if isinstance(error, (JobError, IntervalError, DocChunkerError)) else 'JOB_FAILED'
        _log('parser_job.failed', config, error_code=code, duration_ms=round((time.monotonic()-started)*1000))
        raise JobError(code) from None


def convert_real(
    config: JobConfig, data: bytes, *, checkpoints: Any | None = None,
) -> tuple[bytes, str, dict[str, int]]:
    from ocr_intervals import DEFAULT_TIMEOUT_SECONDS, OCRIntervals, interval_size

    started = time.monotonic()
    allowed_events = {
        'docling_parser.conversion_started', 'docling_parser.text_layer_analyzed', 'docling_parser.converter_ready',
        'docling_parser.conversion_finished', 'docling_parser.exports_finished', 'docling_parser.native_fast_path',
        'docling_parser.native_fast_path_rejected', 'docling_parser.ocr_batch_complete',
    }
    def stage(event: str, payload: dict[str, Any]) -> None:
        if event not in allowed_events:
            return
        safe = {key: value for key, value in payload.items() if key in {'page_count', 'pages_with_text', 'native_text_chars', 'ocr_enabled', 'force_backend_text', 'layout_pages', 'markdown_chars', 'native_ms', 'mapped_glyphs', 'unmapped_glyphs', 'picture_elements', 'nfkc_raw_chars', 'nfkc_normalized_chars', 'batch_start_page', 'batch_end_page', 'batch_pages', 'completed_batches', 'total_batches', 'batch_ms', 'checkpoint_reused'} and (type(value) in (int, bool))}
        if payload.get('classification') in ('TEXT', 'MIXED', 'SCANNED', 'UNKNOWN'):
            safe['classification'] = payload['classification']
        _log('parser_job.stage', config, _stream=LOG_STREAM, stage=event, elapsed_ms=round((time.monotonic()-started)*1000), **safe)

    def convert_intervals(input_path: Path, analysis: Any, *, review_threshold: float | None = None) -> Any:
        converter = OCRIntervals(
            checkpoints=checkpoints, scope=_fingerprint(config),
            batch_pages=interval_size(analysis.largest_page_area_points),
            stage=stage, deadline=started + DEFAULT_TIMEOUT_SECONDS,
        )
        return converter.convert(
            input_path, page_count=analysis.page_count, force_backend_text=analysis.force_backend_text, review_threshold=review_threshold,
        )

    options: dict[str, Any] = {'enable_ocr': config.enable_ocr}
    if checkpoints is not None and config.enable_ocr:
        options['ocr_intervals'] = convert_intervals
    if config.mode in ('chunk-v1', 'chunk-v2'):
        from doc_chunker import DocChunkerService
        service = DocChunkerService(**options)
        metrics = {}
        if 'ocr_intervals' not in options:
            initialized = time.monotonic()
            service._initialize()
            metrics = {'converter_initialization_ms': round((time.monotonic() - initialized) * 1000)}
        result = service.chunk('input.pdf', data, config.request_id, config.sha256, visual_package=config.mode == 'chunk-v2')
        if isinstance(result, bytes):
            return result, 'application/vnd.doc-chunker.v2+zip', metrics
        return json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode(), 'application/json', metrics
    if config.mode == 'parse':
        from docling_http_service import RealDoclingParser
        result = RealDoclingParser(**options, boundary_logger=stage).parse('input.pdf', data)
        return json.dumps({'status':'completed','inputSha256':config.sha256,'result':result}, ensure_ascii=False, separators=(',', ':')).encode(), 'application/json', {}
    from knowledge_batch_runner import run_batch
    from knowledge_batch_manifest import package_checksum
    with tempfile.TemporaryDirectory(prefix='parser-job-') as directory:
        root = Path(directory); input_file = root / 'input.pdf'; input_file.write_bytes(data)
        result = run_batch(config.batch_request, input_file, root / 'output', max_response_bytes=MAX_OUTPUT)
        response = {'manifest':result['manifest'], 'artifactChecksum':package_checksum(result['files']), 'durationMs':result['durationMs']}
        return json.dumps(response, ensure_ascii=False, separators=(',', ':')).encode(), 'application/vnd.knowledge-batch.v1+json', {'converter_initialization_ms': result['manifest'].get('converterInitializationMs')}


class GcsStore:
    def __init__(self, input_bucket: str, output_bucket: str):
        from google.cloud import storage
        from google.api_core.exceptions import NotFound, PreconditionFailed
        self.client = storage.Client(); self.input_bucket = self.client.bucket(input_bucket); self.output_bucket = self.client.bucket(output_bucket)
        self.not_found = NotFound; self.precondition_failed = PreconditionFailed

    def read_input(self, key: str, generation: int, limit: int) -> bytes:
        blob = self.input_bucket.blob(key, generation=generation)
        blob.reload(if_generation_match=generation)
        if blob.size is None or blob.size > limit: raise JobError('INPUT_TOO_LARGE')
        data = blob.download_as_bytes(if_generation_match=generation, checksum='auto')
        if len(data) > limit: raise JobError('INPUT_TOO_LARGE')
        return data

    def get_output(self, key: str, limit: int) -> tuple[bytes, dict[str, str]] | None:
        blob = self.output_bucket.blob(key)
        try: blob.reload()
        except self.not_found: return None
        if blob.size is None or blob.size > limit: raise JobError('OUTPUT_TOO_LARGE')
        generation = blob.generation
        return blob.download_as_bytes(if_generation_match=generation, checksum='auto'), dict(blob.metadata or {})

    def create_output(self, key: str, body: bytes, metadata: dict[str, str], content_type: str) -> None:
        blob = self.output_bucket.blob(key); blob.metadata = metadata
        blob.upload_from_string(body, content_type=content_type, if_generation_match=0, checksum='auto')

    def is_precondition_failed(self, error: Exception) -> bool:
        return isinstance(error, self.precondition_failed)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-key', required=True); parser.add_argument('--input-generation', type=int, required=True)
    parser.add_argument('--output-key', required=True); parser.add_argument('--sha256', required=True)
    parser.add_argument('--document-id', required=True); parser.add_argument('--request-id', required=True)
    parser.add_argument('--run-id'); parser.add_argument('--queue-attempt', type=int, default=1)
    parser.add_argument('--mode', required=True, choices=['chunk-v1','chunk-v2','parse','batch'])
    args = parser.parse_args()
    try:
        digest = os.environ.get('JOB_IMAGE_DIGEST','')
        if not re.fullmatch(r'sha256:[a-f0-9]{64}', digest): raise JobError('IMAGE_DIGEST_REQUIRED')
        buckets = (os.environ.get('JOB_INPUT_BUCKET',''), os.environ.get('JOB_OUTPUT_BUCKET',''))
        if not all(re.fullmatch(r'[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]', b) for b in buckets): raise JobError('INVALID_BUCKET')
        raw_ocr=os.environ.get('DOCUMENT_PARSER_ENABLE_OCR','false').lower()
        if raw_ocr not in ('true','false'): raise JobError('INVALID_OCR_CONFIGURATION')
        batch = json.loads(os.environ.get('JOB_BATCH_REQUEST','null'))
        config=JobConfig(args.input_key,args.input_generation,args.output_key,args.sha256,args.document_id,args.request_id,args.mode,batch,raw_ocr=='true',digest,args.run_id,args.queue_attempt,int(os.environ.get('CLOUD_RUN_TASK_ATTEMPT','0')))
        _validate(config)
        from ocr_intervals import ObjectCheckpoints
        store = GcsStore(*buckets)
        run_job(config, store, partial(convert_real, checkpoints=ObjectCheckpoints(store, prefix=_object_scope(config.output_key, 'outputs'))))
        return 0
    except Exception as error:
        code = error.code if isinstance(error, JobError) else 'JOB_CONFIGURATION_OR_STORAGE_FAILED'
        print(json.dumps({'event':'parser_job.exit','error_code':code}), flush=True)
        return 1

if __name__ == '__main__':
    sys.exit(main())
