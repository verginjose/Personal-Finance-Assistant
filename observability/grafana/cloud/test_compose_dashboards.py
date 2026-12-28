import json
import unittest

from runtime_rules import dashboards, DS


class DashboardTests(unittest.TestCase):
    def test_compose_folder(self):
        items = [item['dashboard'] for item in dashboards() if item['folderUid'] == 'varavu-compose']
        urls = {'/d/' + d['uid'] for d in items}
        self.assertEqual(len(urls), 6)
        self.assertIn('/d/varavu-runtime-compose', urls)
        for d in items:
            self.assertEqual({link['url'] for link in d['links']}, urls - {'/d/' + d['uid']})
            self.assertNotIn('kube_', json.dumps(d).replace('kube_cronjob_', ''))
            if d['uid'] == 'varavu-compose-overview':
                from runtime_rules import TEST_AGE
                panels = {p['id']: p for p in d['panels']}
                self.assertEqual(panels[13]['targets'][0]['expr'], TEST_AGE)
                self.assertIn(TEST_AGE, panels[14]['targets'][0]['expr'])
                self.assertEqual(len(panels[15]['targets']), 4)
            cells = set()
            for panel in d['panels']:
                g = panel['gridPos']
                area = {(x,y) for x in range(g['x'], g['x']+g['w'])
                        for y in range(g['y'], g['y']+g['h'])}
                self.assertFalse(area & cells, panel['title'])
                cells.update(area)
                for target in panel.get('targets', []):
                    self.assertIn('runtime="compose"', target['expr'])
                    self.assertIn(panel['datasource']['uid'], (DS, 'grafanacloud-logs'))


if __name__ == '__main__':
    unittest.main()
