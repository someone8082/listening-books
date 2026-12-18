#!/usr/bin/env python3
"""Reusable Android emulator WebView/ADB/Mock driver for QingGu TTS RC1+ acceptance."""
import hashlib
import io
import json
import os
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.request
import wave

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ADB = os.path.join(ROOT, 'tmp', 'android-sdk', 'platform-tools', 'adb.exe')
SERIAL = os.environ.get('QG_SERIAL', 'emulator-5554')
PKG = 'cn.qinggu.tts.mocktest'
CDP_PORT = '9333'
BASE = 'https://127.0.0.1:8443'
TOKEN = 'qgt-admin'
CTX = ssl._create_unverified_context()

ENV = dict(os.environ)
ENV.update({
    'ANDROID_HOME': os.path.join(ROOT, 'tmp', 'android-sdk'),
    'ANDROID_SDK_ROOT': os.path.join(ROOT, 'tmp', 'android-sdk'),
    'ANDROID_USER_HOME': os.path.join(ROOT, 'tmp', 'android-home'),
    'ANDROID_EMULATOR_HOME': os.path.join(ROOT, 'tmp', 'android-home'),
    'ANDROID_AVD_HOME': os.path.join(ROOT, 'tmp', 'android-avd'),
    'TEMP': os.path.join(ROOT, 'tmp', 'tmpdir'),
    'TMP': os.path.join(ROOT, 'tmp', 'tmpdir'),
    'LOCALAPPDATA': os.path.join(ROOT, 'tmp', 'tmpdir'),
})


def adb(*args, timeout=120):
    p = subprocess.run([ADB, '-s', SERIAL] + list(args), capture_output=True,
                       text=True, encoding='utf-8', errors='replace', env=ENV, timeout=timeout)
    return p.stdout.strip()


def adb_bytes(*args, timeout=120):
    p = subprocess.run([ADB, '-s', SERIAL] + list(args), capture_output=True, env=ENV, timeout=timeout)
    return p.returncode, p.stdout, p.stderr


def adb_shell(cmd, timeout=120):
    return adb('shell', cmd, timeout=timeout)


def runas(cmd, timeout=120):
    return adb('shell', 'run-as ' + PKG + ' ' + cmd, timeout=timeout)


def runas_bytes(cmd, timeout=120):
    rc, out, err = adb_bytes('exec-out', 'run-as ' + PKG + ' ' + cmd, timeout=timeout)
    if rc != 0:
        raise RuntimeError(f'runas_bytes failed ({rc}): {err.decode(errors="ignore")[:300]}')
    return out


def cdp(code, timeout=120):
    fd, path = tempfile.mkstemp(prefix='qgjs_', suffix='.js', dir=os.path.join(ROOT, 'tmp'))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(code)
        p = subprocess.run([sys.executable, os.path.join(ROOT, 'tests', 'android', 'cdp_eval.py'),
                            '--port', CDP_PORT, '--target', 'main', '--expr-file', path],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=timeout)
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    if p.returncode != 0:
        raise RuntimeError('cdp_eval exit %s: %s / %s' % (p.returncode, p.stdout[-800:], p.stderr[-300:]))
    lines = [l for l in p.stdout.splitlines() if l.strip().startswith('{')]
    m = json.loads(lines[-1])
    r = m.get('result', {})
    if r.get('exceptionDetails'):
        raise RuntimeError('JS exception: ' + json.dumps(r['exceptionDetails'], ensure_ascii=False)[:800])
    return r.get('result', {}).get('value')


def cdp_json(code, timeout=120):
    v = cdp(code, timeout)
    return json.loads(v) if isinstance(v, str) else v


