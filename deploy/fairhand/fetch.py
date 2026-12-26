"""Materialize the server subset of one immutable public GitHub commit."""

from concurrent.futures import ThreadPoolExecutor
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from urllib.parse import quote

repo = "tongmd/agentMarket"
sha, dest = sys.argv[1:]
cache = Path.home() / "blobs"
cache.mkdir(exist_ok=True)


def download(url):
    return subprocess.check_output(
        ["curl", "-fsS", "--retry", "3", "--retry-all-errors", "--max-time", "40", url]
    )


def matches(data, oid):
    return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() == oid


def copy(item):
    name, oid = item["path"], item["sha"]
    path = Path(name)
    if path.is_absolute() or ".." in path.parts or item["mode"] not in ("100644", "100755"):
        raise ValueError(name)
    target = Path(dest) / path
    target.parent.mkdir(parents=True, exist_ok=True)
    blob = cache / oid
    data = blob.read_bytes() if blob.exists() else b""
    if not matches(data, oid):
        try:
            body = subprocess.check_output(
                [
                    "curl",
                    "-fsS",
                    "--max-time",
                    "18",
                    f"https://api.github.com/repos/{repo}/git/blobs/{oid}",
                ]
            )
            data = base64.b64decode(json.loads(body)["content"])
        except (subprocess.CalledProcessError, KeyError, ValueError):
            data = download(f"https://raw.githubusercontent.com/{repo}/{sha}/{quote(name)}")
        if not matches(data, oid):
            raise ValueError(f"Content mismatch for {name}")
        blob.write_bytes(data)
    target.write_bytes(data)
    if item["mode"] == "100755":
        target.chmod(0o755)


tree = json.loads(download(f"https://api.github.com/repos/{repo}/git/trees/{sha}?recursive=1"))
if tree["truncated"]:
    raise ValueError("Incomplete GitHub tree")
with ThreadPoolExecutor(5) as pool:
    list(
        pool.map(
            copy,
            (
                i
                for i in tree["tree"]
                if i["type"] == "blob"
                and (
                    i["path"].startswith(("src/", "tests/", "cli/", "skills/", "examples/", "deploy/"))
                    or "/" not in i["path"]
                )
            ),
        )
    )
