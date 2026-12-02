"""Assert the pilot preserves each existing parser output envelope."""
import hashlib
import json
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from cloud_run_job import JobConfig, convert_real

class ContractsTest(unittest.TestCase):
    def config(self, mode, batch=None):
        return JobConfig('inputs/file.pdf',7,'outputs/result',hashlib.sha256(b'%PDF-test').hexdigest(),'11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',mode,batch)
    def test_chunks_preserve_v1_and_v2_contract_and_request(self):
        calls=[]
        class Fake:
            def __init__(self, **kw): calls.append(kw)
            def _initialize(self): pass
            def chunk(self,name,data,request_id,sha,**kw):
                calls.append((name,data,request_id,sha,kw)); return b'PK-zip' if kw['visual_package'] else {'schema_version':'doc-chunker/v1','request_id':request_id}
        with patch.dict(sys.modules,{'doc_chunker':types.SimpleNamespace(DocChunkerService=Fake)}):
            out,mime,metrics=convert_real(self.config('chunk-v1'),b'%PDF-test')
            self.assertEqual(json.loads(out)['schema_version'],'doc-chunker/v1');self.assertEqual(mime,'application/json')
            out,mime,metrics=convert_real(self.config('chunk-v2'),b'%PDF-test')
            self.assertEqual((out,mime),(b'PK-zip','application/vnd.doc-chunker.v2+zip'))
        self.assertTrue(calls[-1][-1]['visual_package'])
    def test_parse_envelope_is_unchanged(self):
        class Fake:
            def __init__(self, **kw): pass
            def parse(self,name,data): return {'markdown':'sample','document':{},'layout':{}}
        with patch.dict(sys.modules,{'docling_http_service':types.SimpleNamespace(RealDoclingParser=Fake)}):
            body,mime,metrics=convert_real(self.config('parse'),b'%PDF-test')
        result=json.loads(body)
        self.assertEqual(result['status'],'completed');self.assertEqual(result['result']['markdown'],'sample');self.assertEqual(mime,'application/json')
    def test_batch_envelope_uses_existing_checksum(self):
        request={'documentId':'11111111-1111-4111-8111-111111111111','contentHash':hashlib.sha256(b'%PDF-test').hexdigest()}
        def fake_run(req,path,out,**kw):
            self.assertEqual(path.read_bytes(),b'%PDF-test');return {'manifest':{'id':'m'},'files':[{'path':'x'}],'durationMs':12}
        with patch.dict(sys.modules,{'knowledge_batch_runner':types.SimpleNamespace(run_batch=fake_run),'knowledge_batch_manifest':types.SimpleNamespace(package_checksum=lambda files:'checksum')}):
            body,mime,metrics=convert_real(self.config('batch',request),b'%PDF-test')
        self.assertEqual(json.loads(body),{'manifest':{'id':'m'},'artifactChecksum':'checksum','durationMs':12});self.assertEqual(mime,'application/vnd.knowledge-batch.v1+json')
