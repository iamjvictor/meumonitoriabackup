"""Large-book job inputs: original by reference, streamed hashing, inspect mode and failure codes.

Synthetic PDFs only; no cloud resources and no real documents.
"""
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
from cloud_run_job import (  # noqa: E402
    MAX_INPUT, MAX_INPUT_CEILING, JobConfig, JobError, _batch_error_code, _validate, convert_real, max_input_bytes, run_job,
)
import knowledge_batch_runner as runner  # noqa: E402

DOC = '11111111-1111-4111-8111-111111111111'
REQ = '22222222-2222-4222-8222-222222222222'


def tiny_pdf() -> bytes:
    from generate_large_book_pdf import build
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'book.pdf'
        build(path, 3, 2, 60, 50, 7)
        return path.read_bytes()


class FileStore:
    def __init__(self, body: bytes):
        self.body = body; self.outputs = {}; self.errors = {}; self.bytes_reads = 0
    def read_input_to_file(self, key, generation, limit, target):
        if len(self.body) > limit: raise JobError('INPUT_TOO_LARGE')
        target.write_bytes(self.body); return target
    def read_input(self, key, generation, limit):
        self.bytes_reads += 1; return self.body
    def get_output(self, key, limit): return self.outputs.get(key)
    def create_output(self, key, body, metadata, content_type): self.outputs[key] = (body, metadata)
    def write_error(self, key, body): self.errors[key] = json.loads(body)
    def is_precondition_failed(self, error): return False


def config(mode='inspect', sha='', **overrides):
    values = dict(input_key='originals/doc/abc.pdf', input_generation=3, output_key='outputs/doc/out.bin', sha256=sha,
                  document_id=DOC, request_id=REQ, mode=mode, batch_request=None, source_bucket='originals-bucket')
    values.update(overrides)
    return JobConfig(**values)


class MaxInputTests(unittest.TestCase):
    def test_defaults_and_bounds(self):
        self.assertEqual(max_input_bytes(None), MAX_INPUT)
        self.assertEqual(max_input_bytes(''), MAX_INPUT)
        self.assertEqual(max_input_bytes('524288000'), 524288000)
        for raw in ('-1', '1e9', '1023', str(MAX_INPUT_CEILING + 1), 'abc'):
            with self.assertRaises(JobError): max_input_bytes(raw)


class ValidationTests(unittest.TestCase):
    def test_reference_allows_original_key_outside_inputs(self):
        _validate(config())

    def test_reference_rejects_legacy_modes_and_traversal(self):
        with self.assertRaises(JobError) as caught: _validate(config(mode='parse', sha='a' * 64))
        self.assertEqual(caught.exception.code, 'INVALID_MODE')
        with self.assertRaises(JobError) as caught: _validate(config(input_key='originals/../inputs/x.pdf'))
        self.assertEqual(caught.exception.code, 'INVALID_OBJECT_KEY')
        with self.assertRaises(JobError): _validate(config(output_key='other/out.bin'))
        with self.assertRaises(JobError) as caught: _validate(config(source_bucket='Bad_Bucket'))
        self.assertEqual(caught.exception.code, 'INVALID_BUCKET')

    def test_unknown_hash_only_for_inspect(self):
        with self.assertRaises(JobError) as caught:
            _validate(config(mode='batch', batch_request={'documentId': DOC, 'contentHash': ''}))
        self.assertEqual(caught.exception.code, 'INVALID_SHA256')

    def test_legacy_scope_rule_unchanged_without_reference(self):
        with self.assertRaises(JobError):
            _validate(config(source_bucket=None, sha='a' * 64, mode='parse'))


