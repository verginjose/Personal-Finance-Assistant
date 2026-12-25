#!/usr/bin/env python3
"""Provision only synthetic probe accounts through the operator-only test port.

Requires kubectl access and a loopback port-forward to edge-router 8085.
Never prints the seed, credentials, access tokens, or HTTP response bodies.
"""
import base64
import hashlib
import hmac
import http.client
import json
import subprocess


def request(path, payload, token=None):
    connection = http.client.HTTPConnection("127.0.0.1", 18085, timeout=15)
    try:
        headers = {"Content-Type": "application/json", "Host": "verginjose.cloud"}
        if token:
            headers["Authorization"] = "Bearer " + token
        connection.request("POST", "/api/auth/" + path, json.dumps(payload), headers)
        response = connection.getresponse()
        body = response.read(65536)
        return response.status, body
    finally:
        connection.close()


def main():
    seed = base64.b64decode(subprocess.check_output([
        "kubectl", "-n", "pfa", "get", "secret", "synthetic-credentials",
        "-o", "jsonpath={.data.seed}"
    ]), validate=True)
    for slot in ("primary", "peer"):
        name = "probe_" + hmac.digest(seed, slot.encode(), hashlib.sha256).hex()[:12]
        email = name + "@example.invalid"
        password = hmac.digest(seed, email.encode(), hashlib.sha256).hex()
        alternate = hmac.digest(seed, (email + "-rotate").encode(), hashlib.sha256).hex()
        present = False
        for pw in (password, alternate):
            status, body = request("login", {"email": email, "password": pw})
            if status == 200:
                token = json.loads(body)["token"]
                revoked, _ = request("logout", {}, token=token)
                if revoked != 200:
                    raise SystemExit(f"{slot} probe login succeeded but logout failed")
                present = True
                break
        if present:
            print(f"{slot} probe account already present")
            continue
        status, _ = request("register", {"email": email, "username": name,
                                         "password": password, "defaultCurrency": "INR"})
        if status != 201:
            raise SystemExit(f"{slot} synthetic registration failed (HTTP {status}); "
                             "check the operator-only port-forward and probe seed")
        print(f"{slot} probe account provisioned")


if __name__ == "__main__":
    main()
