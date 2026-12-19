#!/usr/bin/env python3
"""Local HTTPS mock for QingGu TTS Android acceptance (LLM chat/completions + MiMo TTS).

Features: per-interface scenario/delay/failSequence, requestId + start/end + final status,
cumulative stats (never capped), per-kind concurrency, credential *labels*, admin token,
dual-port for cross-origin redirect targets, persistent JSONL logs.

Run: python tests/android/mock_llm_server.py --port 8443 --target-port 9443 \
        --cert tmp/mocktls/server.pem --key tmp/mocktls/server.key --admin-token TOKEN \
        --keys "keyA=sk-test-A,keyB=sk-test-B"
"""
import argparse
import base64
import hashlib
import io
import json
import os
import re
import ssl
import threading
import time
import wave
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

LOCK = threading.Lock()
ID = [0]


def blank_stats():
    return {"total": 0, "llm": 0, "tts": 0, "customTts": 0, "success": 0, "fail": 0,
            "status": {}, "activeLLM": 0, "activeTTS": 0, "maxLLM": 0, "maxTTS": 0, "unknownCreds": 0,
            "mixedBookRequests": 0, "unknownBookRequests": 0, "duplicateRequests": 0,
            "identicalRequestCount": 0, "retryCount": 0, "duplicateCompletedBatchCount": 0,
            "bizOk": 0, "bizInvalid": 0,
            "unknownFixture": 0, "mixedFixture": 0,
            "requestsByBook": {}, "requestsByChapter": {}}


STATE = {
    "config": {
        "llm": {"scenario": "normal", "delayMs": 0},
        "tts": {"scenario": "normal", "delayMs": 0},
        "customTts": {"scenario": "normal", "delayMs": 0},
    },
    "seq": {"llm": {"list": [], "i": 0}, "tts": {"list": [], "i": 0}, "customTts": {"list": [], "i": 0}},
    "requests": [], "target": [],
    "stats": blank_stats(),
    "keys": {}, "admin": "", "logdir": "", "timeoutSec": 130,
}


def tone_wav(voice, serial=0, rate=16000):
    """Non-silent tone; frequency varies by voice and request serial.

    The serial term keeps the tone deterministic while making consecutive synthesis
    requests for the same text/voice distinguishable (forced re-synthesis evidence).
    """
    freq = 220 + (sum(voice.encode('utf-8')) % 7) * 70 + (int(serial) % 13) * 40
    frames = []
    n = int(rate * 0.3)
    for i in range(n):
        import math
        v = int(8000 * math.sin(2 * math.pi * freq * i / rate))
        frames.append(v.to_bytes(2, 'little', signed=True))
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(b''.join(frames))
    return buf.getvalue()


_TONE_CACHE = {}


def wav_b64_for(voice, serial=0):
    key = (voice or 'default') + '|' + str(serial)
    if key not in _TONE_CACHE:
        _TONE_CACHE[key] = base64.b64encode(tone_wav(voice or 'default', serial)).decode()
    return _TONE_CACHE[key]


def now_ms():
    return int(time.time() * 1000)


def cred_label(handler):
    """Return a label (keyA/keyB/unknown) - never the raw credential."""
    raw = handler.headers.get('api-key') or handler.headers.get('Authorization') or ''
    if raw.lower().startswith('bearer '):
        raw = raw[7:]
    raw = raw.strip()
    if not raw:
        return ''
    for name, val in STATE["keys"].items():
        if raw == val:
            return name
    return 'unknown'


def persist(entry):
    if not STATE["logdir"]:
        return
    try:
        os.makedirs(STATE["logdir"], exist_ok=True)
        with open(os.path.join(STATE["logdir"], 'mock-requests.jsonl'), 'a', encoding='utf-8') as f:
            f.write(json.dumps(entry, ensure_ascii=False) + '\n')
        with open(os.path.join(STATE["logdir"], 'mock-stats.json'), 'w', encoding='utf-8') as f:
            json.dump({"stats": STATE["stats"], "requests": STATE["requests"][-200:]}, f, ensure_ascii=False)
    except Exception:
        pass


