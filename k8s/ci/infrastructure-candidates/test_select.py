import unittest
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("candidate_selector", Path(__file__).with_name("select_candidates.py"))
selector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(selector)

class SelectionTests(unittest.TestCase):
    def test_manual(self):
        for name in selector.COMPONENTS:
            self.assertEqual(selector.select("workflow_dispatch", "refs/heads/master", name, []), [name])
        with self.assertRaises(ValueError):
            selector.select("workflow_dispatch", "", "../bad", [])

    def test_no_publish_on_pr_or_master(self):
        for event, ref in [("pull_request", "refs/pull/1/merge"), ("push", "refs/heads/master")]:
            self.assertEqual(selector.select(event, ref, "", [selector.WORKFLOW]), [])

    def test_maintenance_branch_paths(self):
        for name, cfg in selector.COMPONENTS.items():
            if not cfg["branch"]:
                continue
            self.assertEqual(selector.select("push", "refs/heads/" + cfg["branch"], "", [cfg["context"] + "/Dockerfile"]), [name])
            self.assertEqual(selector.select("push", "refs/heads/unrelated", "", [cfg["context"] + "/Dockerfile"]), [])
        ref = "refs/heads/security/code-scanning-remediation-20261203"
        self.assertEqual(selector.select("push", ref, "", [selector.WORKFLOW]), ["registry-gc", "runner"])
        self.assertEqual(selector.select("push", ref, "", ["k8s/ci/runner-image/README.md"]), [])

    def test_scan_partition_and_gate(self):
        matrix = selector.matrices(list(selector.COMPONENTS))
        self.assertEqual({r["component"] for r in matrix["sarif"]}, {"buildkit", "postgres", "registry-gc", "runner"})
        self.assertEqual({r["component"] for r in matrix["json"]}, {"grafana", "rabbitmq", "registry-os"})
        self.assertEqual([r["component"] for r in matrix["sarif"] if r["strict"]], ["registry-gc"])
        self.assertEqual(next(r["category"] for r in matrix["sarif"] if r["component"] == "runner"), "image-ghcr.io/actions/actions-runner")

if __name__ == "__main__":
    unittest.main()
