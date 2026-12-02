"""Opt-in local GCS emulator integration; refuses non-loopback endpoints."""
import hashlib
import os
import json
import subprocess
import sys
import unittest
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from cloud_run_job import GcsStore, JobConfig, run_job

@unittest.skipUnless(os.getenv('RUN_LOCAL_GCS_EMULATOR_TEST') == '1', 'requires explicit local emulator opt-in')
class LocalGcsTest(unittest.TestCase):
    def test_33_mib_generation_create_only_and_retry(self):
        endpoint=urlparse(os.environ.get('STORAGE_EMULATOR_HOST',''))
        self.assertIn(endpoint.hostname,('127.0.0.1','localhost','::1'))
        self.assertIn(endpoint.scheme,('http','https'))
        from google.cloud import storage
        from google.api_core.exceptions import PreconditionFailed
        client=storage.Client(project='parser-local-test')
        bucket_name='parser-local-test-'+uuid4().hex[:16]
        bucket=client.create_bucket(bucket_name)
        try:
            payload=b'%PDF-'+b'x'*(33*1024*1024-5)
            source=bucket.blob('inputs/test.pdf');source.upload_from_string(payload,if_generation_match=0);source.reload()
            config=JobConfig('inputs/test.pdf',int(source.generation),'outputs/result',hashlib.sha256(payload).hexdigest(),str(uuid4()),str(uuid4()),'chunk-v1',None)
            store=GcsStore(bucket_name,bucket_name)
            first=run_job(config,store,lambda _c,_b:(b'output','application/json'))
            second=run_job(config,store,lambda *_:self.fail('repeated conversion'))
            self.assertFalse(first.reused);self.assertTrue(second.reused);self.assertEqual(second.body,b'output')
            with self.assertRaises(PreconditionFailed): bucket.blob('outputs/result').upload_from_string(b'other',if_generation_match=0)
            self.assertEqual(bucket.blob('outputs/result').download_as_bytes(),b'output')
        finally:
            for item in client.list_blobs(bucket_name): item.delete()
            bucket.delete()

    def test_job_entrypoint_reuses_persisted_result_through_wrapper(self):
        endpoint=urlparse(os.environ.get('STORAGE_EMULATOR_HOST',''))
        self.assertIn(endpoint.hostname,('127.0.0.1','localhost','::1'))
        self.assertIn(endpoint.scheme,('http','https'))
        from google.cloud import storage
        client=storage.Client(project='parser-local-test');name='parser-cli-test-'+uuid4().hex[:16];bucket=client.create_bucket(name)
        try:
            data=b'%PDF-synthetic';source=bucket.blob('inputs/local.pdf');source.upload_from_string(data,if_generation_match=0);source.reload()
            digest='sha256:'+'f'*64
            cfg=JobConfig('inputs/local.pdf',int(source.generation),'outputs/result',hashlib.sha256(data).hexdigest(),str(uuid4()),str(uuid4()),'chunk-v1',None,image_digest=digest)
            run_job(cfg,GcsStore(name,name),lambda *_:(b'example','application/json'))
            env={**os.environ,'JOB_INPUT_BUCKET':name,'JOB_OUTPUT_BUCKET':name,'JOB_IMAGE_DIGEST':digest}
            script=Path(__file__).resolve().parents[1]/'scripts'/'cloud_run_observe.py'
            args=[sys.executable,str(script),'--input-key',cfg.input_key,'--input-generation',str(cfg.input_generation),'--output-key',cfg.output_key,'--sha256',cfg.sha256,'--document-id',cfg.document_id,'--request-id',cfg.request_id,'--mode',cfg.mode]
            result=subprocess.run(args,env=env,text=True,capture_output=True,timeout=30)
            self.assertEqual(result.returncode,0,result.stderr)
            events=[json.loads(line) for line in result.stdout.splitlines()]
            self.assertTrue(any(e['event']=='parser_job.completed' and e.get('reused') for e in events))
            self.assertEqual(events[-1]['event'],'job_process.finished')
            self.assertNotIn(name,result.stdout);self.assertNotIn('inputs/',result.stdout)
        finally:
            for item in client.list_blobs(name): item.delete()
            bucket.delete()

    def test_33_mib_batch_result_is_written_to_storage_not_http_response(self):
        endpoint=urlparse(os.environ.get('STORAGE_EMULATOR_HOST',''))
        self.assertIn(endpoint.hostname,('127.0.0.1','localhost','::1'))
        self.assertIn(endpoint.scheme,('http','https'))
        from google.cloud import storage
        client=storage.Client(project='parser-local-test');name='parser-output-test-'+uuid4().hex[:16];bucket=client.create_bucket(name)
        try:
            data=b'%PDF-synthetic';source=bucket.blob('inputs/local.pdf');source.upload_from_string(data,if_generation_match=0);source.reload()
            doc=str(uuid4());digest=hashlib.sha256(data).hexdigest();request={'documentId':doc,'contentHash':digest}
            config=JobConfig('inputs/local.pdf',int(source.generation),'outputs/batch',digest,doc,str(uuid4()),'batch',request)
            output=b'a'*(33*1024*1024)
            result=run_job(config,GcsStore(name,name),lambda *_:(output,'application/vnd.knowledge-batch.v1+json'))
            self.assertEqual(len(result.body),len(output));blob=bucket.blob('outputs/batch');blob.reload();self.assertEqual(blob.size,len(output))
            self.assertEqual(blob.metadata['output-sha256'],hashlib.sha256(output).hexdigest())
        finally:
            for item in client.list_blobs(name): item.delete()
            bucket.delete()

    def test_50_mib_input_is_read_without_http_multipart(self):
        endpoint=urlparse(os.environ.get('STORAGE_EMULATOR_HOST',''))
        self.assertIn(endpoint.hostname,('127.0.0.1','localhost','::1'))
        self.assertIn(endpoint.scheme,('http','https'))
        from google.cloud import storage
        client=storage.Client(project='parser-local-test');name='parser-input-test-'+uuid4().hex[:16];bucket=client.create_bucket(name)
        try:
            data=b'%PDF-'+b'x'*(50*1024*1024-5);source=bucket.blob('inputs/size.pdf');source.upload_from_string(data,if_generation_match=0);source.reload()
            config=JobConfig('inputs/size.pdf',int(source.generation),'outputs/result',hashlib.sha256(data).hexdigest(),str(uuid4()),str(uuid4()),'chunk-v1',None)
            result=run_job(config,GcsStore(name,name),lambda _c,payload:(str(len(payload)).encode(),'application/json'))
            self.assertEqual(result.body,b'52428800')
        finally:
            for item in client.list_blobs(name): item.delete()
            bucket.delete()
