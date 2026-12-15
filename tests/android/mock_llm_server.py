#!/usr/bin/env python3
"""Local HTTPS mock for QingGu TTS Android acceptance (LLM chat/completions + MiMo TTS + admin).

Run:  python tests/android/mock_llm_server.py --port 8443 --cert tmp/mocktls/server.pem --key tmp/mocktls/server.key
Admin: GET /__admin/stats | POST /__admin/reset | POST /__admin/config {"scenario":"normal","delayMs":0}
"""
import argparse
import base64
import io
import json
import re
import ssl
import threading
import time
import wave
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

LOCK = threading.Lock()
STATE = {"scenario": "normal", "delayMs": 0, "requests": [], "active": 0, "maxActive": 0}
MAXLOG = 2000


def wav_bytes(seconds=0.2, rate=8000):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        frames = b"\x00\x00" * int(rate * seconds)
        w.writeframes(frames)
    return buf.getvalue()


WAV_B64 = base64.b64encode(wav_bytes()).decode()


def log_req(entry):
    with LOCK:
        STATE["requests"].append(entry)
        if len(STATE["requests"]) > MAXLOG:
            STATE["requests"] = STATE["requests"][-MAXLOG:]


def guess_annotation(prompt_text):
    """Build a minimal valid annotation JSON from numbered prompt lines."""
    items = re.findall(r"(?m)^\s*(\d+)\s*[.、．:：]\s*(.+)$", prompt_text)
    lines = []
    names = set()
    for idx, text in items:
        speaker = "旁白"
        for m in re.finditer(r"([\u4e00-\u9fff]{2,4})在|[\u201c\"]([^\u201d\"]{1,40})[\u201d\"]", text):
            cand = m.group(1)
            if cand and cand not in ("这是",):
                speaker = cand
                break
        if speaker != "旁白":
            names.add(speaker)
        lines.append({"i": int(idx), "speaker": speaker, "tag": "", "hint": "", "skip": False})
    chars = [{"name": n, "aliases": [], "gender": "neutral", "ageGroup": "youth", "voiceDescription": ""} for n in names]
    return {"characters": chars, "lines": lines}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json", extra=None):
        b = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(b)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def do_GET(self):
        if self.path.startswith("/__admin/stats"):
            with LOCK:
                self._send(200, json.dumps({"count": len(STATE["requests"]), "requests": STATE["requests"],
                                            "scenario": STATE["scenario"], "delayMs": STATE["delayMs"],
                                            "maxActive": STATE["maxActive"]}))
        elif self.path.startswith("/__admin/ping"):
            self._send(200, json.dumps({"ok": True}))
        else:
            self._send(404, json.dumps({"error": "not found"}))

    def do_POST(self):
        body = self._body()
        if self.path.startswith("/__admin/reset"):
            with LOCK:
                STATE["requests"].clear(); STATE["maxActive"] = 0; STATE["scenario"] = "normal"; STATE["delayMs"] = 0
            self._send(200, json.dumps({"ok": True})); return
        if self.path.startswith("/__admin/config"):
            try:
                c = json.loads(body or b"{}")
                with LOCK:
                    if "scenario" in c: STATE["scenario"] = c["scenario"]
                    if "delayMs" in c: STATE["delayMs"] = int(c["delayMs"])
            except Exception as e:
                self._send(400, json.dumps({"error": str(e)})); return
            self._send(200, json.dumps({"ok": True, "scenario": STATE["scenario"], "delayMs": STATE["delayMs"]})); return

        text = body.decode("utf-8", "replace")
        letters = re.findall(r"\[([ABC])-\d{3}-\d{2}\]", text)
        book = letters[0] if letters else ""
        chapters = re.findall(r"\[([ABC])-(\d{3})-(\d{2})\]", text)
        entry = {"t": time.time(), "path": self.path, "len": len(body), "book": book,
                 "chapter": chapters[0][1] if chapters else "", "line": chapters[0][2] if chapters else "",
                 "auth": (self.headers.get("api-key") or self.headers.get("Authorization") or "")[:12],
                 "active": 0}
        with LOCK:
            STATE["active"] += 1
            STATE["maxActive"] = max(STATE["maxActive"], STATE["active"])
            entry["active"] = STATE["active"]
        try:
            with LOCK:
                scen = STATE["scenario"]; delay = STATE["delayMs"]
            if delay: time.sleep(delay / 1000.0)
            if scen == "timeout":
                time.sleep(30); self._send(504, json.dumps({"error": "timeout"})); return
            if scen in ("401", "403", "429", "500"):
                self._send(int(scen), json.dumps({"error": "mock " + scen}), extra={"Retry-After": "1"}); return
            if scen == "redirect-cross":
                self._send(302, b"", extra={"Location": "https://127.0.0.1:9443/redirect-target"}); return
            if scen == "redirect-same":
                self._send(302, b"", extra={"Location": "/v1/chat/completions"}); return

            try:
                req = json.loads(text or "{}")
            except Exception:
                req = {}
            if isinstance(req, dict) and isinstance(req.get("audio"), dict):
                # MiMo TTS-style: choices[0].message.audio.data
                log_req(entry)
                self._send(200, json.dumps({"choices": [{"message": {"audio": {"data": WAV_B64}}}]}))
                return

            prompt = ""
            for m in (req.get("messages") or []):
                if m.get("role") == "user":
                    prompt += "\n" + (m.get("content") or "")
            if scen == "empty":
                self._send(200, json.dumps({"choices": [{"message": {"content": ""}}]})); return
            if scen == "truncated":
                self._send(200, json.dumps({"choices": [{"message": {"content": '{"lines":[{"i":0'}}]})); return
            if scen == "missing":
                self._send(200, json.dumps({"choices": [{"message": {"content": '{"characters":[],"lines":[]}'}}]})); return

            ann = guess_annotation(prompt)
            content = json.dumps(ann, ensure_ascii=False)
            log_req(entry)
            self._send(200, json.dumps({"choices": [{"message": {"content": content}}]}))
        finally:
            with LOCK:
                STATE["active"] -= 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8443)
    ap.add_argument("--cert", default="")
    ap.add_argument("--key", default="")
    a = ap.parse_args()
    srv = ThreadingHTTPServer(("0.0.0.0", a.port), Handler)
    if a.cert and a.key:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(a.cert, a.key)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    print("mock_llm_server listening on", a.port, flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
