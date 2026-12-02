"""Run one parser job and emit only a small, sanitized set of JSON events."""
from __future__ import annotations
import json
import re
import resource
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

EVENTS = {'parser_job.started','parser_job.completed','parser_job.failed','parser_job.exit','parser_job.stage'}
STAGES = {'docling_parser.conversion_started','docling_parser.text_layer_analyzed','docling_parser.converter_ready','docling_parser.conversion_finished','docling_parser.exports_finished','docling_parser.native_fast_path','docling_parser.native_fast_path_rejected','docling_parser.ocr_batch_complete'}
MODES = {'chunk-v1','chunk-v2','parse','batch'}
NUMBERS = {'input_bytes','output_bytes','duration_ms','peak_process_rss_mib','peak_child_rss_mib','queue_attempt','cloud_attempt','converter_initialization_ms','elapsed_ms','page_count','pages_with_text','native_text_chars','layout_pages','markdown_chars','native_ms','mapped_glyphs','unmapped_glyphs','picture_elements','nfkc_raw_chars','nfkc_normalized_chars','batch_start_page','batch_end_page','batch_pages','completed_batches','total_batches','batch_ms'}

def _emit(event: str, **fields: object) -> None:
    print(json.dumps({'event':event,'timestamp':datetime.now(timezone.utc).isoformat(),**fields},separators=(',',':')),flush=True)

def _filter(raw: str) -> dict | None:
    try: value=json.loads(raw)
    except (ValueError,TypeError): return None
    if not isinstance(value,dict) or value.get('event') not in EVENTS: return None
    clean={'event':value['event']}
    if value['event'] == 'parser_job.stage':
        if value.get('stage') not in STAGES: return None
        clean['stage'] = value['stage']
        if value.get('classification') in ('TEXT','MIXED','SCANNED','UNKNOWN'): clean['classification'] = value['classification']
        for key in ('ocr_enabled','force_backend_text','checkpoint_reused'):
            if type(value.get(key)) is bool: clean[key] = value[key]
    for key in ('request_id','document_id','run_id'):
        if key in value:
            try: clean[key]=str(UUID(value[key]))
            except (ValueError,TypeError,AttributeError): return None
    if value.get('mode') in MODES: clean['mode']=value['mode']
    for key in NUMBERS:
        if type(value.get(key)) in (int,float) and 0 <= value[key] < 10**15: clean[key]=value[key]
    if type(value.get('reused')) is bool: clean['reused']=value['reused']
    if re.fullmatch(r'[a-f0-9]{64}',str(value.get('output_sha256',''))): clean['output_sha256']=value['output_sha256']
    if re.fullmatch(r'[A-Z0-9_]{1,64}',str(value.get('error_code',''))): clean['error_code']=value['error_code']
    if value.get('parser_version') == '2.122.0': clean['parser_version']='2.122.0'
    return clean

def observe(command: list[str], request_id: str) -> int:
    try: request_id=str(UUID(request_id))
    except (ValueError,TypeError,AttributeError):
        _emit('job_process.failed',error_code='INVALID_ID'); return 1
    start=time.monotonic(); _emit('job_process.started',request_id=request_id)
    try:
        process=subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding='utf-8', errors='replace')
        assert process.stdout is not None
        while True:
            line=process.stdout.readline(8193)
            if not line: break
            if len(line)>8192 or not line.endswith('\n'):
                while line and not line.endswith('\n'): line=process.stdout.readline(8193)
                continue
            event=_filter(line)
            if event and event.get('request_id', request_id)==request_id:
                name=event.pop('event'); _emit(name,**event)
        process.stdout.close(); code=process.wait()
    except OSError:
        _emit('job_process.failed',request_id=request_id,error_code='LAUNCH_FAILED'); return 1
    peak=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / (1024*1024 if sys.platform=='darwin' else 1024)
    exit_code=code if code >= 0 else 128-code
    _emit('job_process.finished',request_id=request_id,exit_code=exit_code,duration_ms=round((time.monotonic()-start)*1000),peak_child_rss_mib=round(peak,2))
    return exit_code

def main() -> int:
    args=sys.argv[1:]
    try: request_id=args[args.index('--request-id')+1]
    except (ValueError,IndexError):
        _emit('job_process.failed',error_code='INVALID_ID'); return 1
    return observe([sys.executable,'-u',str(Path(__file__).with_name('cloud_run_job.py')),*args],request_id)

if __name__=='__main__': sys.exit(main())
