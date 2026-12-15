#!/usr/bin/env python3
"""Import a deterministic test fixture into the app's <input type=file> via CDP.

The verified path for the Android WebView is a page-side synthetic File:

    new File([text], name, {type: 'text/plain'}) -> DataTransfer -> input.files -> change

The app's own TXT-import handler then runs (parse -> chapter split -> IndexedDB).
`DOM.setFileInputFiles` did NOT work for this WebView (the page saw no file content),
so it is no longer the default path here.

Usage:
  python tests/android/cdp_setfile.py --fixture A            # testbook_A_3ch.txt
  python tests/android/cdp_setfile.py --fixture B
  python tests/android/cdp_setfile.py --fixture C
  python tests/android/cdp_setfile.py --file tmp/testdata/testbook_B_20ch.txt
  python tests/android/cdp_setfile.py --fixture A --expect-title testbook_A_3ch
"""
import argparse
import json
import os
import sys

import cdp_eval as c

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
TESTDATA = os.path.join(ROOT, 'tmp', 'testdata')
MANIFEST = os.path.join(TESTDATA, 'fixture-manifest.json')


def fixture_path(letter):
    if os.path.exists(MANIFEST):
        raw = json.load(open(MANIFEST, encoding='utf-8'))
        for b in raw.get('books', []):
            if b.get('letter') == letter:
                return os.path.join(TESTDATA, b.get('file'))
    return os.path.join(TESTDATA, {'A': 'testbook_A_3ch.txt', 'B': 'testbook_B_20ch.txt',
                                    'C': 'testbook_C_200ch.txt'}[letter])


def build_expr(text, name):
    # JSON.dumps -> a valid JS string literal (ensure_ascii=False keeps the Chinese text readable).
    return (
        "(() => {"
        "const t = " + json.dumps(text, ensure_ascii=False) + ";"
        "const i = document.querySelector('input[type=file]');"
        "if (!i) throw new Error('no input[type=file] on page');"
        "const f = new File([t], " + json.dumps(name, ensure_ascii=False) + ", {type: 'text/plain'});"
        "const dt = new DataTransfer(); dt.items.add(f);"
        "Object.defineProperty(i, 'files', {value: dt.files, configurable: true});"
        "i.dispatchEvent(new Event('change', {bubbles: true}));"
        "return JSON.stringify({files: i.files.length, name: i.files[0].name, size: i.files[0].size});"
        "})()"
    )


def evaluate(sock, expr):
    c.send_text(sock, json.dumps({'id': 1, 'method': 'Runtime.evaluate',
                                  'params': {'expression': expr, 'returnByValue': True,
                                             'awaitPromise': True}}))
    while True:
        m = json.loads(c.recv_text(sock))
        if m.get('id') == 1:
            return m


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=9333)
    ap.add_argument('--target', default='main')
    ap.add_argument('--fixture', choices=['A', 'B', 'C'])
    ap.add_argument('--file')
    ap.add_argument('--expect-title', default='')
    a = ap.parse_args()
    if not a.fixture and not a.file:
        ap.error('need --fixture A|B|C or --file <path>')
    path = a.file or fixture_path(a.fixture)
    if not os.path.exists(path):
        print('cdp_setfile: missing fixture file', path)
        sys.exit(1)
    text = open(path, encoding='utf-8').read()
    name = os.path.basename(path)
    sock = c.ws_connect(c.pick_ws_url(a.port, a.target))
    m = evaluate(sock, build_expr(text, name))
    if m.get('error'):
        print('cdp_setfile error:', json.dumps(m['error'], ensure_ascii=False))
        sys.exit(2)
    if (m.get('result') or {}).get('exceptionDetails'):
        print('cdp_setfile JS exception:', json.dumps(m['result']['exceptionDetails'], ensure_ascii=False)[:500])
        sys.exit(3)
    val = (m.get('result') or {}).get('result', {}).get('value')
    print('cdp_setfile: ok', json.dumps(json.loads(val), ensure_ascii=False) if val else val)
    if a.expect_title:
        # read back the shelf-visible title list is done by the caller; keep this hint only
        print('cdp_setfile: expect title', a.expect_title)


if __name__ == '__main__':
    main()
