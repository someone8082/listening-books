#!/usr/bin/env python3
"""Self-check of the local mock HTTPS server (all branches). Requires server already running."""
import json
import ssl
import urllib.request
import urllib.error

BASE = 'https://127.0.0.1:8443'
TARGET = 'https://127.0.0.1:9443'
TOKEN = 'qgt-admin'
CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def call(url, data=None, headers=None):
    req = urllib.request.Request(url, data=None if data is None else json.dumps(data).encode(),
                                 headers=headers or {'Content-Type': 'application/json'},
                                 method='POST' if data is not None else 'GET')
    try:
        r = urllib.request.urlopen(req, context=CTX, timeout=20)
        return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def admin(path, payload=None):
    h = {'X-Admin-Token': TOKEN, 'Content-Type': 'application/json'}
    if payload is None:
        return call(BASE + path, headers=h)
    return call(BASE + path, payload, h)


def stats():
    s, b = admin('/__admin/stats')
    return json.loads(b)['stats']


def main():
    admin('/__admin/reset', {})
    out = {}

    # admin token required
    st, _ = call(BASE + '/__admin/ping')
    out['admin_requires_token_403'] = st == 403

    # 401 branch counts
    admin('/__admin/config', {'llm': {'scenario': '401', 'delayMs': 0}})
    st, _ = call(BASE + '/v1/chat/completions', {'model': 'x', 'messages': [{'role': 'user', 'content': '0. 林夏 QGA001L01'}]},
                 {'Content-Type': 'application/json', 'api-key': 'sk-test-A'})
    out['401_status'] = st
    out['401_logged'] = stats()['total'] == 1 and stats()['status'].get('401') == 1

    # failSequence: 429, 429, normal
    admin('/__admin/reset', {})
    admin('/__admin/config', {'llm': {'failSequence': ['429', '429', 'normal']}})
    seq = []
    for _ in range(3):
        st, _ = call(BASE + '/v1/chat/completions', {'model': 'x', 'messages': [{'role': 'user', 'content': '0. 林夏 QGA001L01'}]})
        seq.append(st)
    out['failSequence'] = seq
    s = stats()
    out['failSequence_counts'] = [s['total'], s['success'], s['fail']]

    # tts branch returns wav data and is a tone (non-silent)
    admin('/__admin/reset', {})
    st, b = call(BASE + '/v1/chat/completions',
                 {'model': 'mimo', 'messages': [{'role': 'user', 'content': 'TTS'}], 'audio': {'format': 'mp3', 'voice': 'mimo_default'}})
    out['tts_status'] = st
    data = json.loads(b)['choices'][0]['message']['audio']['data']
    import base64, io, wave
    raw = base64.b64decode(data)
    w = wave.open(io.BytesIO(raw))
    out['tts_wav_bytes'] = len(raw)
    out['tts_wav_rate'] = w.getframerate()

    # redirect-same (no follow)
    admin('/__admin/reset', {})
    admin('/__admin/config', {'llm': {'scenario': 'redirect-same'}})
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=CTX))
    req = urllib.request.Request(BASE + '/v1/chat/completions', data=b'{}',
                                 headers={'Content-Type': 'application/json'}, method='POST')
    try:
        r = opener.open(req, timeout=10); out['redirect_same'] = (r.status, r.headers.get('Location'))
    except urllib.error.HTTPError as e:
        out['redirect_same'] = (e.code, e.headers.get('Location'))

    # target server reachable & hasAuth count
    st, _ = call(TARGET + '/redirect-target')
    out['target_reachable'] = st == 200
    s2, b2 = admin('/__admin/stats')
    out['target_list'] = json.loads(b2).get('target')

    print(json.dumps(out, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
