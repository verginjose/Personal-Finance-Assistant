#!/usr/bin/env python3
"""Print a Digital Asset Links statement for the actual signing certificate."""
import argparse
import json
import re

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("fingerprint", help="Colon-separated SHA-256 fingerprint")
args = parser.parse_args()
fingerprint = args.fingerprint.upper()
if not re.fullmatch(r"(?:[0-9A-F]{2}:){31}[0-9A-F]{2}", fingerprint):
    parser.error("expected 32 colon-separated hexadecimal bytes")
print(json.dumps([{
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
        "namespace": "android_app",
        "package_name": "cloud.verginjose.varavu",
        "sha256_cert_fingerprints": [fingerprint],
    },
}], indent=2))
