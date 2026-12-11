from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, call

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
from object_store import read_object


class ObjectStoreTests(unittest.TestCase):
    def test_repeated_downloads_release_each_response(self):
        client = Mock()
        responses = [Mock() for _ in range(3)]
        for response in responses:
            response.read.return_value = b"receipt"
        client.get_object.side_effect = responses

        for _ in responses:
            self.assertEqual(read_object(client, "receipts", "test.png"), b"receipt")
        self.assertEqual(client.get_object.call_args_list, [call("receipts", "test.png")] * 3)
        for response in responses:
            self.assertEqual(response.mock_calls, [call.read(), call.close(), call.release_conn()])

    def test_read_failure_releases_response(self):
        client = Mock()
        response = client.get_object.return_value
        response.read.side_effect = OSError("incomplete response")

        with self.assertRaisesRegex(OSError, "incomplete response"):
            read_object(client, "receipts", "test.png")
        self.assertEqual(response.mock_calls, [call.read(), call.close(), call.release_conn()])
