import gzip
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('loki', Path(__file__).with_name('compose-loki.py'))
loki = importlib.util.module_from_spec(spec)
spec.loader.exec_module(loki)
STAMP = '2026-12-27T16:00:00.000000123Z '
CFG = dict(url='https://logs-test.grafana.net',user='42',token='dummy')


class Logs(unittest.TestCase):
    def test_redaction(self):
        for msg in ('Authorization: Bearer xyz', 'GET /test?ticket=xyz', 'password=xyz'):
            self.assertNotIn('xyz',loki.parse(STAMP+msg)[2])
        self.assertIsNone(loki.parse(STAMP+'GET /metrics HTTP/1.1'))
        msg = json.dumps({'level':'warn','fields':{'message':'email a@b.org'},'secret':'xyz'})
        ts, level, text = loki.parse(STAMP+msg)
        self.assertEqual((level,text), ('WARN','email [email]'))
        self.assertEqual(ts%10**9,123)

    def test_push(self):
        with patch.object(loki.http.client,'HTTPSConnection') as conn:
            http=conn.return_value
            http.getresponse.return_value.status=204
            loki.post(CFG,{('edge-router','INFO'):[['1','ok']]})
            args=http.request.call_args.args
            self.assertEqual(args[:2],('POST','/loki/api/v1/push'))
            stream=json.loads(gzip.decompress(args[2]))['streams'][0]
            self.assertEqual(stream['stream'],{'runtime':'compose','level':'INFO','service':'edge-router'})
            http.getresponse.return_value.status=401
            with self.assertRaises(SystemExit):
                loki.post(CFG,{})
            for url in ['http://logs-foo.grafana.net','https://logs-example.grafana.net.example.org']:
                with self.assertRaises(SystemExit):
                    loki.post(dict(CFG,url=url),{})

    def test_retry(self):
        now=loki.parse(STAMP+'ok')[0]//10**9+10
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ,STATE_DIRECTORY=d,CREDENTIALS_DIRECTORY=d), \
                patch.object(loki.time,'time',return_value=now),patch.object(loki,'docker') as docker, \
                patch.object(loki,'post') as post:
            path=Path(d)
            (path/'compose-loki').write_text(json.dumps(CFG))
            (path/'cursor').write_text(str(now-30))
            docker.side_effect=['a'*64+' edge-router\n'+'b'*64+' portainer', STAMP+'ERROR test']*2
            post.side_effect=[OSError('offline'),None]
            with self.assertRaises(OSError):
                loki.send()
            self.assertEqual((path/'cursor').read_text(),str(now-30))
            loki.send()
            self.assertEqual((path/'cursor').read_text(),str(now-2))
            self.assertIn(('edge-router','ERROR'),post.call_args.args[1])
            self.assertEqual(docker.call_count,4)


if __name__ == '__main__':
    unittest.main()