class StreamedInputTests(unittest.TestCase):
    def setUp(self):
        self.pdf = tiny_pdf(); self.sha = hashlib.sha256(self.pdf).hexdigest()

    def test_inspect_streams_and_reports_pages_without_text(self):
        store = FileStore(self.pdf)
        body = run_job(config(), store, convert_real).body
        result = json.loads(body)
        self.assertEqual(store.bytes_reads, 0)
        self.assertEqual(result['schemaVersion'], 'knowledge-inspect-v1')
        self.assertEqual(result['contentHash'], self.sha)
        self.assertEqual(result['sizeBytes'], len(self.pdf))
        self.assertEqual(result['pageCount'], 3)
        self.assertGreater(result['pages'][0]['nativeCharacterCount'], 0)
        self.assertEqual(result['pages'][1]['nativeCharacterCount'], 0)
        self.assertEqual(set(result['pages'][0]), {'pageNumber', 'widthPoints', 'heightPoints', 'nativeCharacterCount'})
        self.assertEqual(store.outputs['outputs/doc/out.bin'][1]['input-sha256'], self.sha)

    def test_hash_mismatch_writes_content_free_marker(self):
        store = FileStore(self.pdf)
        with self.assertRaises(JobError) as caught: run_job(config(sha='b' * 64), store, convert_real)
        self.assertEqual(caught.exception.code, 'INPUT_HASH_MISMATCH')
        marker = store.errors['outputs/doc/out.bin.error']
        self.assertEqual(set(marker), {'errorCode', 'jobFingerprint'})
        self.assertEqual(marker['errorCode'], 'INPUT_HASH_MISMATCH')

    def test_limit_and_header(self):
        with self.assertRaises(JobError) as caught: run_job(config(max_input=1024), FileStore(self.pdf), convert_real)
        self.assertEqual(caught.exception.code, 'INPUT_TOO_LARGE')
        with self.assertRaises(JobError) as caught: run_job(config(), FileStore(b'NOTPDF' + self.pdf), convert_real)
        self.assertEqual(caught.exception.code, 'INVALID_PDF')

    def test_batch_receives_a_path_not_bytes(self):
        seen = {}
        def convert(cfg, data):
            seen['type'] = type(data).__name__; seen['size'] = data.stat().st_size
            return b'{}', 'application/vnd.knowledge-batch.v1+json'
        request = {'documentId': DOC, 'contentHash': self.sha}
        run_job(config(mode='batch', sha=self.sha, batch_request=request), FileStore(self.pdf), convert)
        self.assertTrue(seen['type'].endswith('Path'))
        self.assertEqual(seen['size'], len(self.pdf))

    def test_converter_failure_codes_reach_marker(self):
        store = FileStore(self.pdf)
        def convert(cfg, data): raise runner.BatchProcessKilledError('processo encerrado por sinal 9')
        request = {'documentId': DOC, 'contentHash': self.sha}
        with self.assertRaises(JobError) as caught:
            run_job(config(mode='batch', sha=self.sha, batch_request=request), store, convert)
        self.assertEqual(caught.exception.code, 'BATCH_PROCESS_KILLED')
        self.assertEqual(store.errors['outputs/doc/out.bin.error']['errorCode'], 'BATCH_PROCESS_KILLED')


class ErrorCodeTests(unittest.TestCase):
    def test_classification(self):
        self.assertEqual(_batch_error_code(runner.BatchTimeoutError('x')), 'BATCH_TIMEOUT')
        self.assertEqual(_batch_error_code(TimeoutError('x')), 'BATCH_TIMEOUT')
        self.assertEqual(_batch_error_code(MemoryError()), 'BATCH_OUT_OF_MEMORY')
        self.assertEqual(_batch_error_code(runner.BatchOutputTooLargeError('x')), 'OUTPUT_TOO_LARGE')
        self.assertEqual(_batch_error_code(runner.BatchProcessFailedError('x')), 'BATCH_PROCESS_FAILED')
        self.assertEqual(_batch_error_code(ValueError('texto livre')), 'JOB_FAILED')

    def test_runner_errors_keep_legacy_base_classes(self):
        self.assertTrue(issubclass(runner.BatchTimeoutError, TimeoutError))
        self.assertTrue(issubclass(runner.BatchOutputTooLargeError, ValueError))
        self.assertTrue(issubclass(runner.BatchProcessKilledError, RuntimeError))

    def test_file_hash_matches_bytes_hash(self):
        with tempfile.NamedTemporaryFile() as handle:
            handle.write(b'%PDF-' + b'x' * (3 << 20)); handle.flush()
            self.assertEqual(runner._file_sha256(Path(handle.name)), hashlib.sha256(Path(handle.name).read_bytes()).hexdigest())


class GeneratorTests(unittest.TestCase):
    def test_generator_cli_writes_requested_pages(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'b.pdf'
            subprocess.run([sys.executable, str(SCRIPTS / 'generate_large_book_pdf.py'), str(target), '--pages', '4', '--dpi', '50'], check=True, capture_output=True)
            from pypdfium2 import PdfDocument
            document = PdfDocument(str(target))
            try: self.assertEqual(len(document), 4)
            finally: document.close()


if __name__ == '__main__':
    unittest.main()
