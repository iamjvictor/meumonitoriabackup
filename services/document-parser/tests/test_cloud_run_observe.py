import contextlib
import io
import json
import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from cloud_run_observe import observe

class ObserveTest(unittest.TestCase):
    def test_reports_exit_and_filters_parser_output(self):
        script = "import json,sys;print('PDF private content');print(json.dumps({'event':'parser_job.completed','request_id':'11111111-1111-4111-8111-111111111111','output_bytes':5,'message':'private https://secret.invalid'}));print('PRIVATE-ERR',file=sys.stderr)"
        output=io.StringIO()
        with contextlib.redirect_stdout(output):
            code=observe([sys.executable,'-c',script], '11111111-1111-4111-8111-111111111111')
        self.assertEqual(code,0)
        self.assertNotIn('private',output.getvalue().lower())
        events=[json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([x['event'] for x in events],['job_process.started','parser_job.completed','job_process.finished'])
        self.assertEqual(events[1]['output_bytes'],5)
    def test_child_failure_is_propagated(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(observe([sys.executable,'-c','raise SystemExit(7)'],'11111111-1111-4111-8111-111111111111'),7)
