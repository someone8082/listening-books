#!/usr/bin/env python3
"""Reusable APK identity, signing certificate, permission whitelist & isolation verifier."""
import argparse
import base64
import hashlib
import json
import os
import re
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, 'tests', 'android'))
import inspect_apk  # noqa: E402

STABLE_CERT = 'FB:2A:E5:C5:67:0A:D4:50:22:D8:C1:09:DA:72:A2:E2:FC:7A:ED:06:EC:E8:25:9B:CD:CC:8F:30:97:14:00:D7'
MOCK_CERT = '77:4D:BB:F5:26:87:8C:51:77:C0:ED:D9:CE:95:E9:B2:B7:40:CA:33:36:70:B0:FA:8A:AD:8A:4D:6B:74:17:6E'
MOCK_CA_SHA = '7544f25ba581a55dc19768bbbb606055c9cb4edb89fb8ec019a82377a265575a'

ALLOWED_PERMS = {
    'android.permission.INTERNET',
    'android.permission.RECORD_AUDIO',
    'android.permission.MODIFY_AUDIO_SETTINGS',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.WAKE_LOCK',
    'android.permission.ACCESS_NETWORK_STATE',
    'android.permission.RECEIVE_BOOT_COMPLETED',
}


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def has_dex_class(path, desc):
    with zipfile.ZipFile(path) as z:
        for name in z.namelist():
            if name.startswith('classes') and name.endswith('.dex'):
                if desc.encode() in z.read(name):
                    return True
    return False


def zip_has(path, needle):
    with zipfile.ZipFile(path) as z:
        return [n for n in z.namelist() if needle in n]


def manifest_has_attr(path, needle):
    with zipfile.ZipFile(path) as z:
        d = z.read('AndroidManifest.xml')
    return needle.encode('utf-16-le') in d or needle.encode() in d


def cert_sha_from_signing_block(path):
    with open(path, 'rb') as f:
        b = f.read()
    pairs, _ = inspect_apk.parse_signing_block(b)
    if pairs is None:
        return None
    for sid in (0x7109871a, 0xf05368c0):
        if sid in pairs:
            certs = inspect_apk.certs_from_scheme(pairs[sid])
            if certs:
                return inspect_apk.fp(certs[0])
    return None


