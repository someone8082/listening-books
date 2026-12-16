#!/usr/bin/env python3
"""Tiny admin client for mock_llm_server (avoids PowerShell JSON quoting issues)."""
import argparse
import json
import ssl
import urllib.request

CTX = ssl.create_default_context(); CTX.check_hostname = False; CTX.verify_mode = ssl.CERT_NONE
BASE = 'https://127.0.0.1:8443'
TOKEN = 'qgt-admin'


def request(path, payload=None):
    h = {'X-Admin-Token': TOKEN, 'Content-Type': 'application/json'}
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(BASE + path, data=data, headers=h, method='POST' if data else 'GET')
    return urllib.request.urlopen(req, context=CTX, timeout=20).read().decode()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('action', choices=['stats', 'reset', 'config', 'ping'])
    ap.add_argument('--json', default='')
    ap.add_argument('--json-file', default='')
    a = ap.parse_args()
    if a.action == 'reset': print(request('/__admin/reset', {}))
    elif a.action == 'config':
        raw = open(a.json_file, encoding='utf-8').read() if a.json_file else a.json
        print(request('/__admin/config', json.loads(raw)))
    elif a.action == 'stats': print(request('/__admin/stats'))
    else: print(request('/__admin/ping'))


if __name__ == '__main__':
    main()
