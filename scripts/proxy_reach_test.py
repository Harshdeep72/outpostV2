#!/usr/bin/env python3
"""
Test a proxy list against Reddit and print only the ones that actually work.

Why this exists
---------------
"Connect succeeds" is not "works". The free SOCKS4 lists accept TCP on their
port but refuse CONNECT to :443, and some paid exit nodes reach example.com
fine while Reddit's edge returns a block. This script makes a real HTTPS
request to Reddit through every proxy, so the survivors are the only ones
worth putting in proxies.txt.

Usage
-----
    python scripts/proxy_reach_test.py proxies.txt
    cat new-list.txt | python scripts/proxy_reach_test.py
    python scripts/proxy_reach_test.py list.txt --url https://old.reddit.com/robots.txt

Accepted line formats
---------------------
    scheme://host:port            socks4://1.2.3.4:4145
    scheme://user:pass@host:port  socks5h://u:p@1.2.3.4:1080
    host:port:user:pass           http
    host:port                     http

Output
------
One working proxy per line in normalized `scheme://[user:pass@]host:port`
form (ready to paste into proxies.txt), plus a summary on stderr.
"""

import asyncio
import re
import sys

try:
    from curl_cffi import requests as cffi_requests
except ImportError:
    print("curl_cffi not installed. Run: venv/bin/pip install curl_cffi", file=sys.stderr)
    sys.exit(2)

DEFAULT_PROBE = "https://www.reddit.com/robots.txt"
SCHEMES = ("socks5h", "socks5", "socks4a", "socks4", "https", "http")
CONCURRENCY = 16
TIMEOUT = 15


def normalize(line: str) -> str | None:
    line = line.strip()
    if not line or line.startswith("#"):
        return None

    m = re.match(r"^([a-z0-9]+)://(.+)$", line, re.I)
    if m:
        scheme, rest = m.group(1).lower(), m.group(2)
        if not scheme.startswith("socks") and scheme not in ("http", "https"):
            scheme = "http"
        return f"{scheme}://{rest}"

    parts = line.split(":")
    if len(parts) == 4:
        host, port, user, pw = parts
        return f"http://{user}:{pw}@{host}:{port}"
    if len(parts) == 2:
        return f"http://{line}"
    return None


async def probe(proxy: str, url: str, sem: asyncio.Semaphore) -> tuple[str, bool, str]:
    async with sem:
        try:
            async with cffi_requests.AsyncSession(
                impersonate="chrome131",
                proxies={"http": proxy, "https": proxy},
                verify=False,
            ) as session:
                resp = await session.get(url, timeout=TIMEOUT)
            body = (resp.text or "")[:200].lower()
            blocked = "just a moment" in body or "access denied" in body or "blocked" in body
            ok = resp.status_code == 200 and not blocked
            return proxy, ok, f"HTTP {resp.status_code}"
        except Exception as exc:
            return proxy, False, type(exc).__name__


async def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    url = DEFAULT_PROBE
    for a in sys.argv[1:]:
        if a.startswith("--url="):
            url = a.split("=", 1)[1]
    if "--url" in sys.argv:
        idx = sys.argv.index("--url")
        if idx + 1 < len(sys.argv):
            url = sys.argv[idx + 1]
            args = [a for a in args if a != url]

    if args:
        with open(args[0], "r", encoding="utf-8") as fh:
            raw = fh.read().splitlines()
    else:
        raw = sys.stdin.read().splitlines()

    proxies = [p for p in (normalize(l) for l in raw) if p]
    if not proxies:
        print("No proxy lines found.", file=sys.stderr)
        return 2

    sem = asyncio.Semaphore(CONCURRENCY)
    results = await asyncio.gather(*(probe(p, url, sem) for p in proxies))
    working = [p for p, ok, _ in results if ok]

    for p in working:
        print(p)

    print(
        f"\n{len(working)}/{len(proxies)} proxies can reach {url}",
        file=sys.stderr,
    )
    if not working:
        print(
            "None of these exit nodes can reach Reddit. Putting them in "
            "proxies.txt only adds timeout latency — get a fresh list or a "
            "residential gateway.",
            file=sys.stderr,
        )
    return 0 if working else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
