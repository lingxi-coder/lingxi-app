"""Optional integration test against the pinned native development Collector."""
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import unittest
from urllib.request import Request

from run_agent_smoke import LOCAL_HTTP, collector_endpoints, reserve_collector_config, wait_health
from verify_capture import flatten, records


class CollectorEndpointTests(unittest.TestCase):
    def test_new_ports_are_never_rewritten_as_default_ports(self):
        template = "grpc:4317 http:4318 health:13133 unrelated:43180"
        self.assertEqual(collector_endpoints(template, 43189, 51234, 43170),
                         "grpc:43189 http:51234 health:43170 unrelated:43180")

    def test_three_distinct_ports_stay_reserved_during_fixture_setup(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'collector.yaml'
            with reserve_collector_config(config) as ports:
                self.assertEqual(len(set(ports)), 3)
                for number in ports:
                    self.assertIn(f":{number}\n", config.read_text())
                    with socket.socket() as probe, self.assertRaises(OSError):
                        probe.bind(("127.0.0.1", number))


@unittest.skipUnless(os.environ.get('OTELCOL_CONTRIB'), 'Set OTELCOL_CONTRIB to run the native Collector regression')
class CollectorSchemaTests(unittest.TestCase):
    def test_keeps_hook_phases_and_failure_classes_without_private_fields(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config_path = root / 'collector.yaml'
            log_path = root / 'collector.log'
            with log_path.open('w') as log:
                with reserve_collector_config(config_path) as (_, http, health):
                    env = {**os.environ, 'LINGXI_OTEL_BIND_ADDRESS': '127.0.0.1', 'LINGXI_OTEL_OUTPUT_DIR': str(root)}
                process = subprocess.Popen([os.environ['OTELCOL_CONTRIB'], '--config', str(config_path)], env=env, stdout=log, stderr=log)
                try:
                    try:
                        wait_health(f'http://127.0.0.1:{health}/', process)
                    except RuntimeError as exc:
                        # Only startup diagnostics, before sending any fixture payloads.
                        tail = log_path.read_text(errors='replace')[-2000:]
                        raise RuntimeError(f"{exc}\n{tail}") from exc
                    def attrs(**values):
                        return [{'key': key, 'value': {'stringValue': value}} for key, value in values.items()]
                    points = [{'asInt': '1', 'timeUnixNano': str(time.time_ns()),
                               'attributes': attrs(phase=phase, tool_name='Read', prompt='PRIVATE_CANARY')}
                              for phase in ('pre', 'post')]
                    logs = [{'timeUnixNano': str(time.time_ns()), 'body': {'stringValue': 'PRIVATE_CANARY'},
                             'attributes': attrs(error_kind=kind, prompt='PRIVATE_CANARY')}
                            for kind in ('network', 'rate_limited')]
                    payloads = {
                        'metrics': {'resourceMetrics': [{'scopeMetrics': [{'metrics': [{'name': 'hook.count', 'sum': {'aggregationTemporality': 2, 'isMonotonic': True, 'dataPoints': points}}]}]}]},
                        'logs': {'resourceLogs': [{'scopeLogs': [{'logRecords': logs}]}]},
                    }
                    for signal, payload in payloads.items():
                        request = Request(f'http://127.0.0.1:{http}/v1/{signal}', data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
                        with LOCAL_HTTP.open(request, timeout=5) as response:
                            self.assertEqual(response.status, 200)
                finally:
                    process.terminate()
                    process.wait(timeout=10)
            metrics = flatten(records(root, 'metrics'), 'resourceMetrics', 'scopeMetrics', 'metrics', None)
            exported_points = metrics[0]['sum']['dataPoints']
            exported_logs = flatten(records(root, 'logs'), 'resourceLogs', 'scopeLogs', 'logRecords', None)
            def values(items, key):
                return {attr['value']['stringValue'] for item in items for attr in item.get('attributes', []) if attr['key'] == key}
            self.assertEqual(values(exported_points, 'phase'), {'pre', 'post'})
            self.assertEqual(values(exported_logs, 'error_kind'), {'network', 'rate_limited'})
            self.assertNotIn('PRIVATE_CANARY', json.dumps([metrics, exported_logs]))


if __name__ == '__main__':
    unittest.main()