def next_scenario(kind):
    seq = STATE["seq"][kind]
    if seq["list"]:
        i = seq["i"]
        if i < len(seq["list"]):
            seq["i"] += 1
            return seq["list"][i]
    return STATE["config"][kind].get("scenario", "normal")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_kind = 'primary'   # 'primary' or 'target'

    def log_message(self, *a):
        pass

    def _send(self, code, body=b'', ctype="application/json", extra=None):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _admin_ok(self):
        tok = self.headers.get('X-Admin-Token', '')
        return STATE["admin"] and tok == STATE["admin"]

    def _body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n) if n else b''

    def do_GET(self):
        if self.path.startswith('/__admin/'):
            if not self._admin_ok():
                self._send(403, json.dumps({"error": "admin token required"})); return
            if 'stats' in self.path:
                with LOCK:
                    self._send(200, json.dumps({"stats": STATE["stats"], "requests": STATE["requests"][-200:],
                                                "target": STATE["target"], "config": STATE["config"]}))
            elif 'ping' in self.path:
                self._send(200, json.dumps({"ok": True}))
            else:
                self._send(404, json.dumps({"error": "unknown admin"}))
            return
        if self.server_kind == 'target':
            with LOCK:
                STATE["target"].append({"t": now_ms(), "path": self.path, "method": "GET",
                                         "hasAuth": bool(self.headers.get('Authorization') or self.headers.get('api-key')),
                                         "auth": cred_label(self)})
                self._send(200, json.dumps({"ok": True, "target": True}))
            return
        self._send(404, json.dumps({"error": "not found"}))

    def do_POST(self):
        body = self._body()
        if self.path.startswith('/__admin/'):
            if not self._admin_ok():
                self._send(403, json.dumps({"error": "admin token required"})); return
            if 'reset' in self.path:
                with LOCK:
                    if STATE["stats"].get("activeLLM", 0) or STATE["stats"].get("activeTTS", 0):
                        self._send(409, json.dumps({"error": "in-flight requests active; refuse reset"})); return
                    STATE["requests"].clear(); STATE["target"].clear()
                    STATE.pop("seen_sigs", None)
                    STATE["stats"] = blank_stats()
                    STATE["seq"] = {"llm": {"list": [], "i": 0}, "tts": {"list": [], "i": 0}, "customTts": {"list": [], "i": 0}}
                    STATE["config"] = {"llm": {"scenario": "normal", "delayMs": 0},
                                        "tts": {"scenario": "normal", "delayMs": 0},
                                        "customTts": {"scenario": "normal", "delayMs": 0}}
                self._send(200, json.dumps({"ok": True})); return
            if 'config' in self.path:
                try:
                    c = json.loads(body or b'{}')
                except Exception as e:
                    self._send(400, json.dumps({"error": "invalid json", "detail": str(e)[:200]})); return
                with LOCK:
                    for kind in ('llm', 'tts', 'customTts'):
                        if kind in c and isinstance(c[kind], dict):
                            for k in ('scenario', 'delayMs'):
                                if k in c[kind]: STATE["config"][kind][k] = c[kind][k]
                            if 'failSequence' in c[kind]:
                                STATE["seq"][kind] = {"list": list(c[kind]['failSequence']), "i": 0}
                    if 'timeoutSec' in c: STATE["timeoutSec"] = int(c['timeoutSec'])
                self._send(200, json.dumps({"ok": True, "config": STATE["config"]})); return
            self._send(404, json.dumps({"error": "unknown admin"})); return

        if self.server_kind == 'target':
            if '/audio/speech' in self.path:
                text = body.decode('utf-8', 'replace')
                try:
                    req = json.loads(text or '{}')
                except Exception:
                    req = {}
                with LOCK:
                    ID[0] += 1
                    rid = f'ct{ID[0]}'
                    scen = next_scenario('customTts')
                    delay = STATE["config"]['customTts'].get("delayMs", 0) or 0
                    lab = cred_label(self)
                    STATE["stats"]["total"] += 1
                    STATE["stats"]["customTts"] += 1
                    rec = {
                        "id": rid, "t": now_ms(), "path": self.path, "method": "POST", "kind": "customTts",
                        "hasAuth": bool(self.headers.get('Authorization') or self.headers.get('api-key')),
                        "auth": lab, "model": str(req.get('model') or ''),
                        "voice": str(req.get('voice') or ''),
                        "inputPreview": str(req.get('input') or '')[:80],
                        "responseFormat": str(req.get('response_format') or 'wav'),
                        "scenario": scen,
                    }
                    STATE["target"].append(rec)
                if delay:
                    time.sleep(delay / 1000.0)
                if scen in ('401', '403', '429', '500'):
                    st_code = int(scen)
                    with LOCK:
                        STATE["stats"]["fail"] += 1
                        rec["status"] = st_code
                    self._send(st_code, json.dumps({"error": {"message": "mock custom tts " + scen}}),
                               extra={"Retry-After": "1"}); return
                if scen == 'invalid':
                    with LOCK:
                        STATE["stats"]["fail"] += 1
                        rec["status"] = 200
                    self._send(200, b'not-valid-audio-bytes', ctype="application/octet-stream"); return
                wav_bytes = tone_wav('custom:' + str(req.get('voice') or 'alloy'), ID[0], rate=24000)
                with LOCK:
                    STATE["stats"]["success"] += 1
                    rec["status"] = 200
                    rec["bytes"] = len(wav_bytes)
                    rec["sha256"] = hashlib.sha256(wav_bytes).hexdigest()[:16]
                self._send(200, wav_bytes, ctype="audio/wav"); return
            with LOCK:
                STATE["target"].append({"t": now_ms(), "path": self.path, "method": "POST",
                                         "hasAuth": bool(self.headers.get('Authorization') or self.headers.get('api-key')),
                                         "auth": cred_label(self), "len": len(body)})
            self._send(200, json.dumps({"ok": True, "target": True})); return

        # ---- primary request: register immediately (P1-2) ----
        text = body.decode('utf-8', 'replace')
        try:
            req = json.loads(text or '{}')
        except Exception:
            req = {}
        kind = 'tts' if (isinstance(req, dict) and isinstance(req.get('audio'), dict)) else 'llm'
        voice_sha = ''
        tts_model = ''
        tts_text_preview = ''
        if kind == 'tts':
            tts_model = str(req.get('model') or '')
            voice_raw = str((req.get('audio') or {}).get('voice') or '')
            voice_b64 = voice_raw.split(',', 1)[1] if voice_raw.startswith('data:') and ',' in voice_raw else voice_raw
            if voice_b64:
                voice_sha = hashlib.sha256(voice_b64.encode('utf-8')).hexdigest()
            msgs = req.get('messages') or []
            for m in msgs:
                if isinstance(m, dict) and m.get('role') == 'assistant':
                    tts_text_preview = str(m.get('content') or '')[:80]
                    break
        marks = re.findall(r'QG([ABC])(\d{3})L(\d{2})', text)
        book_ids = sorted(set(m[0] for m in marks))
        chapter_ids = sorted(set(f'{m[0]}{m[1]}' for m in marks))
        mixed = len(book_ids) > 1
        with LOCK:
            ID[0] += 1
            rid = f'r{ID[0]}'
            st = STATE["stats"]
            st["total"] += 1
            st[kind] += 1
            st[f"active{kind.upper()}"] += 1
            st[f"max{kind.upper()}"] = max(st[f"max{kind.upper()}"], st[f"active{kind.upper()}"])
            lab = cred_label(self)
            if lab == 'unknown': st["unknownCreds"] += 1
            if mixed: st["mixedBookRequests"] += 1
            if not book_ids: st["unknownBookRequests"] += 1
            for b in book_ids: st["requestsByBook"][b] = st["requestsByBook"].get(b, 0) + 1
            for c in chapter_ids: st["requestsByChapter"][c] = st["requestsByChapter"].get(c, 0) + 1
            sig = hashlib.sha256(text.encode('utf-8', 'ignore')).hexdigest()[:16]
            seen = STATE.setdefault("seen_sigs", {})
            prev = seen.get(sig)
            if prev is not None: st["identicalRequestCount"] += 1
            if prev == 'ok': st["duplicateCompletedBatchCount"] += 1
            elif prev == 'fail': st["retryCount"] += 1
            seen[sig] = 'pending'
            entry = {"id": rid, "start": now_ms(), "end": None, "path": self.path, "kind": kind,
                     "book": (book_ids[0] if book_ids else ''),
                     "bookIds": book_ids, "chapterIds": chapter_ids, "markerCount": len(marks),
                     "mixedBooks": mixed, "sig": sig,
                     "chapter": (marks[0][1] if marks else ''), "line": (marks[0][2] if marks else ''),
                     "voiceSha256": voice_sha, "model": tts_model, "ttsTextPreview": tts_text_preview,
                     "cred": lab, "len": len(body), "status": None, "outcome": "pending",
                     "durMs": None, "active": {"llm": st["activeLLM"], "tts": st["activeTTS"]}}
            STATE["requests"].append(entry)
        try:
            with LOCK:
                scen = 'normal' if 'redirect-same-target' in self.path else next_scenario(kind)
                delay = STATE["config"][kind].get("delayMs", 0) or 0
            if delay:
                time.sleep(delay / 1000.0)
            status = 200
            if scen in ('401', '403', '429', '500'):
                status = int(scen); self._send(status, json.dumps({"error": "mock " + scen}),
                                                extra={"Retry-After": "1"}); return
            if scen == 'http504':
                status = 504; self._send(504, json.dumps({"error": "mock 504"})); return
            if scen == 'timeout':
                time.sleep(STATE["timeoutSec"]); status = 504; self._send(504, json.dumps({"error": "timeout"})); return
            if scen == 'redirect-cross':
                self._send(302, b'', extra={"Location": f"https://10.0.2.2:{ARGS.target_port}/redirect-target"})
                status = 302; return
            if scen == 'redirect-same':
                self._send(302, b'', extra={"Location": "/redirect-same-target?step=final"}); status = 302; return

            if kind == 'tts':
                voice = ''
                try: voice = str((req.get('audio') or {}).get('voice', ''))[:80]
                except Exception: pass
                self._send(200, json.dumps({"choices": [{"message": {"audio": {"data": wav_b64_for(voice, entry['id'].lstrip('r'))}}}]}))
            elif scen == 'empty':
                self._send(200, json.dumps({"choices": [{"message": {"content": ""}}]}))
            elif scen == 'truncated':
                self._send(200, json.dumps({"choices": [{"message": {"content": '{"lines":[{"i":0'}}]}))
            elif scen == 'missing':
                self._send(200, json.dumps({"choices": [{"message": {"content": '{"characters":[],"lines":[]}'}}]}))
            else:
                prompt = "\n".join(m.get('content') or '' for m in (req.get('messages') or [])
                                   if m.get('role') == 'user')
                self._send(200, json.dumps({"choices": [{"message": {"content": ann_for(prompt)}}]}))
        finally:
            with LOCK:
                st = STATE["stats"]
                st[f"active{kind.upper()}"] = max(0, st[f"active{kind.upper()}"] - 1)
                entry["end"] = now_ms()
                entry["durMs"] = entry["end"] - entry["start"]
                entry["status"] = locals().get('status', 0) or 0
                if entry["status"] == 200:
                    st["success"] += 1; entry["outcome"] = "ok"
                    if locals().get('scen', 'normal') in ('empty', 'truncated', 'missing'):
                        entry["outcome"] = "biz_invalid"; st["bizInvalid"] += 1
                    elif entry.get("mixedBooks"):
                        entry["outcome"] = "mixed_fixture"; st["mixedFixture"] += 1
                    elif not entry.get("bookIds"):
                        entry["outcome"] = "unknown_fixture"; st["unknownFixture"] += 1
                    else:
                        st["bizOk"] += 1
                else: st["fail"] += 1; entry["outcome"] = f"http{entry['status']}"
                try: STATE.get("seen_sigs", {})[entry.get("sig")] = ('ok' if entry.get('outcome') == 'ok' else 'fail')
                except Exception: pass
                st["status"][str(entry["status"])] = st["status"].get(str(entry["status"]), 0) + 1
                persist(entry)


