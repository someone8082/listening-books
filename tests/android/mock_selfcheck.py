#!/usr/bin/env python3
"""Self-check of the local mock HTTPS server (all branches) WITH hard assertions.

Requires server running with --admin-token qgt-admin etc. Exit code 1 if any assertion fails.
"""
import base64
import io
import json
import os
import ssl
import time
import urllib.error
import urllib.request
import wave

BASE = 'https://127.0.0.1:8443'
TARGET = 'https://127.0.0.1:9443'
TOKEN = 'qgt-admin'
CAFILE = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                      'tmp', 'mocktls', 'ca.pem')
CTX = ssl.create_default_context(); CTX.check_hostname = False; CTX.verify_mode = ssl.CERT_NONE


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def call(url, data=None, headers=None):
    h = {'Content-Type': 'application/json'}
    if headers: h.update(headers)
    req = urllib.request.Request(url, data=None if data is None else json.dumps(data).encode(),
                                 headers=h, method='POST' if data is not None else 'GET')
    try:
        r = urllib.request.urlopen(req, context=CTX, timeout=30)
        return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def admin(path, payload=None):
    h = {'X-Admin-Token': TOKEN, 'Content-Type': 'application/json'}
    if payload is None: return call(BASE + path, headers=h)
    return call(BASE + path, payload, h)


def stats():
    _, b = admin('/__admin/stats')
    return json.loads(b)['stats']


FAILS = []


def check(name, cond, detail=''):
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else ' :: ' + str(detail)))
    if not cond: FAILS.append(name)


def main():
    admin('/__admin/reset', {})
    st, _ = call(BASE + '/__admin/ping')
    check('admin_requires_token_403', st == 403, st)

    admin('/__admin/reset', {})
    admin('/__admin/config', {'llm': {'scenario': '401', 'delayMs': 0}})
    st, _ = call(BASE + '/v1/chat/completions', {'model': 'x', 'messages': [{'role': 'user', 'content': '0. 林夏 QGA001L01'}]},
                 {'api-key': 'sk-test-A'})
    s = stats()
    check('401_status', st == 401, st)
    check('401_logged', s['total'] == 1 and s['status'].get('401') == 1, s)

    # failSequence 429,429,normal
    admin('/__admin/reset', {})
    admin('/__admin/config', {'llm': {'failSequence': ['429', '429', 'normal']}})
    seq = []
    for _ in range(3):
        st, _ = call(BASE + '/v1/chat/completions', {'model': 'x', 'messages': [{'role': 'user', 'content': '0. 林夏 QGA001L01'}]})
        seq.append(st)
    s = stats()
    check('failSequence', seq == [429, 429, 200], seq)
    check('failSequence_counts', [s['total'], s['success'], s['fail']] == [3, 1, 2], (s['total'], s['success'], s['fail']))

    # delay actually delayed
    admin('/__admin/reset', {})
    admin('/__admin/config', {'llm': {'scenario': 'normal', 'delayMs': 400}})
    t0 = time.time()
    call(BASE + '/v1/chat/completions', {'model': 'x', 'messages': [{'role': 'user', 'content': '0. 林夏 QGA001L01'}]})
    dt = (time.time() - t0) * 1000
    check('delayMs_measured>=350', dt >= 350, dt)

    # http504 distinct from timeout
    admin('/__admin/reset', {})
    admin('/__admin/config', {'llm': {'scenario': 'http504'}})
    st, _ = call(BASE + '/v1/chat/completions', {'model': 'x', 'messages': [{'role': 'user', 'content': '0. 林夏 QGA001L01'}]})
    check('http504_status', st == 504, st)

    # tts branch -> wav data; non-silent
    admin('/__admin/reset', {})
    admin('/__admin/config', {'tts': {'scenario': 'normal', 'delayMs': 0}})
    st, b = call(BASE + '/v1/chat/completions',
                 {'model': 'mimo', 'messages': [{'role': 'user', 'content': 'TTS'}], 'audio': {'format': 'mp3', 'voice': 'mimo_default'}})
    check('tts_status', st == 200, st)
    data = json.loads(b)['choices'][0]['message']['audio']['data']
    raw = base64.b64decode(data)
    w = wave.open(io.BytesIO(raw))
    check('tts_wav_bytes>0', len(raw) > 0, len(raw))
    check('tts_wav_rate', w.getframerate() == 16000, w.getframerate())

    # redirect-same -> independent endpoint returns 200
    admin('/__admin/reset', {})
    admin('/__admin/config', {'llm': {'scenario': 'redirect-same'}})
    op = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=CTX))
    req = urllib.request.Request(BASE + '/v1/chat/completions', data=b'{}', headers={'Content-Type': 'application/json'}, method='POST')
    try:
        r = op.open(req, timeout=10); code, loc = r.status, r.headers.get('Location')
    except urllib.error.HTTPError as e:
        code, loc = e.code, e.headers.get('Location')
    check('redirect_same_302', code == 302 and loc and 'redirect-same-target' in loc, (code, loc))
    if loc:
        st2, _ = call('https://127.0.0.1:8443' + loc, {})
        check('redirect_same_target_200', st2 == 200, st2)

    # target server reachable & hasAuth counted
    st, _ = call(TARGET + '/redirect-target')
    _, b2 = admin('/__admin/stats')
    tg = json.loads(b2).get('target') or []
    check('target_reachable', st == 200, st)
    check('target_received_request', len(tg) > 0, tg[-1:] if tg else None)
    check('target_hasAuth_false_selfcheck', len(tg) > 0 and all(x.get('hasAuth') is False for x in tg), tg[-1:] if tg else None)

    # strict TLS with CA + hostname verification (localhost)
    try:
        sctx = ssl.create_default_context(cafile=CAFILE)
        rq = urllib.request.Request('https://localhost:8443/__admin/ping', headers={'X-Admin-Token': TOKEN})
        r = urllib.request.urlopen(rq, context=sctx, timeout=10)
        check('strict_tls_with_ca', r.status == 200, r.status)
    except Exception as e:
        check('strict_tls_with_ca', False, repr(e))

    if FAILS:
        print('FAILED:', FAILS)
        raise SystemExit(1)
    print('ALL MOCK SELFCHECKS PASSED')


if __name__ == '__main__':
    main()
