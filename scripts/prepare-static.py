"""Prepare private, content-addressed JS and CSS from a running local gateway."""
import argparse
import getpass
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

# 只处理当前网关已鉴权的内容指纹资源。路径清单里不允许 URL、查询参数和相对路径。
ASSET = re.compile(
    r"(?:/oc/modules/[0-9a-f]{16})?/assets/(?:async/)?[0-9]+\.[0-9a-f]{10}\.js"
    r"|/assets/async/[0-9a-f]{12}\.css"
)
LIMIT = 16 * 1024 * 1024


def paths_from(file):
    data = json.loads(file.read_text(encoding="utf-8"))
    if not isinstance(data, list) or not 1 <= len(data) <= 512 or not all(
        isinstance(path, str) and len(path) < 160 and ASSET.fullmatch(path) for path in data
    ):
        raise ValueError("Expected 1–512 fingerprinted JS or CSS paths")
    return list(dict.fromkeys(data))


def brotli(data, option):
    return subprocess.run(
        ["brotli", option, "-c"], input=data, capture_output=True, check=True
    ).stdout


def prepare(root, source):
    # 已存在的压缩流也要验证。网关另有逐块校验，更新途中不会读到半份文件。
    path = root / (hashlib.sha256(source).hexdigest() + ".br")
    if path.is_symlink():
        raise ValueError("Unexpected cache link")
    if path.is_file() and 0 < path.stat().st_size < len(source):
        try:
            compressed = path.read_bytes()
            if matches(source, compressed):
                return len(compressed), False
        except subprocess.CalledProcessError:
            pass
    compressed = brotli(source, "-Z" if len(source) >= 5000000 else "--quality=10")
    if len(compressed) >= len(source):
        return len(source), False
    if not matches(source, compressed):
        raise ValueError("Brotli validation failed")
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
        try:
            tmp.write(compressed)
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
    return len(compressed), True


def matches(source, compressed):
    # 限制校验时的解压输出，损坏的缓存不能占满内存。
    with tempfile.TemporaryFile() as data:
        data.write(compressed)
        data.seek(0)
        with subprocess.Popen(["brotli", "-d", "-c"], stdin=data, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as proc:
            try:
                return proc.stdout.read(len(source) + 1) == source and proc.wait() == 0
            finally:
                if proc.poll() is None:
                    proc.kill()


def run(args):
    paths = paths_from(args.paths)
    root = args.home / "static-br-v1"
    if not args.home.is_dir() or not 1 <= args.port <= 65535:
        raise ValueError("Check the existing gateway home and port")
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink() or root.stat().st_mode & 0o077:
        raise ValueError("The cache must be a private directory")
    # 仅连接本机回环地址，拒绝重定向；密码和登录凭据都不写入清单、缓存和命令行。
    origin = "http://127.0.0.1:" + str(args.port)
    conn = http.client.HTTPConnection("127.0.0.1", args.port, timeout=30)
    headers = {"Origin": origin, "Accept-Encoding": "identity", "Content-Type": "application/json"}
    try:
        if not args.stdin and not sys.stdin.isatty():
            raise ValueError("Use a terminal for the password prompt or pass --stdin")
        password = sys.stdin.readline().rstrip("\r\n") if args.stdin else getpass.getpass()
        if not password:
            raise ValueError("A gateway password is required")
        conn.request("POST", "/oc/login", json.dumps({"password": password}), headers)
        response = conn.getresponse()
        response.read(4096)
        cookie = response.getheader("Set-Cookie", "").split(";", 1)[0]
        if response.status != 200 or not cookie.startswith("oc_session_"):
            raise ValueError("Gateway sign-in failed")
        headers["Cookie"] = cookie
        size = packed = count = created = skipped = 0
        for path in paths:
            conn.request("GET", path, headers=headers)
            response = conn.getresponse()
            data = response.read(LIMIT + 1)
            mime = response.getheader("Content-Type", "").split(";", 1)[0]
            allowed = {"text/css"} if path.endswith(".css") else {"text/javascript", "application/javascript"}
            if (response.status != 200 or response.getheader("Content-Encoding") or
                    "immutable" not in response.getheader("Cache-Control", "") or
                    mime not in allowed or len(data) > LIMIT):
                raise ValueError("Unexpected asset response. Refresh the path list.")
            if len(data) < 100000:
                skipped += 1
                continue
            n, new = prepare(root, data)
            count += 1
            size += len(data)
            packed += n
            created += int(new)
        print(f"{count} assets, {created} written, {skipped} below threshold, {size} -> {packed} bytes")
    finally:
        conn.close()
        if "Cookie" in headers:
            conn.request("POST", "/oc/logout", "{}", headers)
            response = conn.getresponse()
            response.read(4096)
            conn.close()
            if response.status not in (200, 401):
                raise ValueError("Gateway sign-out failed")


if __name__ == "__main__":
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("paths", type=Path, help="JSON array of static asset paths")
    cli.add_argument("--port", type=int, required=True)
    cli.add_argument("--home", type=Path, required=True, help="Existing OPENCODEX_HOME directory")
    cli.add_argument("--stdin", action="store_true", help="Read the gateway password from stdin")
    try:
        run(cli.parse_args())
    except (OSError, http.client.HTTPException, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
