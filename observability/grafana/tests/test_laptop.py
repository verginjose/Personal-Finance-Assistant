"""Ensure the laptop dashboard, Prometheus discovery and exporter agree."""
import json
from pathlib import Path
import re
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[3]


def read(path):
    return (ROOT / path).read_text()


def policy(path, name):
    return next(doc['spec'] for doc in yaml.safe_load_all(read(path))
                if doc['metadata']['name'] == name)


def laptop_job(config):
    return next(job for job in yaml.safe_load(config)['scrape_configs']
                if job['job_name'] == 'laptop')


class LaptopTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboard = json.loads(read('observability/grafana/dashboards/laptop.json'))
        cls.job = laptop_job(read('observability/prometheus/prometheus.yml'))
        cls.exporter = yaml.safe_load(read('k8s/system/laptop-metrics.yaml'))
        cls.pod = cls.exporter['spec']['template']['spec']

    def test_configs_are_provisioned_and_linked(self):
        rendered = yaml.safe_load(read('k8s/config/infra/prometheus-config.yaml'))
        self.assertEqual(self.job, laptop_job(rendered['data']['prometheus.yml']))
        rendered = yaml.safe_load(read('k8s/config/infra/grafana-dashboards.yaml'))['data']
        self.assertEqual(json.loads(rendered['laptop.json']), self.dashboard)
        for name in ('finance-assistant.json', 'pods.json'):
            self.assertIn('/d/' + self.dashboard['uid'],
                          [link['url'] for link in json.loads(rendered[name])['links'] if link['keepTime']])

    def test_temperature_chart_preserves_short_peaks(self):
        panels = {panel['id']: panel for panel in self.dashboard['panels']}
        tile = panels[3]['targets'][0]
        chart = panels[7]['targets'][0]
        self.assertIn('group_left(label)', tile['expr'])
        self.assertEqual(tile['legendFormat'], '{{label}}')
        self.assertEqual(chart['interval'], self.job['scrape_interval'])
        self.assertIn('max_over_time(node_hwmon_temp_celsius', chart['expr'])
        self.assertIn('[$__interval]', chart['expr'])
        self.assertIn('on(runtime, instance, chip, sensor)', chart['expr'])

    def test_runtime_handover(self):
        panels = {panel['id']: panel for panel in self.dashboard['panels']}
        for panel in panels.values():
            for target in panel.get('targets', []):
                for labels in re.findall(r'\bon\(([^)]+)\)', target['expr']):
                    self.assertIn('runtime', [label.strip() for label in labels.split(',')])
        # Both exporters observe the same physical counter. Adding their
        # separate increases can double count a gap between K3s sessions.
        writes = panels[37]['targets']
        self.assertEqual(len(writes), 2)
        for target, window in zip(writes, ('1h', '24h')):
            self.assertTrue(target['expr'].startswith(
                'increase((max by (instance, device) (node_disk_written_bytes_total'))
            self.assertIn(f'[{window}:15s]', target['expr'])

    def test_discovery_and_private_scrape_path(self):
        sd, = self.job['kubernetes_sd_configs']
        self.assertEqual(sd['role'], 'pod')
        self.assertEqual(sd['namespaces']['names'], [self.exporter['metadata']['namespace']])
        app = self.exporter['spec']['template']['metadata']['labels']['app']
        self.assertEqual(sd['selectors'], [{'role': 'pod', 'label': 'app=' + app}])
        port, = self.pod['containers'][0]['ports']
        self.assertTrue(re.fullmatch(self.job['relabel_configs'][0]['regex'], 'Running;' + port['name']))
        self.assertNotIn('hostPort', port)
        default_deny = policy('k8s/system/network-policies.yaml', 'default-deny')
        self.assertEqual(default_deny['podSelector'], {})
        self.assertEqual(default_deny['egress'], [])
        exporter = policy('k8s/system/network-policies.yaml', app)
        self.assertEqual(exporter['podSelector']['matchLabels'], {'app': app})
        self.assertEqual(exporter.get('egress', []), [])
        self.assertEqual(len(exporter['ingress']), 1)
        ports = [{'port': port['containerPort'], 'protocol': 'TCP'}]

        def peer(namespace, name):
            return {
                'namespaceSelector': {'matchLabels': {'kubernetes.io/metadata.name': namespace}},
                'podSelector': {'matchLabels': {'app': name}},
            }

        self.assertEqual(exporter['ingress'], [{
            'from': [peer('pfa', 'prometheus'), peer('pfa', 'alloy')],
            'ports': ports,
        }])
        for path, name in [('k8s/apps/network-policies.yaml', 'prometheus-ingress'),
                           ('k8s/optional/grafana-cloud/network-policy.yaml', 'alloy-egress')]:
            with self.subTest(collector=name):
                self.assertIn({'to': [peer('pfa-system', app)], 'ports': ports},
                              policy(path, name)['egress'])

    def test_exporter_reads_only_selected_host_paths(self):
        self.assertFalse(self.pod['automountServiceAccountToken'])
        self.assertFalse(self.pod.get('hostPID') or self.pod.get('hostNetwork'))
        container, = self.pod['containers']
        self.assertTrue(self.pod['securityContext']['runAsNonRoot'])
        self.assertFalse(container['securityContext'].get('privileged'))
        self.assertIn('--collector.disable-defaults', container['args'])
        self.assertIn('--path.procfs=/host/proc', container['args'])
        self.assertIn('--path.sysfs=/host/sys', container['args'])
        volumes = {v['name']: v['hostPath']['path'] for v in self.pod['volumes']}
        self.assertEqual(set(volumes.values()), {'/proc/stat', '/proc/meminfo', '/proc/loadavg',
                                                 '/sys/class/hwmon', '/sys/devices', '/proc/pressure',
                                                 '/sys/class/power_supply', '/proc/diskstats',
                                                 '/run/varavu-laptop-metrics'})
        self.assertEqual(set(volumes), {m['name'] for m in container['volumeMounts']})
        for mount in container['volumeMounts']:
            expected = '/host/metrics' if mount['name'] == 'metrics' else '/host' + volumes[mount['name']]
            self.assertEqual(mount['mountPath'], expected)
            self.assertTrue(mount['readOnly'])

    def test_all_panel_metrics_survive_relabeling(self):
        keep, = self.job['metric_relabel_configs']
        self.assertEqual(keep['action'], 'keep')
        for panel in self.dashboard['panels']:
            self.assertEqual(panel['datasource']['uid'], 'prometheus-ds')
            for query in panel['targets']:
                expr = query['expr']
                for metric, labels in re.findall(r'(node_\w+|laptop_\w+|up)\{([^}]+)\}', expr):
                    self.assertIn('job="laptop"', labels)
                    self.assertIn('instance="$laptop"', labels)
                    if metric != 'up':
                        self.assertTrue(re.fullmatch(keep['regex'], metric), metric)
                if any(prefix in expr for prefix in ('laptop_net_', 'laptop_fs_', 'laptop_gpu_temperature_celsius')):
                    self.assertIn('laptop_sample_timestamp_seconds', expr)
                    self.assertIn('< 60', expr)
                if panel['title'] in ('Hottest core', 'Peak core in range'):
                    self.assertIn('node_hwmon_sensor_label', expr)
                    self.assertIn('label=~"Core [0-9]+"', expr)
                    self.assertNotIn('or vector(0)', expr)
                if panel['title'] == 'Peak core in range':
                    self.assertIn('max_over_time', expr)
                    self.assertIn('[$__range]', expr)
                    self.assertTrue(query['instant'])
