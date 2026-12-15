#!/usr/bin/env python3
"""Minimal Chrome DevTools Protocol client (raw WebSocket, no third-party deps).

Usage: python tests/android/cdp_eval.py --port 9333 --expr-file <file with JS expression>
Prints the JSON-encoded returnByValue result.
"""
import argparse
import base64
import json
import os
import socket
import struct
import sys
import urllib.request


def get_ws_url(port):
    r = urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=5)
    pages = json.loads(r.read())
    page = next(p for p in pages if p.get("type") == "page")
    return page["webSocketDebuggerUrl"].split("://", 1)[1]  # host:port/path


def ws_connect(spec):
    hostport, path = spec.split("/", 1)
    path = "/" + path
    host, port = hostport.split(":")
    s = socket.create_connection((host, int(port)), timeout=30)
    key = base64.b64encode(os.urandom(16)).decode()
    req = (f"GET {path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\n"
           f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
    s.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += s.recv(4096)
    if b" 101 " not in buf.split(b"\r\n", 1)[0]:
        raise RuntimeError("ws handshake failed: " + buf[:200].decode(errors="ignore"))
    return s


def send_text(s, text):
    data = text.encode()
    hdr = bytearray([0x81])
    n = len(data)
    if n < 126:
        hdr.append(0x80 | n)
    elif n < 65536:
        hdr.append(0x80 | 126); hdr += struct.pack(">H", n)
    else:
        hdr.append(0x80 | 127); hdr += struct.pack(">Q", n)
    mask = os.urandom(4)
    hdr += mask
    s.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))


def recv_exact(s, n):
    buf = b""
    while len(buf) < n:
        c = s.recv(n - len(buf))
        if not c:
            raise EOFError()
        buf += c
    return buf


def recv_text(s):
    while True:
        h = recv_exact(s, 2)
        b0, b1 = h[0], h[1]
        opcode = b0 & 0x0F
        ln = b1 & 0x7F
        if ln == 126: ln = struct.unpack(">H", recv_exact(s, 2))[0]
        elif ln == 127: ln = struct.unpack(">Q", recv_exact(s, 8))[0]
        payload = recv_exact(s, ln) if ln else b""
        if opcode == 8: raise EOFError("close")
        if opcode == 9:  # ping -> pong
            s.sendall(bytes([0x8A, 0x80]) + os.urandom(4)); continue
        if opcode in (1, 2):
            return payload.decode("utf-8", "replace")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=9333)
    ap.add_argument("--expr-file", required=True)
    a = ap.parse_args()
    expr = open(a.expr_file, encoding="utf-8").read()
    s = ws_connect(get_ws_url(a.port))
    send_text(s, json.dumps({"id": 1, "method": "Runtime.evaluate",
                             "params": {"expression": expr, "returnByValue": True, "awaitPromise": True}}))
    while True:
        msg = json.loads(recv_text(s))
        if msg.get("id") == 1:
            print(json.dumps(msg, ensure_ascii=False)[:20000])
            break


if __name__ == "__main__":
    main()
