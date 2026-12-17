#!/usr/bin/env python3
"""Directly read masked Web + Native in-memory diagnostics over CDP without UI navigation.

Usage:
  python tests/android/read_diag.py --port 9333 --out logs/android-tests/diag.txt
"""
import argparse
import json
import sys
from pathlib import Path
from cdp_eval import pick_ws_url, send_text, recv_text, ws_connect


EXPR = """(async () => {
  if (typeof window.__qingguReadDiagnostics === 'function') {
    return await window.__qingguReadDiagnostics();
  }
  return 'ERROR: __qingguReadDiagnostics not installed';
})()"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=9333)
    ap.add_argument("--target", choices=["main", "annotation"], default="main")
    ap.add_argument("--out", help="Optional path to save diagnostics text")
    args = ap.parse_args()

    s = ws_connect(pick_ws_url(args.port, args.target))
    send_text(
        s,
        json.dumps(
            {
                "id": 1,
                "method": "Runtime.evaluate",
                "params": {"expression": EXPR, "returnByValue": True, "awaitPromise": True},
            }
        ),
    )
    while True:
        msg = json.loads(recv_text(s))
        if msg.get("id") == 1:
            if "error" in msg or msg.get("result", {}).get("exceptionDetails"):
                print(json.dumps(msg, ensure_ascii=False), file=sys.stderr)
                sys.exit(3)
            val = msg.get("result", {}).get("result", {}).get("value", "")
            if args.out:
                out_path = Path(args.out)
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_text(str(val), encoding="utf-8")
                print(f"[read_diag] saved {len(str(val))} chars -> {out_path}")
            else:
                print(val)
            break


if __name__ == "__main__":
    main()
