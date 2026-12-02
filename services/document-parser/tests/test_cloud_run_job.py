"""Pilot job contract tests use synthetic objects and no cloud resources."""
import contextlib
import hashlib
import io
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from cloud_run_job import JobConfig, JobError, run_job

class Exists(Exception):
    pass

class FakeStore:
    def __init__(self, body):
        self.input = body
        self.outputs = {}
        self.uploads = 0
    def read_input(self, key, generation, limit):
        if generation != 7: raise JobError('INPUT_GENERATION_MISMATCH')
        if len(self.input) > limit: raise JobError('INPUT_TOO_LARGE')
        return self.input
    def get_output(self, key, limit):
        return self.outputs.get(key)
    def create_output(self, key, body, metadata, content_type):
        if key in self.outputs: raise Exists()
        self.outputs[key] = (body, metadata)
        self.uploads += 1
    def is_precondition_failed(self, error): return isinstance(error, Exists)

class JobTests(unittest.TestCase):
    def config(self, body, **changes):
        values = dict(input_key='inputs/test.pdf', input_generation=7, output_key='outputs/result', sha256=hashlib.sha256(body).hexdigest(), document_id='11111111-1111-4111-8111-111111111111', request_id='22222222-2222-4222-8222-222222222222', mode='chunk-v1', batch_request=None)
        values.update(changes)
        return JobConfig(**values)

    def test_33_and_50_mib_pass_as_objects_no_http_multipart(self):
        for size in (33 * 1024 * 1024, 50 * 1024 * 1024):
            body = b'%PDF-' + b'x' * (size - 5)
            store = FakeStore(body)
            with contextlib.redirect_stdout(io.StringIO()):
                result = run_job(self.config(body), store, lambda config, data: (json.dumps({'len':len(data)}).encode(), 'application/json'))
            self.assertEqual(json.loads(result.body)['len'], size)
            self.assertEqual(store.uploads, 1)

    def test_job_accepts_paired_private_prefix_and_rejects_scope_mismatch(self):
        body = b'%PDF-test'
        store = FakeStore(body)
        config = self.config(body, input_key='isolated/case/inputs/test.pdf', output_key='isolated/case/outputs/result')
        result = run_job(config, store, lambda *_: (b'complete', 'application/json'))
        self.assertEqual(result.body, b'complete')
        with self.assertRaises(JobError):
            run_job(self.config(body, input_key=config.input_key), store, lambda *_: self.fail('invalid scope'))

    def test_hash_size_and_object_keys_rejected_before_output(self):
        body=b'%PDF-good'; store=FakeStore(body)
        for config in (self.config(body, sha256='0'*64), self.config(body, input_key='inputs/../other'), self.config(body, output_key='inputs/output')):
            with self.assertRaises(JobError): run_job(config, store, lambda c,d: (b'bad','application/json'))
        self.assertEqual(store.uploads, 0)
        huge=FakeStore(b'%PDF-'+b'x'*(50*1024*1024))
        with self.assertRaises(JobError): run_job(self.config(huge.input),huge,lambda c,d:(b'bad','application/json'))

    def test_retry_reuses_verified_artifact_and_rejects_conflict_or_corruption(self):
        body=b'%PDF-good'; store=FakeStore(body); calls=[]
        def convert(c,d): calls.append(1); return b'valid', 'application/json'
        config=self.config(body)
        run_job(config,store,convert);run_job(config,store,convert)
        self.assertEqual((store.uploads,len(calls)),(1,1))
        with self.assertRaises(JobError): run_job(self.config(body,mode='parse'),store,convert)
        artifact,meta=store.outputs[config.output_key];store.outputs[config.output_key]=(artifact+b'x',meta)
        with self.assertRaises(JobError): run_job(config,store,convert)

    def test_race_reuses_only_matching_completed_result(self):
        body=b'%PDF-good'
        class Race(FakeStore):
            def create_output(self, key, output, metadata, content_type):
                self.outputs[key]=(output,metadata)
                raise Exists()
        result=run_job(self.config(body),Race(body),lambda c,d:(b'same','application/json'))
        self.assertTrue(result.reused);self.assertEqual(result.body,b'same')

    def test_chunk_response_limit_is_preserved(self):
        body=b'%PDF-good';store=FakeStore(body)
        with self.assertRaises(JobError) as error:
            run_job(self.config(body),store,lambda c,d:(b'x'*(20*1024*1024+1),'application/json'))
        self.assertEqual(error.exception.code,'OUTPUT_TOO_LARGE');self.assertEqual(store.uploads,0)

    def test_failure_after_upload_can_be_retried_without_duplicate(self):
        body=b'%PDF-good'
        class LostResponse(FakeStore):
            def create_output(self, key, output, metadata, content_type):
                super().create_output(key, output, metadata, content_type)
                raise ConnectionError('do not log private URI')
        store=LostResponse(body); calls=[]
        def convert(c,d): calls.append(1); return b'valid', 'application/json'
        with self.assertRaises(JobError): run_job(self.config(body),store,convert)
        result=run_job(self.config(body),store,convert)
        self.assertTrue(result.reused); self.assertEqual((store.uploads,len(calls)),(1,1))

    def test_generation_mismatch_and_input_corruption_do_not_publish(self):
        body=b'%PDF-good';store=FakeStore(body)
        with self.assertRaises(JobError): run_job(self.config(body,input_generation=8),store,lambda c,d:(b'x','application/json'))
        self.assertEqual(store.uploads,0)

    def test_retry_attempt_is_observable_but_keeps_same_idempotency(self):
        body=b'%PDF-good';store=FakeStore(body);capture=io.StringIO()
        first=self.config(body,run_id='33333333-3333-4333-8333-333333333333',queue_attempt=1)
        retry=self.config(body,run_id=first.run_id,queue_attempt=2)
        with contextlib.redirect_stdout(capture):
            run_job(first,store,lambda c,d:(b'valid','application/json'))
            result=run_job(retry,store,lambda c,d:(_ for _ in ()).throw(RuntimeError('should not execute')))
        self.assertTrue(result.reused)
        events=[json.loads(line) for line in capture.getvalue().splitlines()]
        self.assertEqual(events[-1]['run_id'],first.run_id)
        self.assertEqual(events[-1]['queue_attempt'],2)

    def test_storage_failure_does_not_log_credentials(self):
        body=b'%PDF-test'
        class Fail(FakeStore):
            def read_input(self, *args): raise RuntimeError('token=PRIVATE-SECRET gs://private/path')
        capture=io.StringIO()
        with contextlib.redirect_stdout(capture), self.assertRaises(JobError):
            run_job(self.config(body),Fail(body),lambda c,d:(b'x','application/json'))
        self.assertNotIn('PRIVATE-SECRET',capture.getvalue());self.assertNotIn('gs://',capture.getvalue())

    def test_parser_failure_does_not_publish_and_log_contains_no_content_or_key(self):
        body=b'%PDF-PRIVATE-CONTENT'; store=FakeStore(body); capture=io.StringIO()
        def fail(c,d): raise RuntimeError('PRIVATE-CONTENT https://secret.invalid/a')
        with contextlib.redirect_stdout(capture), self.assertRaises(JobError): run_job(self.config(body),store,fail)
        self.assertEqual(store.uploads,0)
        self.assertNotIn('PRIVATE-CONTENT',capture.getvalue());self.assertNotIn('secret.invalid',capture.getvalue())

if __name__ == '__main__': unittest.main()
