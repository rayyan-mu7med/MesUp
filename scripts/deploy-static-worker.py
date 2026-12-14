#!/usr/bin/env python3
"""Deploy a static-assets-only Cloudflare Worker via direct asset upload.

Uses the Muse Cloudflare connector (`/opt/hatch/bin/cloudflare execute`) for
the authenticated session/deploy calls, and uploads asset buckets directly
to the Cloudflare API with the short-lived upload JWT. JWTs are held in
memory only and are never printed or logged. No keys are stored in this file.

Correct per-file Content-Type is set on every multipart part; serving
application/octet-stream broke a previous publish, so unknown extensions
are an error rather than a guess.
"""
import argparse
import base64
import hashlib
import json
import mimetypes
import re
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

MIME = {
    "html": "text/html",
    "js": "text/javascript",
    "mjs": "text/javascript",
    "css": "text/css",
    "svg": "image/svg+xml",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "avif": "image/avif",
    "ico": "image/x-icon",
    "woff2": "font/woff2",
    "woff": "font/woff",
    "ttf": "font/ttf",
    "webmanifest": "application/manifest+json",
    "json": "application/json",
    "txt": "text/plain",
    "xml": "application/xml",
    "map": "application/json",
    "wasm": "application/wasm",
}


def redact(text: str) -> str:
    text = re.sub(r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "<jwt>", text)
    text = re.sub(r'("jwt"\s*:\s*")[^"]+', r"\1<redacted>", text)
    return text


def cf_execute(account: str, code: str):
    args = json.dumps({"account_id": account, "code": code})
    p = subprocess.run(
        ["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", args],
        capture_output=True, text=True, timeout=300,
    )
    if p.returncode != 0:
        raise RuntimeError(f"cloudflare execute failed ({p.returncode}): "
                           + redact((p.stdout + p.stderr)[:2000]))
    try:
        outer = json.loads(p.stdout)
    except json.JSONDecodeError:
        raise RuntimeError("unparseable connector output: " + redact(p.stdout[:1000]))
    if outer.get("isError"):
        raise RuntimeError("connector error: " + redact(p.stdout[:2000]))
    texts = [c.get("text", "") for c in outer.get("content", []) if c.get("type") == "text"]
    if not texts:
        raise RuntimeError("connector returned no text content")
    return json.loads(texts[0])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dist", required=True)
    ap.add_argument("--worker", required=True)
    ap.add_argument("--account", required=True)
    ap.add_argument("--compatibility-date", default="2026-12-01")
    a = ap.parse_args()

    dist = Path(a.dist).expanduser().resolve()
    if not (dist / "index.html").is_file():
        raise SystemExit(f"no index.html in {dist}")

    manifest = {}
    by_hash = {}  # hash -> (base64 str, mime, rel path)
    for f in sorted(dist.rglob("*")):
        if not f.is_file() or f.name == ".gitkeep":
            continue
        rel = f.relative_to(dist).as_posix()
        ext = f.suffix.lstrip(".").lower()
        mime = MIME.get(ext) or mimetypes.guess_type(f.name)[0]
        if not mime or mime == "application/octet-stream":
            raise SystemExit(f"unknown MIME for {rel}; refusing to guess")
        content = f.read_bytes()
        b64 = base64.b64encode(content).decode()
        h = hashlib.sha256((b64 + ext).encode()).hexdigest()[:32]
        manifest["/" + rel] = {"hash": h, "size": len(content)}
        by_hash.setdefault(h, (b64, mime, rel))
    print(f"manifest: {len(manifest)} files, {len(by_hash)} unique hashes, "
          f"{sum(v['size'] for v in manifest.values())} bytes")
    for path in sorted(manifest):
        print(f"  {path} {manifest[path]['size']}")

    # 1. Upload session
    code = (
        "async () => { const r = await cloudflare.request({method:'POST', "
        f"path:`/accounts/${{accountId}}/workers/scripts/{a.worker}/assets-upload-session`, "
        f"body:{{manifest:{json.dumps(manifest)}}}}}); return r.result; }}"
    )
    session = cf_execute(a.account, code)
    upload_jwt = session["jwt"]
    buckets = session.get("buckets") or []
    print(f"upload session: {len(buckets)} bucket(s), "
          f"{sum(len(b) for b in buckets)} file(s) to upload")

    # 2. Upload buckets directly; final bucket returns completion JWT
    completion = upload_jwt if not buckets else None
    for i, bucket in enumerate(buckets):
        boundary = "----mesup" + uuid.uuid4().hex
        body = b""
        for h in bucket:
            if h not in by_hash:
                raise SystemExit(f"server asked for unknown hash {h}")
            b64, mime, rel = by_hash[h]
            body += (f"--{boundary}\r\n"
                     f'Content-Disposition: form-data; name="{h}"; filename="{h}"\r\n'
                     f"Content-Type: {mime}\r\n\r\n").encode()
            body += b64.encode() + b"\r\n"
        body += f"--{boundary}--\r\n".encode()
        req = urllib.request.Request(
            f"https://api.cloudflare.com/client/v4/accounts/{a.account}"
            "/workers/assets/upload?base64=true",
            data=body, method="POST",
            headers={"Authorization": f"Bearer {upload_jwt}",
                     "Content-Type": f"multipart/form-data; boundary={boundary}"},
        )
        try:
            with urllib.request.urlopen(req, timeout=180) as resp:
                status, payload = resp.status, resp.read().decode()
        except urllib.error.HTTPError as e:
            raise SystemExit(f"bucket {i+1} upload HTTP {e.code}: "
                             + redact(e.read().decode(errors='replace')[:1500]))
        data = json.loads(payload) if payload else {}
        print(f"bucket {i+1}/{len(buckets)}: HTTP {status}, {len(bucket)} file(s), "
              f"success={data.get('success')}")
        if not data.get("success", True):
            raise SystemExit("upload not successful: " + redact(payload[:1500]))
        result = data.get("result") or {}
        if result.get("jwt"):
            completion = result["jwt"]
    if not completion:
        raise SystemExit("no completion JWT returned by final bucket")

    # 3. Deploy assets-only worker + enable workers.dev subdomain
    metadata = {
        "compatibility_date": a.compatibility_date,
        "assets": {"jwt": completion,
                   "config": {"not_found_handling": "single-page-application"}},
    }
    code = (
        "async () => {"
        f" const metadata = {json.dumps(metadata)};"
        " const form = new FormData();"
        " form.append('metadata', new Blob([JSON.stringify(metadata)], {type:'application/json'}));"
        " const r = await cloudflare.request({method:'PUT', "
        f"path:`/accounts/${{accountId}}/workers/scripts/{a.worker}`, body: form}});"
        " const s = await cloudflare.request({method:'POST', "
        f"path:`/accounts/${{accountId}}/workers/scripts/{a.worker}/subdomain`, "
        "body:{enabled:true, previews_enabled:false}});"
        " const res = r.result || {};"
        " return {id: res.id, etag: res.etag, created_on: res.created_on,"
        " modified_on: res.modified_on, subdomain: s.result}; }"
    )
    deployed = cf_execute(a.account, code)
    print("deployed:", json.dumps(deployed))
    return 0


if __name__ == "__main__":
    sys.exit(main())