def inspect_one(kind, path):
    out = {
        'kind': kind,
        'path': os.path.relpath(path, ROOT).replace('\\', '/'),
        'sizeBytes': os.path.getsize(path),
        'fileSha256': sha256_file(path),
    }
    with zipfile.ZipFile(path) as z:
        d = z.read('AndroidManifest.xml')
    info = inspect_apk.parse_manifest(d)
    out['package'] = info.get('package')
    out['versionCode'] = info.get('versionCode')
    out['versionName'] = info.get('versionName')
    out['certSha'] = cert_sha_from_signing_block(path)
    perms = sorted(set(info.get('permissions', [])))
    out['permissions'] = perms
    out['extraPermissions'] = sorted(
        set(perms) - ALLOWED_PERMS - {info.get('package', '') + '.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION'}
    )
    out['missingRequired'] = sorted({
        'android.permission.INTERNET',
        'android.permission.RECORD_AUDIO',
        'android.permission.MODIFY_AUDIO_SETTINGS',
        'android.permission.FOREGROUND_SERVICE',
        'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
        'android.permission.POST_NOTIFICATIONS',
    } - set(perms))
    out['hasNetworkSecurityConfigAttr'] = manifest_has_attr(path, 'networkSecurityConfig')
    out['mockCaEntries'] = zip_has(path, 'qinggu_mock_ca')
    out['hasMockTestFaultPlugin'] = has_dex_class(path, 'Lcn/qinggu/tts/mocktest/MockTestFaultPlugin;')
    if out['mockCaEntries']:
        with zipfile.ZipFile(path) as z:
            ca = z.read(out['mockCaEntries'][0])
        m = re.search(rb'-----BEGIN CERTIFICATE-----(.*?)-----END CERTIFICATE-----', ca, re.S)
        if m:
            der = base64.b64decode(re.sub(rb'\s+', b'', m.group(1)))
            out['mockCaSha256'] = hashlib.sha256(der).hexdigest()
        else:
            out['mockCaSha256'] = hashlib.sha256(ca).hexdigest()
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dir', required=True, help='Downloaded artifacts directory')
    ap.add_argument('--run-meta', default='', help='Optional JSON file from gh run view')
    ap.add_argument('--out', required=True, help='Output JSON path')
    args = ap.parse_args()

    run_meta = {}
    if args.run_meta and os.path.exists(args.run_meta):
        with open(args.run_meta, 'r', encoding='utf-8-sig') as f:
            run_meta = json.load(f)

    paths = {
        'preview': os.path.join(args.dir, 'qinggu-tts-preview-apk', 'app-preview.apk'),
        'v2preview': os.path.join(args.dir, 'qinggu-tts-v2preview-apk', 'app-v2Preview.apk'),
        'mocktest': os.path.join(args.dir, 'qinggu-tts-mocktest-apk', 'app-mockTest.apk'),
        'debug': os.path.join(args.dir, 'qinggu-tts-debug-apk', 'app-debug.apk'),
    }
    files = {k: inspect_one(k, p) for k, p in paths.items()}
    checks = {
        'preview.package': files['preview']['package'] == 'cn.qinggu.tts.preview',
        'v2preview.package': files['v2preview']['package'] == 'cn.qinggu.tts.v2preview',
        'mocktest.package': files['mocktest']['package'] == 'cn.qinggu.tts.mocktest',
        'debug.package': files['debug']['package'] == 'cn.qinggu.tts',
        'preview.certSha': (files['preview']['certSha'] or '').replace(':', '').lower() == STABLE_CERT.replace(':', '').lower(),
        'v2preview.certSha': (files['v2preview']['certSha'] or '').replace(':', '').lower() == STABLE_CERT.replace(':', '').lower(),
        'debug.certSha': (files['debug']['certSha'] or '').replace(':', '').lower() == STABLE_CERT.replace(':', '').lower(),
        'mocktest.certSha': (files['mocktest']['certSha'] or '').replace(':', '').lower() == MOCK_CERT.replace(':', '').lower(),
        'sameVersionCode': len({str(files[k]['versionCode']) for k in files}) == 1,
        'mocktest.hasNetworkSecurityConfigAttr': files['mocktest']['hasNetworkSecurityConfigAttr'] is True,
        'mocktest.hasMockCa': bool(files['mocktest']['mockCaEntries']),
        'mocktest.caSha256': files['mocktest'].get('mockCaSha256') == MOCK_CA_SHA,
        'mocktest.hasMockTestFaultPlugin': files['mocktest']['hasMockTestFaultPlugin'] is True,
        'preview.noNetworkSecurityConfigAttr': files['preview']['hasNetworkSecurityConfigAttr'] is False,
        'preview.noMockCa': not files['preview']['mockCaEntries'],
        'preview.noMockTestFaultPlugin': files['preview']['hasMockTestFaultPlugin'] is False,
        'v2preview.noNetworkSecurityConfigAttr': files['v2preview']['hasNetworkSecurityConfigAttr'] is False,
        'v2preview.noMockCa': not files['v2preview']['mockCaEntries'],
        'v2preview.noMockTestFaultPlugin': files['v2preview']['hasMockTestFaultPlugin'] is False,
        'debug.noNetworkSecurityConfigAttr': files['debug']['hasNetworkSecurityConfigAttr'] is False,
        'debug.noMockCa': not files['debug']['mockCaEntries'],
        'debug.noMockTestFaultPlugin': files['debug']['hasMockTestFaultPlugin'] is False,
        'no_extra_permissions_all': all(not files[k]['extraPermissions'] for k in files),
        'no_missing_required_all': all(not files[k]['missingRequired'] for k in files),
    }
    res = {
        'runMeta': run_meta,
        'files': files,
        'checks': checks,
        'allPass': all(checks.values()),
    }
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, 'w', encoding='utf-8') as f:
        json.dump(res, f, ensure_ascii=False, indent=2)
    print(json.dumps({
        'allPass': res['allPass'],
        'passed': sum(1 for v in checks.values() if v),
        'total': len(checks),
        'versionCode': files['preview']['versionCode'],
        'versionNames': {k: files[k]['versionName'] for k in files},
        'sha256': {k: files[k]['fileSha256'] for k in files},
    }, ensure_ascii=False, indent=2))
    return 0 if res['allPass'] else 1


if __name__ == '__main__':
    sys.exit(main())
