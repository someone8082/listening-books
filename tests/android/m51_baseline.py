"""M5.1 read-only v2preview baseline. No device writes or model downloads."""
import argparse
import datetime
import hashlib
import json
import math
from pathlib import Path
import re
import subprocess

import qg_driver as q

PACKAGE = 'cn.qinggu.tts.v2preview'
ROOT = Path(q.ROOT)
OUT = ROOT / 'logs' / 'm51'
CASES = {
    'short': '{name}，去{city}！',
    'names': '{name}和曾乐从重庆出发，经长沙到{city}。',
    'polyphone': '{city}分行的行长{name}沿着长街行走，重新称了称行李的重量。',
    'classical': '“{name}兄，此去{city}几日？”“若得顺风，明朝便可抵达。”',
    'numbers': '2026年12月{day}日，上午9点05分，气温为零下3.5摄氏度。',
    'mixed': '请打开 Wi-Fi，把 Android 设备的 CPU 使用率控制在 {day}% 以下。',
    'long': '清晨，{city}城外的河面还笼着薄雾。沿岸的树叶积了一夜的雨水，风一吹，水滴便落在青石板上。'
            '渡口那边，{name}提着灯，慢慢解开船头的麻绳。他回头望了一眼山路，又将灯举高了一些。'
            '远处传来一声汽笛，随后，第一班渡船载着赶集的人们离开了岸边，消失在河湾的尽头。',
    'switch': '去{city}的船还没走吧？|{name}，别急，我已经替你留了座。',
}


def corpus():
    rows = []
    for i in range(30):
        name = ['单明', '解平', '曾远', '仇安', '区宁'][i % 5]
        city = ['厦门', '乐山', '长安', '朝阳', '六安', '蚌埠'][i // 5]
        for category, text in CASES.items():
            parts = text.format(name=name, city=city, day=i+1).split('|')
            rows.append(dict(id=f'{category}-{i:02}', segments=[
                dict(voice='AB'[j], text=part) for j, part in enumerate(parts)]))
    assert len({r['id'] for r in rows}) == len(CASES) * 30
    assert len({tuple(s['text'] for s in r['segments']) for r in rows}) == len(rows)
    return json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode()


def collect(args):
    def shell(command):
        result = subprocess.run([args.adb, '-s', args.serial, 'shell', command],
                                capture_output=True, env=q.ENV, timeout=30, check=True)
        return result.stdout.decode('utf8', 'replace').strip()

    props = {k: shell('getprop ' + k) or None for k in (
        'ro.product.model', 'ro.product.device', 'ro.board.platform', 'ro.product.cpu.abilist',
        'ro.build.version.release', 'ro.build.version.sdk', 'ro.mi.os.version.name',
        'ro.hardware.egl', 'ro.kernel.qemu', 'ro.boot.qemu')}
    emulator = args.serial.startswith('emulator-') or '1' in (
        props['ro.kernel.qemu'], props['ro.boot.qemu'])
    if not shell('pidof ' + PACKAGE):
        raise RuntimeError('请先打开独立 v2preview 测试包，停在书架页')
    commands = {
        'apk': f'dumpsys package {PACKAGE} | grep -E "versionCode=|versionName="',
        'cpu': 'cat /proc/cpuinfo | grep -E "^(processor|Features|CPU part|Hardware)"',
        'gpu': 'dumpsys SurfaceFlinger | grep GLES',
        'vulkan': 'pm list features | grep vulkan',
        'vendorLibs': 'ls /vendor/lib64/libQnn* /vendor/lib64/libcdsprpc.so 2>/dev/null',
        'ram': 'grep -E "MemTotal|MemAvailable" /proc/meminfo',
        'storage': 'df -k /data',
        'screen': 'dumpsys power | grep mWakefulness=',
        'battery': 'dumpsys battery | grep -E "powered:|level:|scale:|temperature:|status:"',
        'thermal': 'dumpsys thermalservice | grep "Thermal Status"',
        'memory': f'dumpsys meminfo {PACKAGE} | grep "TOTAL PSS:"',
    }
    readings = {key: shell(cmd + ' || true') or None for key, cmd in commands.items()}
    pss = re.search(r'TOTAL PSS:\s*(\d+)', readings['memory'] or '')
    if not pss or not readings['apk'] or not props['ro.build.version.sdk']:
        raise RuntimeError('未取得有效 PSS、包版本或系统版本')
    return dict(deviceType='emulator' if emulator else 'physical-unverified',
                properties=props, readings=readings, baselinePssKiB=int(pss[1]),
                ambientC=args.ambient, package=PACKAGE, inference='NOT RUN',
                modelSha256=None, runtime=None, threads=None, backend=None)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--serial', help='Explicit device serial. Omit for corpus only.')
    parser.add_argument('--adb', default=q.ADB)
    parser.add_argument('--ambient', type=float)
    args = parser.parse_args()
    if args.ambient is not None and not math.isfinite(args.ambient):
        parser.error('ambient must be finite')
    OUT.mkdir(parents=True, exist_ok=True)
    data = corpus()
    digest = hashlib.sha256(data).hexdigest()
    (OUT / f'corpus-{digest[:12]}.json').write_bytes(data)
    print('corpus SHA256', digest)
    if args.serial:
        report = collect(args)
        now = datetime.datetime.now().astimezone()
        report.update(timestamp=now.isoformat(), corpusSha256=digest, seed=42)
        dest = OUT / (now.strftime('%Y%m%d-%H%M%S-%f') + '.json')
        dest.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
        print(dest.name, report['deviceType'], report['baselinePssKiB'], 'KiB')