def _admin(path, data=None, timeout=20):
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(BASE + path, data=body,
                                 headers={'X-Admin-Token': TOKEN, 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, context=CTX, timeout=timeout) as r:
        return json.loads(r.read().decode())


def mock_stats():
    return _admin('/__admin/stats')


def mock_reset():
    for attempt in range(12):
        try:
            return _admin('/__admin/reset', {})
        except urllib.error.HTTPError as e:
            if e.code == 409 and attempt < 11:
                time.sleep(0.5)
                continue
            raise


def mock_config(llm=None, tts=None, custom_tts=None, timeout_sec=None):
    payload = {}
    if llm is not None:
        payload['llm'] = llm
    if tts is not None:
        payload['tts'] = tts
    if custom_tts is not None:
        payload['customTts'] = custom_tts
    if timeout_sec is not None:
        payload['timeoutSec'] = timeout_sec
    return _admin('/__admin/config', payload)


def mock_brief():
    s = mock_stats()['stats']
    keys = ['total', 'llm', 'tts', 'customTts', 'success', 'fail', 'status', 'activeLLM', 'activeTTS',
            'maxLLM', 'maxTTS', 'unknownCreds', 'mixedBookRequests', 'unknownBookRequests',
            'duplicateCompletedBatchCount', 'identicalRequestCount', 'retryCount', 'bizOk',
            'bizInvalid', 'requestsByBook', 'requestsByChapter']
    return {k: s.get(k) for k in keys}


def telemetry():
    raw = cdp("JSON.stringify(window.__qingguReadTelemetry ? window.__qingguReadTelemetry() : null)")
    return json.loads(raw) if raw and raw != 'null' else {}


def perf_summary():
    raw = cdp("JSON.stringify(window.__qingguReadPerfSummary ? window.__qingguReadPerfSummary() : null)")
    return json.loads(raw) if raw and raw != 'null' else {}


def native_annotation_stats():
    raw = cdp("window.__qingguReadNativeAnnotationStats ? window.__qingguReadNativeAnnotationStats().then(r => JSON.stringify(r)) : Promise.resolve('null')")
    return json.loads(raw) if raw and raw != 'null' else {}


def diagnostics_text():
    return cdp('__qingguReadDiagnostics()')


def idb_keys():
    js = """new Promise(res => { const r = indexedDB.open('qinggu_tts_db'); r.onsuccess = () => { const q = r.result.transaction('audioCache','readonly').objectStore('audioCache').getAll(); q.onsuccess = () => res(JSON.stringify(q.result.map(x => x.key).sort())); }; })"""
    return json.loads(cdp(js))


def native_audio_files():
    out = runas('ls files/audio_cache')
    if not out:
        return []
    return sorted(x.strip() for x in out.splitlines() if x.strip().endswith(('.wav', '.mp3')))


def native_state():
    out = runas('cat files/idle_cache/state.json')
    return json.loads(out) if out else None


def native_http_stats():
    out = runas('cat files/idle_cache/http_stats.json')
    if not out:
        return {'requests': 0, 'success': 0, 'failed': 0, 'retries': 0}
    try:
        return json.loads(out)
    except Exception:
        return {'requests': 0, 'success': 0, 'failed': 0, 'retries': 0}


def list_exported_files():
    out = runas('ls cache/exports')
    if not out or 'No such file' in out:
        return []
    return sorted(x.strip() for x in out.splitlines() if x.strip().endswith(('.wav', '.mp3')))


def pull_exported_file(filename, dest_path):
    raw = runas_bytes(f'cat "cache/exports/{filename}"')
    os.makedirs(os.path.dirname(dest_path), exist_ok=True)
    with open(dest_path, 'wb') as f:
        f.write(raw)
    return raw


def inspect_audio_bytes(raw):
    """Inspect WAV or MP3 bytes deterministically (header, SHA-256, format, sample rate, duration)."""
    info = {
        'bytes': len(raw),
        'sha256': hashlib.sha256(raw).hexdigest(),
        'headerHex': raw[:16].hex(),
        'valid': False,
    }
    if len(raw) >= 44 and raw[:4] == b'RIFF' and raw[8:12] == b'WAVE':
        try:
            with wave.open(io.BytesIO(raw), 'rb') as w:
                frames = w.getnframes()
                rate = w.getframerate()
                ch = w.getnchannels()
                sw = w.getsampwidth()
                pcm = w.readframes(frames)
            info.update({
                'format': 'wav',
                'channels': ch,
                'sampleRate': rate,
                'bitsPerSample': sw * 8,
                'frames': frames,
                'durationSec': round(frames / float(rate), 3) if rate else 0,
                'pcmBytes': len(pcm),
                'valid': frames > 0 and len(pcm) > 0,
            })
        except Exception as e:
            info['error'] = str(e)
    elif len(raw) >= 4 and (raw[:3] == b'ID3' or (raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0)):
        # Frame-by-frame MPEG Layer-3 parser (supports both CBR and VBR MPEG-1/2/2.5 + Xing/Info frames)
        off = 0
        if raw[:3] == b'ID3' and len(raw) >= 10:
            sz = ((raw[6] & 0x7F) << 21) | ((raw[7] & 0x7F) << 14) | ((raw[8] & 0x7F) << 7) | (raw[9] & 0x7F)
            off = 10 + sz
        sr_tbl = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]}
        br_v1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
        br_v2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
        sr = None
        first_br = None
        audio_frames = 0
        xing_frames = 0
        total_samples = 0
        bitrates_seen = set()
        while off + 4 <= len(raw):
            b0, b1, b2 = raw[off], raw[off + 1], raw[off + 2]
            if b0 == 0xFF and (b1 & 0xE0) == 0xE0:
                ver = (b1 >> 3) & 3
                layer = (b1 >> 1) & 3
                br_idx = (b2 >> 4) & 0xF
                sr_idx = (b2 >> 2) & 3
                pad = (b2 >> 1) & 1
                if ver in sr_tbl and layer == 1 and br_idx not in (0, 15) and sr_idx < 3:
                    frame_sr = sr_tbl[ver][sr_idx]
                    frame_br = (br_v1 if ver == 3 else br_v2)[br_idx]
                    spf = 1152 if ver == 3 else 576
                    flen = int((144 if ver == 3 else 72) * frame_br * 1000 / frame_sr) + pad
                    if flen > 0 and off + flen <= len(raw):
                        if sr is None:
                            sr = frame_sr
                            first_br = frame_br
                        chunk = raw[off:off + flen]
                        if b'Xing' in chunk[:64] or b'Info' in chunk[:64]:
                            xing_frames += 1
                        else:
                            audio_frames += 1
                            total_samples += spf
                            bitrates_seen.add(frame_br)
                        off += flen
                        continue
            off += 1
        exact_dur = round(total_samples / float(sr), 3) if (sr and total_samples > 0) else None
        avg_kbps = round((len(raw) * 8) / (exact_dur * 1000.0), 1) if exact_dur else first_br
        info.update({
            'format': 'mp3',
            'sampleRate': sr,
            'bitrateKbps': avg_kbps,
            'isVbr': len(bitrates_seen) > 1,
            'audioFrames': audio_frames,
            'xingInfoFrames': xing_frames,
            'durationSec': exact_dur,
            'valid': sr is not None and audio_frames > 0 and len(raw) > 512,
        })
    return info


