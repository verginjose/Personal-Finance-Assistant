"""Delete old MinIO objects owned by @example.invalid cluster-test and load-test users.

Reads test user UUIDs (one per line) from UID_FILE (written by the postgres-cleanup
initContainer) and removes matching objects older than CUTOFF_HOURS from the
receipts (<uid>/) and profiles (<uid>) buckets using stdlib AWS SigV4.
"""
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import http.client
import os
from pathlib import Path
from urllib.parse import quote, urlparse
import xml.etree.ElementTree as ET

EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()
S3_NS = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}


def _sign(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


class MinioClient:
    def __init__(self, endpoint: str, access_key: str, secret_key: str, region: str = "us-east-1"):
        parsed = urlparse(endpoint)
        self.scheme = parsed.scheme or "http"
        self.host = parsed.hostname
        self.port = parsed.port or (443 if self.scheme == "https" else 80)
        self.host_header = parsed.netloc
        self.access_key = access_key
        self.secret_key = secret_key
        self.region = region

    def _request(self, method: str, path: str, params: dict[str, str] | None = None) -> tuple[int, bytes]:
        now = datetime.now(timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")

        canonical_uri = quote(path, safe="/-_.~")
        query_items = sorted((params or {}).items())
        canonical_query = "&".join(
            f"{quote(k, safe='-_.~')}={quote(v, safe='-_.~')}" for k, v in query_items
        )
        canonical_headers = (
            f"host:{self.host_header}\n"
            f"x-amz-content-sha256:{EMPTY_SHA256}\n"
            f"x-amz-date:{amz_date}\n"
        )
        signed_headers = "host;x-amz-content-sha256;x-amz-date"
        canonical_request = "\n".join([
            method,
            canonical_uri,
            canonical_query,
            canonical_headers,
            signed_headers,
            EMPTY_SHA256,
        ])
        scope = f"{date_stamp}/{self.region}/s3/aws4_request"
        string_to_sign = "\n".join([
            "AWS4-HMAC-SHA256",
            amz_date,
            scope,
            hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
        ])
        k_date = _sign(("AWS4" + self.secret_key).encode("utf-8"), date_stamp)
        k_region = _sign(k_date, self.region)
        k_service = _sign(k_region, "s3")
        k_signing = _sign(k_service, "aws4_request")
        signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

        headers = {
            "Host": self.host_header,
            "x-amz-content-sha256": EMPTY_SHA256,
            "x-amz-date": amz_date,
            "Authorization": (
                f"AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, "
                f"SignedHeaders={signed_headers}, Signature={signature}"
            ),
        }
        target = f"{canonical_uri}?{canonical_query}" if canonical_query else canonical_uri
        conn_cls = http.client.HTTPSConnection if self.scheme == "https" else http.client.HTTPConnection
        conn = conn_cls(self.host, self.port, timeout=15)
        try:
            conn.request(method, target, body=b"", headers=headers)
            resp = conn.getresponse()
            return resp.status, resp.read()
        finally:
            conn.close()

    def list_objects(self, bucket: str, prefix: str) -> list[tuple[str, datetime]]:
        results: list[tuple[str, datetime]] = []
        token: str | None = None
        while True:
            params = {"list-type": "2", "prefix": prefix}
            if token:
                params["continuation-token"] = token
            status, body = self._request("GET", f"/{bucket}", params)
            if status == 404:
                return []
            if status != 200:
                raise RuntimeError(f"ListObjectsV2 failed for {bucket}/{prefix}: HTTP {status}")
            root = ET.fromstring(body)
            for item in root.findall("s3:Contents", S3_NS) or root.findall("Contents"):
                key_el = item.find("s3:Key", S3_NS)
                if key_el is None:
                    key_el = item.find("Key")
                mod_el = item.find("s3:LastModified", S3_NS)
                if mod_el is None:
                    mod_el = item.find("LastModified")
                if key_el is None or mod_el is None or not key_el.text or not mod_el.text:
                    continue
                ts = datetime.fromisoformat(mod_el.text.replace("Z", "+00:00"))
                results.append((key_el.text, ts))
            trunc = root.find("s3:IsTruncated", S3_NS)
            if trunc is None:
                trunc = root.find("IsTruncated")
            if trunc is None or trunc.text != "true":
                break
            next_tok = root.find("s3:NextContinuationToken", S3_NS)
            if next_tok is None:
                next_tok = root.find("NextContinuationToken")
            if next_tok is None or not next_tok.text:
                break
            token = next_tok.text
        return results

    def delete_object(self, bucket: str, key: str) -> None:
        status, _ = self._request("DELETE", f"/{bucket}/{key}")
        if status not in (200, 204, 404):
            raise RuntimeError(f"DeleteObject failed for {bucket}/{key}: HTTP {status}")


def main() -> None:
    uid_file = Path(os.environ.get("UID_FILE", "/work/test-uids.txt"))
    if not uid_file.exists():
        print("No test user IDs file found; skipping MinIO cleanup.")
        return
    uids = [line.strip() for line in uid_file.read_text().splitlines() if line.strip()]
    if not uids:
        print("No @example.invalid users found; skipping MinIO cleanup.")
        return

    cutoff_hours = float(os.environ.get("CUTOFF_HOURS", "2"))
    cutoff = datetime.now(timezone.utc) - timedelta(hours=cutoff_hours)
    client = MinioClient(
        os.environ["MINIO_ENDPOINT"],
        os.environ["MINIO_ACCESS_KEY"],
        os.environ["MINIO_ROOT_PASSWORD"],
    )
    receipts_bucket = os.environ.get("MINIO_BUCKET", "receipts")
    profiles_bucket = os.environ.get("MINIO_PROFILE_BUCKET", "profiles")

    deleted_receipts = 0
    deleted_profiles = 0
    for uid in uids:
        for key, mod in client.list_objects(receipts_bucket, f"{uid}/"):
            if mod < cutoff:
                client.delete_object(receipts_bucket, key)
                deleted_receipts += 1
        for key, mod in client.list_objects(profiles_bucket, uid):
            if mod < cutoff:
                client.delete_object(profiles_bucket, key)
                deleted_profiles += 1

    print(
        f"MinIO cleanup complete: deleted {deleted_receipts} receipt objects and "
        f"{deleted_profiles} profile objects across {len(uids)} test users "
        f"(cutoff={cutoff_hours}h)."
    )


if __name__ == "__main__":
    main()
