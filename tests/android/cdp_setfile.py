#!/usr/bin/env python3
"""Set an <input type=file> files via Chrome DevTools Protocol (DOM.setFileInputFiles)."""
import argparse
import json
import sys

import cdp_eval as c


def roundtrip(s, msg_id, method, params):
    c.send_text(s, json.dumps({"id": msg_id, "method": method, "params": params}))
    while True:
        m = json.loads(c.recv_text(s))
        if m.get('id') == msg_id:
            return m


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=9333)
    ap.add_argument('--target', default='main')
    ap.add_argument('--file', required=True)
    a = ap.parse_args()
    s = c.ws_connect(c.pick_ws_url(a.port, a.target))
    r = roundtrip(s, 1, 'Runtime.evaluate', {'expression': "document.querySelector('input[type=file]')"})
    obj = r.get('result', {}).get('result', {}).get('objectId')
    if not obj:
        print('cdp_setfile: no file input found'); sys.exit(1)
    r2 = roundtrip(s, 2, 'DOM.setFileInputFiles', {'files': [a.file], 'objectId': obj})
    if 'error' in r2:
        print('cdp_setfile error:', json.dumps(r2['error'])); sys.exit(2)
    print('cdp_setfile: ok', a.file)


if __name__ == '__main__':
    main()