BOOK_CHARS = {
    'A': [('林夏', 'female', 'youth'), ('陈默', 'male', 'youth')],
    'B': [('顾川', 'male', 'youth'), ('沈月', 'female', 'youth')],
    'C': [('陆沉', 'male', 'middle'), ('白芷', 'female', 'youth')],
}


def ann_for(prompt):
    """Deterministic annotation: quotes -> character, prose -> narrator; full characters list."""
    mbook = re.search(r'QG([ABC])\d{3}L\d{2}', prompt)
    items = re.findall(r'(?m)^\s*(\d+)\s*[.、．:：]\s*(.+)$', prompt)
    if not mbook:
        # strict mode: never assume book A for unknown fixtures (sample book is connectivity-only)
        lines = [{"i": int(idx), "speaker": "旁白", "skip": False} for idx, _ in items]
        return json.dumps({"characters": [], "lines": lines, "unknown_fixture": True}, ensure_ascii=False)
    letter = mbook.group(1)
    chars = BOOK_CHARS.get(letter, BOOK_CHARS['A'])
    lines = []
    for idx, text in items:
        mk = re.search(r'QG([ABC])(\d{3})L(\d{2})', text)
        is_dialogue = bool(mk and int(mk.group(3)) % 2 == 0)
        speaker = '旁白'
        if is_dialogue:
            for nm, _, _ in chars:
                if nm in text:
                    speaker = nm
                    break
            if speaker == '旁白':
                speaker = chars[0][0]
        rec = {"i": int(idx), "speaker": speaker, "skip": False}
        if is_dialogue:
            rec["tag"] = "(轻声)"
            rec["hint"] = "语气舒缓"
            rec["inlinetag"] = ""
        lines.append(rec)
    jchars = [{"name": nm, "aliases": [], "gender": g, "ageGroup": a, "voiceDescription": ""} for nm, g, a in chars]
    if 'QG35VOICE' in prompt:
        jchars.append({"name": "旁白", "aliases": []})
        for character in jchars:
            character["voiceDescription"] = "急促"
    return json.dumps({"characters": jchars, "lines": lines}, ensure_ascii=False)


ARGS = argparse.Namespace(port=8443, target_port=9443)


class TargetHandler(Handler):
    server_kind = 'target'


def serve(port, handler, cert, key):
    srv = ThreadingHTTPServer(('127.0.0.1', port), handler)
    if cert and key:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv


def main():
    global ARGS
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=8443)
    ap.add_argument('--target-port', type=int, default=9443)
    ap.add_argument('--cert', default='')
    ap.add_argument('--key', default='')
    ap.add_argument('--admin-token', default='')
    ap.add_argument('--keys', default='')
    ap.add_argument('--logdir', default='')
    AP = ap.parse_args()
    ARGS = AP
    STATE['admin'] = AP.admin_token
    STATE['logdir'] = AP.logdir
    for pair in AP.keys.split(','):
        if '=' in pair:
            k, v = pair.split('=', 1); STATE['keys'][k.strip()] = v.strip()
    serve(AP.port, Handler, AP.cert, AP.key)
    serve(AP.target_port, TargetHandler, AP.cert, AP.key)
    print(f"mock_llm_server listening 127.0.0.1:{AP.port} (target {AP.target_port})", flush=True)
    while True:
        time.sleep(3600)


if __name__ == '__main__':
    main()
