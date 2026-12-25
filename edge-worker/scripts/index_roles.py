#!/usr/bin/env python3
"""Explicit owner-run role indexer for Seed Edge Brain's existing memory route.

This script does not run in CI or cron. It sends batches of at most 50 role
records through the deployed Worker, which uses its existing Gemini and
Upstash bindings. No credentials are written to files or printed.
"""
import argparse
import json
import os
import sys
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def post_json(url, token, payload):
    request = Request(
        url,
        data=json.dumps(payload, separators=(",", ":")).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
        },
    )
    try:
        with urlopen(request, timeout=60) as response:
            data = json.loads(response.read(1_000_000).decode("utf-8"))
            return response.status, data
    except HTTPError as exc:
        raise RuntimeError("edge_http_" + str(exc.code)) from None
    except URLError:
        raise RuntimeError("edge_connection_failed") from None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--batch-size", type=int, default=50)
    parser.add_argument("--start-offset", type=int, default=0)
    parser.add_argument("--max-batches", type=int, default=10)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    if not 1 <= args.batch_size <= 50:
        parser.error("--batch-size must be between 1 and 50")
    if args.start_offset < 0 or args.max_batches < 1:
        parser.error("--start-offset must be nonnegative and --max-batches positive")

    if args.dry_run:
        print(
            "Dry run only. Expected role batches:",
            (290 + args.batch_size - 1) // args.batch_size,
            "using batch size",
            args.batch_size,
        )
        return 0

    edge = os.environ.get("EDGE_BRAIN_URL", "").rstrip("/")
    token = os.environ.get("MASTER_TOKEN", "")
    if not edge.startswith("https://") or len(token) < 32:
        print("Set EDGE_BRAIN_URL and MASTER_TOKEN in the owner's local shell.")
        return 2

    offset = args.start_offset
    for batch_number in range(args.max_batches):
        status, data = post_json(
            edge + "/memory/index-roles",
            token,
            {"offset": offset, "limit": args.batch_size},
        )
        if status != 200 or data.get("ok") is not True:
            print("Role index batch failed at offset", offset)
            return 1
        indexed = int(data.get("indexed") or 0)
        next_offset = int(data.get("next_offset") or offset + indexed)
        done = data.get("done") is True
        print(
            "Batch",
            batch_number + 1,
            "| indexed:",
            indexed,
            "| next offset:",
            next_offset,
            "| done:",
            done,
        )
        if done or indexed == 0:
            return 0
        if next_offset <= offset:
            print("Index API returned a non-advancing offset; stopping.")
            return 1
        offset = next_offset

    print("Batch limit reached; resume with --start-offset", offset)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