def app_pid():
    return adb_shell('pidof ' + PKG).strip()


def forward_cdp():
    pid = app_pid()
    if not pid:
        raise RuntimeError('app not running')
    out = adb_shell('cat /proc/net/unix')
    sn = None
    for line in out.splitlines():
        if 'webview_devtools_remote_' + pid in line:
            sn = line.strip().split()[-1].lstrip('@')
            break
    if not sn:
        raise RuntimeError('no webview devtools socket for pid ' + pid)
    adb('forward', 'tcp:' + CDP_PORT, 'localabstract:' + sn)
    return sn


def cold_start():
    adb_shell('am force-stop ' + PKG)
    time.sleep(1)
    out = adb_shell('am start -W -n %s/cn.qinggu.tts.MainActivity' % PKG)
    for _ in range(40):
        time.sleep(1)
        try:
            if app_pid():
                break
        except Exception:
            pass
    time.sleep(3)
    forward_cdp()
    return out


def top_activity():
    out = adb_shell('dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity" | head -n 3')
    return out


def click_tab(label):
    js = (
        "(() => {"
        "const els = [...document.querySelectorAll('.tabbar button, .tabbar a, nav button')]"
        ".filter(e => (e.textContent||'').replace(/\\s+/g,'').trim() === %s);"
        "if (!els.length) return 'no';"
        "els[els.length - 1].click(); return 'yes';"
        "})()"
    ) % json.dumps(label, ensure_ascii=False)
    return cdp(js)
