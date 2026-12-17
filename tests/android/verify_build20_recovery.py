#!/usr/bin/env python3
"""Build 20 real-Android-emulator data protection & recovery acceptance suite.

Runs strictly against `cn.qinggu.tts.mocktest` on an isolated clean API 36 AVD
(e.g. `qinggu_api36_clean`). Exercises real Android Keystore + AES-256-GCM
`BackupStore.java`, real WebView IndexedDB, cold restarts (`am force-stop`),
real `MockTestFault` injections, and `adb shell run-as` ciphertext audits.

All evidence (snapshots, diagnostics, filesystem audits, logcat, summary JSON)
is saved under `logs/android-tests/batch4/build20/<run-id>/`.
"""
import argparse
import base64
import hashlib
import json
import math
import os
import io
import re
import ssl
import struct
import subprocess
import sys
import tarfile
import time
import urllib.request
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
import cdp_eval  # noqa: E402
import cdp_setfile  # noqa: E402


PKG = "cn.qinggu.tts.mocktest"
ACTIVITY = "cn.qinggu.tts.mocktest/cn.qinggu.tts.MainActivity"
EXPECTED_MOCKTEST_CERT_SHA256 = "77:4D:BB:F5:26:87:8C:51:77:C0:ED:D9:CE:95:E9:B2:B7:40:CA:33:36:70:B0:FA:8A:AD:8A:4D:6B:74:17:6E"
SECRET_API_KEY = "sk-mimo-build20-secret-preserve-998877"
SECRET_LLM_KEY = "sk-llm-build20-secret-preserve-665544"


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest().upper()


def inspect_apk_file(apk_path: Path) -> dict:
    out = run_cmd([sys.executable, str(HERE / "inspect_apk.py"), str(apk_path)], check=True).stdout
    def grab(pat):
        m = re.search(pat, out)
        return m.group(1).strip() if m else ""
    return {
        "package": grab(r"MANIFEST package:\s*(\S+)"),
        "versionCode": grab(r"MANIFEST versionCode:\s*(\d+)"),
        "versionName": grab(r"MANIFEST versionName:\s*(\S+)"),
        "certSha256": grab(r"SHA-256:\s*([0-9A-Fa-f:]+)").upper(),
        "fileSha256": file_sha256(apk_path),
    }


def verify_target_identity(
    adb_bin: str,
    serial: str,
    expected_avd: str,
    apk_path: Path,
    expect_apk_sha256: str = "",
) -> dict:
    """M0-1 强身份核验：任何清数据操作前必须核对专用 AVD、serial、包名、版本、签名与 APK 哈希。"""
    if not serial.startswith("emulator-"):
        raise RuntimeError(f"REFUSE: serial '{serial}' 不是模拟器实例，严禁操作物理手机")
    if PKG != "cn.qinggu.tts.mocktest":
        raise RuntimeError(f"REFUSE: 仅允许专用测试包 cn.qinggu.tts.mocktest，当前={PKG}")
    if not apk_path.exists():
        raise RuntimeError(f"REFUSE: 本地 APK 不存在: {apk_path}")

    actual_avd = adb(adb_bin, serial, "shell", "getprop", "ro.boot.qemu.avd_name", check=True).stdout.strip()
    if actual_avd != expected_avd:
        raise RuntimeError(f"REFUSE: AVD 名称不匹配（期望 {expected_avd}，实际 {actual_avd}）")

    apk_info = inspect_apk_file(apk_path)
    if apk_info["package"] != PKG:
        raise RuntimeError(f"REFUSE: APK 包名不符（期望 {PKG}，实际 {apk_info['package']}）")
    if apk_info["certSha256"] != EXPECTED_MOCKTEST_CERT_SHA256:
        raise RuntimeError(f"REFUSE: APK 签名指纹不符（实际 {apk_info['certSha256']}）")
    if expect_apk_sha256 and apk_info["fileSha256"] != expect_apk_sha256.upper():
        raise RuntimeError(f"REFUSE: APK 文件 SHA-256 不符（期望 {expect_apk_sha256}，实际 {apk_info['fileSha256']}）")

    dump = adb(adb_bin, serial, "shell", "dumpsys", "package", PKG, check=True).stdout
    m_vc = re.search(r"versionCode=(\d+)", dump)
    m_vn = re.search(r"versionName=([^\s]+)", dump)
    inst_vc = m_vc.group(1) if m_vc else ""
    inst_vn = m_vn.group(1) if m_vn else ""
    if inst_vc != apk_info["versionCode"] or inst_vn != apk_info["versionName"]:
        raise RuntimeError(
            f"REFUSE: 模拟器已装版本 ({inst_vc}/{inst_vn}) 与本地 APK ({apk_info['versionCode']}/{apk_info['versionName']}) 不一致"
        )

    # 拉取设备上实际安装的 base.apk，核验与本地 APK 字节级 SHA-256 及签名完全一致
    pm_path_out = adb(adb_bin, serial, "shell", "pm", "path", PKG, check=True).stdout.strip()
    remote_apk = ""
    for line in pm_path_out.splitlines():
        if line.startswith("package:"):
            remote_apk = line.split("package:", 1)[1].strip()
            break
    if not remote_apk:
        raise RuntimeError(f"REFUSE: 无法定位设备已安装的 {PKG} APK 路径")
    pulled = ROOT / "tmp" / "m0-installed-verify.apk"
    pulled.parent.mkdir(parents=True, exist_ok=True)
    try:
        adb(adb_bin, serial, "pull", remote_apk, str(pulled), check=True)
        installed_info = inspect_apk_file(pulled)
        if installed_info["fileSha256"] != apk_info["fileSha256"]:
            raise RuntimeError(
                f"REFUSE: 设备已装 APK 哈希 ({installed_info['fileSha256']}) != 本地 APK ({apk_info['fileSha256']})"
            )
        if installed_info["certSha256"] != EXPECTED_MOCKTEST_CERT_SHA256:
            raise RuntimeError(f"REFUSE: 设备已装 APK 签名不符 ({installed_info['certSha256']})")
    finally:
        try:
            pulled.unlink()
        except OSError:
            pass

    return {
        "avd": actual_avd,
        "serial": serial,
        "package": PKG,
        "versionCode": inst_vc,
        "versionName": inst_vn,
        "certSha256": apk_info["certSha256"],
        "apkSha256": apk_info["fileSha256"],
    }


def mock_admin_call(base_url: str, token: str, path: str, payload=None):
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    headers = {"X-Admin-Token": token, "Content-Type": "application/json"}
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(base_url.rstrip("/") + path, data=data, headers=headers, method="POST" if data is not None else "GET")
    with urllib.request.urlopen(req, context=ctx, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def run_cmd(cmd, timeout=60, check=False):
    p = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    if check and p.returncode != 0:
        raise RuntimeError(f"cmd failed ({p.returncode}): {cmd}\nSTDOUT: {p.stdout[-800:]}\nSTDERR: {p.stderr[-800:]}")
    return p


def adb(adb_bin, serial, *args, timeout=60, check=False):
    return run_cmd([adb_bin, "-s", serial, *args], timeout=timeout, check=check)


def make_synth_wav_b64(freq_hz: int, duration_sec: float = 1.2) -> str:
    rate = 16000
    n = int(rate * duration_sec)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        frames = bytearray()
        for i in range(n):
            v = int(9000 * math.sin(2 * math.pi * freq_hz * i / rate))
            frames.extend(struct.pack("<h", v))
        w.writeframes(bytes(frames))
    return base64.b64encode(buf.getvalue()).decode("ascii")


def forward_cdp(adb_bin, serial, port):
    for _ in range(30):
        pid = adb(adb_bin, serial, "shell", "pidof", PKG).stdout.strip()
        if pid:
            first_pid = pid.split()[0]
            adb(adb_bin, serial, "forward", "--remove", f"tcp:{port}")
            r = adb(adb_bin, serial, "forward", f"tcp:{port}", f"localabstract:webview_devtools_remote_{first_pid}")
            if r.returncode == 0:
                try:
                    resp = urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=3)
                    pages = json.loads(resp.read())
                    if any(p.get("type") == "page" and "localhost" in (p.get("url") or "") for p in pages):
                        return first_pid
                except Exception:
                    pass
        time.sleep(1.0)
    raise RuntimeError("Timed out waiting for WebView DevTools socket")


def eval_js(port, expr, target="main", timeout=60):
    ws_url = cdp_eval.pick_ws_url(port, target)
    sock = cdp_eval.ws_connect(ws_url)
    sock.settimeout(timeout)
    try:
        cdp_eval.send_text(
            sock,
            json.dumps(
                {
                    "id": 1,
                    "method": "Runtime.evaluate",
                    "params": {"expression": expr, "returnByValue": True, "awaitPromise": True},
                }
            ),
        )
        while True:
            msg = json.loads(cdp_eval.recv_text(sock))
            if msg.get("id") == 1:
                if "error" in msg:
                    raise RuntimeError(f"CDP error: {msg['error']}")
                exc = msg.get("result", {}).get("exceptionDetails")
                if exc:
                    desc = exc.get("exception", {}).get("description") or json.dumps(exc, ensure_ascii=False)
                    raise RuntimeError(f"JS exception: {desc[:800]}")
                return msg.get("result", {}).get("result", {}).get("value")
    finally:
        try:
            sock.close()
        except Exception:
            pass


def wipe_webview_idb_on_disk(adb_bin, serial, port, wait_after_sec=3.0):
    """Realistic simulation of Chromium IndexedDB full database wipe on disk (leaves files/backup & localStorage intact)."""
    adb(adb_bin, serial, "shell", "am", "force-stop", PKG, check=True)
    time.sleep(0.8)
    adb(adb_bin, serial, "shell", "run-as", PKG, "rm", "-rf", "app_webview/Default/IndexedDB", check=True)
    time.sleep(0.5)
    adb(adb_bin, serial, "shell", "am", "start", "-n", ACTIVITY, check=True)
    pid = forward_cdp(adb_bin, serial, port)
    time.sleep(wait_after_sec)
    return pid


def cold_restart_app(adb_bin, serial, port, wait_after_sec=3.0):
    adb(adb_bin, serial, "shell", "am", "force-stop", PKG, check=True)
    time.sleep(1.0)
    adb(adb_bin, serial, "shell", "am", "start", "-n", ACTIVITY, check=True)
    pid = forward_cdp(adb_bin, serial, port)
    time.sleep(wait_after_sec)
    return pid


def wait_until(fn, timeout_sec=30.0, interval=0.5, label="condition"):
    deadline = time.time() + timeout_sec
    last_err = None
    while time.time() < deadline:
        try:
            val = fn()
            if val:
                return val
        except Exception as e:
            last_err = e
        time.sleep(interval)
    raise RuntimeError(f"Timeout waiting for {label} (last_err={last_err})")


def wait_native_status(port, pred, timeout_sec=45.0, label="native status"):
    def check():
        st = get_native_status(port)
        return st if pred(st) else None
    return wait_until(check, timeout_sec=timeout_sec, label=label)


def dump_full_idb_state(port):
    expr = r"""(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('qinggu_tts_db');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const readAll = (store) => new Promise((resolve, reject) => {
        if (!db.objectStoreNames.contains(store)) return resolve([]);
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      const [books, chapters, characters, clonedVoices, aiHistory] = await Promise.all([
        readAll('books'), readAll('chapters'), readAll('characters'), readAll('clonedVoices'), readAll('aiHistory')
      ]);
      db.close();
      const sha256 = async (str) => {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
        return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
      };
      const sortById = (arr) => [...arr].sort((a, b) => String(a.id ?? a.bookId ?? '').localeCompare(String(b.id ?? b.bookId ?? '')));
      const canonical = (v) => {
        if (v === null || typeof v !== 'object') return JSON.stringify(v);
        if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
        const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
        return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
      };
      const digest = await sha256(canonical({
        books: sortById(books),
        chapters: sortById(chapters),
        characters: sortById(characters),
        clonedVoices: sortById(clonedVoices),
        aiHistory: sortById(aiHistory),
      }));
      const voiceDigests = {};
      for (const v of sortById(clonedVoices)) {
        voiceDigests[v.id] = await sha256(v.base64Data || '');
      }
      const manualLines = [];
      for (const ch of sortById(chapters)) {
        for (const ln of ch.lines || []) {
          if (ln.manualSpeaker || ln.styleTag || ln.inlineTag || ln.directingHint) {
            manualLines.push({
              id: ln.id, speakerId: ln.speakerId, manualSpeaker: Boolean(ln.manualSpeaker),
              styleTag: ln.styleTag || '', inlineTag: ln.inlineTag || '', directingHint: ln.directingHint || '',
            });
          }
        }
      }
      const settingsRaw = localStorage.getItem('qinggu_tts_settings_v1') || '';
      let settings = {};
      try { settings = JSON.parse(settingsRaw); } catch {}
      return JSON.stringify({
        digest,
        bookCount: books.length,
        books: sortById(books).map(b => ({
          id: b.id, title: b.title, chapterCount: b.chapterCount,
          aiParsedChapters: b.aiParsedChapters, lastChapterIndex: b.lastChapterIndex,
          lastLineIndex: b.lastLineIndex, pendingReparse: b.pendingReparse || null,
        })),
        chapterCount: chapters.length,
        annotatedChapters: chapters.filter(c => c.aiAnnotated).length,
        characterCount: characters.length,
        characters: sortById(characters).map(c => ({
          id: c.id, name: c.name, isNarrator: Boolean(c.isNarrator), engine: c.engine,
          clonedVoiceId: c.clonedVoiceId || '', aliases: c.aliases || [], colorIndex: c.colorIndex,
          voiceDescription: c.voiceDescription || '', sentenceCount: c.sentenceCount,
        })),
        boundCharacters: characters.filter(c => c.clonedVoiceId).map(c => ({ id: c.id, name: c.name, engine: c.engine, clonedVoiceId: c.clonedVoiceId })),
        clonedVoiceCount: clonedVoices.length,
        voiceDigests,
        aiHistoryCount: aiHistory.length,
        aiHistoryMessageCount: aiHistory.reduce((n, h) => n + ((h.messages || []).length), 0),
        manualStyledLineCount: manualLines.length,
        manualStyledLinesSample: manualLines.slice(0, 6),
        hasMimoKey: Boolean(settings?.mimo?.apiKey),
        mimoKeyMatch: settings?.mimo?.apiKey === __MIMO_KEY__,
        llmKeyMatch: settings?.llm?.apiKey === __LLM_KEY__,
      });
    })()""".replace("__MIMO_KEY__", json.dumps(SECRET_API_KEY)).replace("__LLM_KEY__", json.dumps(SECRET_LLM_KEY))
    return json.loads(eval_js(port, expr))


def get_native_status(port):
    expr = "window.Capacitor.Plugins.NativeBackup.getStatus().then(r => JSON.stringify(r))"
    return json.loads(eval_js(port, expr))


def call_plugin(port, plugin, method, args=None):
    payload = json.dumps(args or {}, ensure_ascii=False)
    expr = f"window.Capacitor.Plugins.{plugin}.{method}({payload}).then(r => JSON.stringify(r ?? {{}}))"
    return json.loads(eval_js(port, expr))


def click_nav_tab(port, label):
    expr = f"""(() => {{
      const els = [...document.querySelectorAll('button,a')].filter(e => (e.textContent||'').replace(/\\s+/g,'') === {json.dumps(label)});
      if (els.length !== 1) throw new Error('nav tab count ' + els.length + ' for ' + {json.dumps(label)});
      els[0].click();
      return true;
    }})()"""
    eval_js(port, expr)
    time.sleep(0.6)


def click_button_in(port, container_selector, exact_text, timeout_sec=15.0):
    def try_click():
        expr = f"""(() => {{
          const root = {json.dumps(container_selector)} ? document.querySelector({json.dumps(container_selector)}) : document;
          if (!root) return 'NO_CONTAINER';
          const btns = [...root.querySelectorAll('button')].filter(b => (b.textContent||'').replace(/\\s+/g,'').trim() === {json.dumps(exact_text)});
          if (btns.length === 0) return 'NO_BUTTON';
          if (btns[0].disabled) return 'DISABLED';
          btns[0].click();
          return 'CLICKED';
        }})()"""
        return eval_js(port, expr) == "CLICKED"

    wait_until(try_click, timeout_sec=timeout_sec, interval=0.3, label=f"button '{exact_text}' in '{container_selector}'")


def audit_native_backup_files(adb_bin, serial, forbidden_plaintexts):
    """Pull real Android files/backup/ as a single binary tar stream via run-as and audit every file."""
    p = subprocess.run(
        [adb_bin, "-s", serial, "exec-out", "run-as", PKG, "tar", "-cf", "-", "-C", "files", "backup"],
        capture_output=True,
        timeout=30,
    )
    if p.returncode != 0 or not p.stdout:
        raise RuntimeError(f"tar backup audit failed rc={p.returncode} err={p.stderr[:300]}")
    files = []
    tmp_files = []
    leaks = []
    sizes = {}
    with tarfile.open(fileobj=io.BytesIO(p.stdout), mode="r:") as tf:
        for member in tf.getmembers():
            if not member.isfile():
                continue
            rel = member.name.lstrip("./")
            files.append(rel)
            if rel.endswith(".tmp"):
                tmp_files.append(rel)
            fobj = tf.extractfile(member)
            raw = fobj.read() if fobj else b""
            sizes[rel] = len(raw)
            for needle in forbidden_plaintexts:
                if needle.encode("utf-8") in raw:
                    leaks.append({"file": rel, "needle": needle})
    return {
        "fileCount": len(files),
        "files": sorted(files),
        "tmpFiles": tmp_files,
        "plaintextLeaks": leaks,
        "totalBytes": sum(sizes.values()),
    }


def save_diag(port, out_path):
    text = eval_js(port, "(async () => typeof window.__qingguReadDiagnostics === 'function' ? await window.__qingguReadDiagnostics() : 'MISSING')()")
    Path(out_path).write_text(str(text), encoding="utf-8")
    return len(str(text))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--adb", default=str(ROOT / "tmp" / "android-sdk" / "platform-tools" / "adb.exe"))
    ap.add_argument("--avd", default="qinggu_api36_clean", help="Dedicated test AVD name (required identity check)")
    ap.add_argument("--serial", required=True)
    ap.add_argument("--apk", default=str(ROOT / "tmp" / "apk" / "app-mockTest.apk"))
    ap.add_argument("--expect-apk-sha256", default="")
    ap.add_argument("--port", type=int, default=9333)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--mock-url", default="", help="In-emulator HTTPS mock baseUrl (e.g. https://10.0.2.2:8443/v1)")
    ap.add_argument("--mock-admin-url", default="https://127.0.0.1:8443")
    ap.add_argument("--mock-admin-token", default="qgt-admin")
    ap.add_argument("--mock-logdir", default="", help="Directory containing mock-requests.jsonl from mock_llm_server")
    ap.add_argument("--m0-business-only", action="store_true", help="Run M0 identity + recovery + post-restore AI/cache/offline closure")
    args = ap.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    adb_bin = args.adb
    serial = args.serial
    port = args.port

    report = {"serial": serial, "avd": args.avd, "pkg": PKG, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"), "scenarios": {}}

    def record(name, ok, detail):
        report["scenarios"][name] = {"ok": bool(ok), "detail": detail}
        status_tag = "PASS" if ok else "FAIL"
        print(f"[build20-e2e] {status_tag} {name}: {json.dumps(detail, ensure_ascii=False)[:360]}")
        (out_dir / "summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        if not ok:
            raise RuntimeError(f"Scenario failed: {name} -> {detail}")

    # M0-1) 清数据前强制核验专用 AVD、serial、包名、版本、签名与 APK 哈希；任一不符立即中止
    identity = verify_target_identity(
        adb_bin=adb_bin,
        serial=serial,
        expected_avd=args.avd,
        apk_path=Path(args.apk),
        expect_apk_sha256=args.expect_apk_sha256,
    )
    record("S0a_identity_verified_before_clear", True, identity)

    # 0) Clean app data (ONLY after strict identity verification!) & launch fresh mockTest
    adb(adb_bin, serial, "shell", "cmd", "connectivity", "airplane-mode", "disable")
    adb(adb_bin, serial, "shell", "pm", "clear", PKG, check=True)
    adb(adb_bin, serial, "shell", "pm", "grant", PKG, "android.permission.POST_NOTIFICATIONS")
    adb(adb_bin, serial, "logcat", "-c")
    pid = cold_restart_app(adb_bin, serial, port, wait_after_sec=3.0)
    call_plugin(port, "MockTestFault", "resetFaults")
    init_status = get_native_status(port)
    record(
        "S0_native_ready",
        init_status.get("available") is True and init_status.get("encrypted") is True and init_status.get("keystoreHealthy") is True,
        {"pid": pid, "status": init_status},
    )

    # 1) Configure secret API keys (& optional mock endpoint) in localStorage & import 200-chapter book C via real UI
    mimo_extra = (
        {"baseUrl": args.mock_url, "minIntervalMs": 50, "cloneMinIntervalMs": 50, "outputFormat": "wav"}
        if args.mock_url
        else {}
    )
    llm_extra = (
        {"provider": "custom", "baseUrl": args.mock_url, "model": "deepseek-chat"}
        if args.mock_url
        else {}
    )
    set_keys_js = f"""(() => {{
      const cur = JSON.parse(localStorage.getItem('qinggu_tts_settings_v1') || '{{}}');
      cur.mimo = Object.assign({{}}, cur.mimo || {{}}, {{ apiKey: {json.dumps(SECRET_API_KEY)} }}, {json.dumps(mimo_extra)});
      cur.llm = Object.assign({{}}, cur.llm || {{}}, {{ apiKey: {json.dumps(SECRET_LLM_KEY)} }}, {json.dumps(llm_extra)});
      cur.playback = Object.assign({{}}, cur.playback || {{}}, {{ rate: 3.0, prefetchCount: 0 }});
      localStorage.setItem('qinggu_tts_settings_v1', JSON.stringify(cur));
      return true;
    }})()"""
    eval_js(port, set_keys_js)

    book_c_path = ROOT / "tmp" / "testdata" / "testbook_C_200ch.txt"
    book_c_text = book_c_path.read_text(encoding="utf-8")
    eval_js(port, cdp_setfile.build_expr(book_c_text, book_c_path.name))
    wait_until(lambda: dump_full_idb_state(port)["chapterCount"] == 200, timeout_sec=45, label="200ch import")

    # Wait for automatic import backup v1
    v1_status = wait_native_status(
        port,
        lambda s: len(s.get("generations", [])) >= 1,
        timeout_sec=30,
        label="auto backup v1 after 200ch import",
    )
    record(
        "S1_import_200ch_auto_v1",
        v1_status["generations"][0]["summary"]["chapterCount"] == 200,
        {"gen": v1_status["generations"][0]["generation"], "summary": v1_status["generations"][0]["summary"]},
    )

    # 2) M0-2: Seed 3 genuine ClonedVoices + genuine CharacterProfile schema (engine=mimo_clone, aliases, colorIndex, voiceDescription, sentenceCount)
    #    + non-empty aiHistory + manualSpeaker/styleTag/inlineTag/directingHint + genuine BookPendingReparse (26/200 -> 174 remaining)
    wav1 = make_synth_wav_b64(260)
    wav2 = make_synth_wav_b64(390)
    wav3 = make_synth_wav_b64(520)
    wav1_sha = hashlib.sha256(wav1.encode("utf-8")).hexdigest()
    wav2_sha = hashlib.sha256(wav2.encode("utf-8")).hexdigest()
    wav3_sha = hashlib.sha256(wav3.encode("utf-8")).hexdigest()

    seed_rich_js = f"""(async () => {{
      const db = await new Promise((resolve, reject) => {{
        const req = indexedDB.open('qinggu_tts_db');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }});
      const tx = db.transaction(['books', 'chapters', 'characters', 'clonedVoices', 'aiHistory'], 'readwrite');
      const books = await new Promise((res, rej) => {{ const r = tx.objectStore('books').getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }});
      const book = books[0];
      const allChs = await new Promise((res, rej) => {{ const r = tx.objectStore('chapters').getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }});
      const bookChs = allChs.filter(c => c.bookId === book.id).sort((a, b) => a.index - b.index);

      const voices = [
        {{ id: 'cv-build20-1', name: '陆沉合成声', gender: 'male', ageGroup: 'middle', tags: ['低沉', '男主'], styleMode: 'pure', defaultStyle: '', mimeType: 'audio/wav', base64Data: {json.dumps(wav1)}, durationSec: 1.2, sizeBytes: {len(base64.b64decode(wav1))}, audioDigest: {json.dumps(wav1_sha[:16])}, createdAt: 1700000001000 }},
        {{ id: 'cv-build20-2', name: '白芷合成声', gender: 'female', ageGroup: 'youth', tags: ['清亮', '女主'], styleMode: 'pure', defaultStyle: '', mimeType: 'audio/wav', base64Data: {json.dumps(wav2)}, durationSec: 1.2, sizeBytes: {len(base64.b64decode(wav2))}, audioDigest: {json.dumps(wav2_sha[:16])}, createdAt: 1700000002000 }},
        {{ id: 'cv-build20-3', name: '旁白合成声', gender: 'neutral', ageGroup: 'middle', tags: ['旁白'], styleMode: 'pure', defaultStyle: '', mimeType: 'audio/wav', base64Data: {json.dumps(wav3)}, durationSec: 1.2, sizeBytes: {len(base64.b64decode(wav3))}, audioDigest: {json.dumps(wav3_sha[:16])}, createdAt: 1700000003000 }},
      ];
      for (const v of voices) tx.objectStore('clonedVoices').put(v);

      const narratorId = book.id + ':narrator';
      const luchenId = book.id + ':char:luchen';
      const baizhiId = book.id + ':char:baizhi';

      let narrCount = 0;
      let luchenCount = 0;
      let baizhiCount = 0;

      // 标注前 25 章（索引 0..24），并在第 1 章写入手工改派（manualSpeaker）与情绪/动作标签
      for (let i = 0; i < 25; i++) {{
        const ch = bookChs[i];
        const updatedLines = ch.lines.map((ln, idx) => {{
          let spk = narratorId;
          if (ln.isDialogue) {{
            if ((ln.text || '').includes('白芷')) spk = baizhiId;
            else if ((ln.text || '').includes('陆沉')) spk = luchenId;
            else spk = idx % 2 === 0 ? luchenId : baizhiId;
          }}
          if (spk === narratorId) narrCount += 1;
          else if (spk === luchenId) luchenCount += 1;
          else baizhiCount += 1;
          const patched = {{ ...ln, speakerId: spk }};
          if (i === 0 && idx === 1) {{
            patched.manualSpeaker = true;
            patched.styleTag = '(低沉)';
            patched.inlineTag = '[轻叹]';
            patched.directingHint = '语速略慢，沉稳收尾';
          }} else if (i === 0 && idx === 3) {{
            patched.manualSpeaker = true;
            patched.styleTag = '(轻快)';
          }}
          return patched;
        }});
        tx.objectStore('chapters').put({{ ...ch, lines: updatedLines, aiAnnotated: true, aiAnnotationStatus: 'complete' }});
      }}

      const chars = [
        {{ id: narratorId, bookId: book.id, name: '旁白', aliases: ['解说'], isNarrator: true, colorIndex: 0, gender: 'neutral', ageGroup: 'middle', engine: 'mimo_clone', clonedVoiceId: 'cv-build20-3', voiceDescription: '沉稳温和旁白', sentenceCount: narrCount, manualVoice: true }},
        {{ id: luchenId, bookId: book.id, name: '陆沉', aliases: ['陆先生', '老陆'], isNarrator: false, colorIndex: 1, gender: 'male', ageGroup: 'middle', engine: 'mimo_clone', clonedVoiceId: 'cv-build20-1', voiceDescription: '低沉克制中年男声', sentenceCount: luchenCount, manualVoice: true, manualProfile: true }},
        {{ id: baizhiId, bookId: book.id, name: '白芷', aliases: ['阿芷'], isNarrator: false, colorIndex: 2, gender: 'female', ageGroup: 'youth', engine: 'mimo_clone', clonedVoiceId: 'cv-build20-2', voiceDescription: '清亮灵动青年女声', sentenceCount: baizhiCount, manualVoice: true, manualProfile: true }},
      ];
      for (const c of chars) tx.objectStore('characters').put(c);

      tx.objectStore('aiHistory').put({{
        bookId: book.id,
        messages: [
          {{ role: 'user', content: '陆沉和白芷目前查到什么线索？' }},
          {{ role: 'assistant', content: '两人已核对完前 25 章关键记录，准备继续推进后续章节。' }},
        ],
        updatedAt: 1700000009000,
      }});

      const remainingIds = bookChs.slice(25).map(c => c.id);
      tx.objectStore('books').put({{
        ...book,
        castMode: 'multi',
        aiParsedChapters: 25,
        lastChapterIndex: 18,
        lastLineIndex: 2,
        pendingReparse: {{
          kind: 'parse',
          remainingChapterIds: remainingIds,
          totalChapters: 200,
          completedChapters: 25,
          detailedDirecting: false,
          updatedAt: 1700000010000,
        }},
      }});
      await new Promise((res, rej) => {{ tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }});
      db.close();
      return book.id;
    }})()"""
    main_book_id = eval_js(port, seed_rich_js)

    # Cold restart so app reloads the enriched DB into memory, then trigger v2 via Settings UI 「立即备份」
    cold_restart_app(adb_bin, serial, port, wait_after_sec=2.5)
    click_nav_tab(port, "设置")
    click_button_in(port, 'section[data-testid="data-protection-section"]', "立即备份")
    v2_status = wait_native_status(
        port,
        lambda s: len(s.get("generations", [])) >= 2 and s["generations"][0]["generation"] >= 2,
        timeout_sec=45,
        label="manual backup v2",
    )

    # Advance progress & add chapter 26 annotation (index 25), trigger v3 to test >=3 generations + rotation keeping 2 valid versions
    eval_js(
        port,
        f"""(async () => {{
          const db = await new Promise((resolve, reject) => {{
            const req = indexedDB.open('qinggu_tts_db');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          }});
          const tx = db.transaction(['books', 'chapters'], 'readwrite');
          const b = await new Promise((res, rej) => {{ const r = tx.objectStore('books').get({json.dumps(main_book_id)}); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }});
          const ch25 = await new Promise((res, rej) => {{ const r = tx.objectStore('chapters').get({json.dumps(main_book_id)} + ':25'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }});
          if (ch25) {{
            const narratorId = {json.dumps(main_book_id)} + ':narrator';
            const luchenId = {json.dumps(main_book_id)} + ':char:luchen';
            const baizhiId = {json.dumps(main_book_id)} + ':char:baizhi';
            const lines = ch25.lines.map((ln, idx) => ({{
              ...ln,
              speakerId: ln.isDialogue ? (idx % 2 === 0 ? luchenId : baizhiId) : narratorId,
            }}));
            tx.objectStore('chapters').put({{ ...ch25, lines, aiAnnotated: true, aiAnnotationStatus: 'complete' }});
          }}
          const rem = (b.pendingReparse?.remainingChapterIds || []).filter(id => id !== ({json.dumps(main_book_id)} + ':25'));
          tx.objectStore('books').put({{
            ...b,
            aiParsedChapters: 26,
            lastChapterIndex: 22,
            lastLineIndex: 3,
            pendingReparse: {{ ...b.pendingReparse, remainingChapterIds: rem, completedChapters: 26, updatedAt: 1700000012000 }},
          }});
          await new Promise((res, rej) => {{ tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }});
          db.close();
          return true;
        }})()""",
    )
    click_button_in(port, 'section[data-testid="data-protection-section"]', "立即备份")
    v3_status = wait_native_status(
        port,
        lambda s: s.get("latestAllocatedGeneration", 0) >= 3 and len(s.get("generations", [])) >= 1 and s["generations"][0]["generation"] >= 3,
        timeout_sec=45,
        label="manual backup v3",
    )
    v3_gen = v3_status["generations"][0]["generation"]
    verify_v3 = call_plugin(port, "NativeBackup", "verifyGeneration", {"generation": v3_gen})

    # Snapshot exact DB state BEFORE catastrophe
    snap_before_wipe = dump_full_idb_state(port)
    (out_dir / "db-before-wipe.json").write_text(json.dumps(snap_before_wipe, ensure_ascii=False, indent=2), encoding="utf-8")

    # Audit real Android private files/backup/ for ciphertext, no .tmp, no plaintext secrets
    fs_audit = audit_native_backup_files(
        adb_bin,
        serial,
        [SECRET_API_KEY, SECRET_LLM_KEY, "testbook_C_200ch", "陆沉合成声", wav1[:48], "陆沉", "白芷"],
    )
    (out_dir / "backup-files-audit.json").write_text(json.dumps(fs_audit, ensure_ascii=False, indent=2), encoding="utf-8")
    record(
        "S2_three_gens_and_ciphertext_audit",
        v3_gen >= 3
        and len(v3_status["generations"]) >= 2
        and verify_v3.get("valid") is True
        and len(fs_audit["tmpFiles"]) == 0
        and len(fs_audit["plaintextLeaks"]) == 0,
        {
            "v2Gen": v2_status["generations"][0]["generation"],
            "v3Gen": v3_gen,
            "retainedGens": [g["generation"] for g in v3_status["generations"]],
            "verifiedChunks": verify_v3.get("verifiedChunks"),
            "fileCount": fs_audit["fileCount"],
            "totalBytes": fs_audit["totalBytes"],
            "plaintextLeaks": fs_audit["plaintextLeaks"],
        },
    )

    # 3) Simulate real IndexedDB full wipe on disk -> cold restart -> verify anomaly prompt & frozen rotation -> click 「恢复数据」 -> bit-for-bit compare
    wipe_webview_idb_on_disk(adb_bin, serial, port, wait_after_sec=3.0)

    modal_text = wait_until(
        lambda: eval_js(port, "document.querySelector('div[role=\"dialog\"]')?.innerText || ''"),
        timeout_sec=20,
        label="RecoveryPromptModal visible after full IDB wipe",
    )
    status_while_frozen = get_native_status(port)
    # Confirm auto-rotation stayed frozen (still at v3, no empty v4 written!)
    assert status_while_frozen["latestAllocatedGeneration"] == v3_gen, f"Frozen guard violated: {status_while_frozen}"

    # Click 「恢复数据」 in the real UI modal
    click_button_in(port, 'div[role="dialog"]', "恢复数据")
    wait_until(
        lambda: eval_js(port, "!document.querySelector('div[role=\"dialog\"]')"),
        timeout_sec=60,
        label="RecoveryPromptModal closes after restore",
    )
    time.sleep(1.5)
    snap_after_wipe_restore = dump_full_idb_state(port)
    (out_dir / "db-after-wipe-restore.json").write_text(json.dumps(snap_after_wipe_restore, ensure_ascii=False, indent=2), encoding="utf-8")

    record(
        "S3_full_idb_wipe_and_exact_restore",
        snap_after_wipe_restore["digest"] == snap_before_wipe["digest"]
        and snap_after_wipe_restore["chapterCount"] == 200
        and snap_after_wipe_restore["clonedVoiceCount"] == 3
        and snap_after_wipe_restore["voiceDigests"] == snap_before_wipe["voiceDigests"]
        and snap_after_wipe_restore["aiHistoryCount"] == 1
        and snap_after_wipe_restore["aiHistoryMessageCount"] == 2
        and snap_after_wipe_restore["manualStyledLineCount"] >= 2
        and all(c.get("engine") == "mimo_clone" for c in snap_after_wipe_restore["characters"])
        and snap_after_wipe_restore["books"][0]["lastChapterIndex"] == 22
        and snap_after_wipe_restore["books"][0]["aiParsedChapters"] == 26
        and snap_after_wipe_restore["books"][0]["pendingReparse"]["completedChapters"] == 26
        and len(snap_after_wipe_restore["books"][0]["pendingReparse"]["remainingChapterIds"]) == 174
        and snap_after_wipe_restore["mimoKeyMatch"] is True
        and snap_after_wipe_restore["llmKeyMatch"] is True,
        {
            "modalDetected": "检测到本地书库数据异常" in modal_text,
            "digestBefore": snap_before_wipe["digest"][:16],
            "digestAfter": snap_after_wipe_restore["digest"][:16],
            "chapters": snap_after_wipe_restore["chapterCount"],
            "voices": snap_after_wipe_restore["clonedVoiceCount"],
            "aiHistoryMsgs": snap_after_wipe_restore["aiHistoryMessageCount"],
            "manualStyledLines": snap_after_wipe_restore["manualStyledLineCount"],
            "characters": snap_after_wipe_restore["characters"],
            "mimoKeyPreserved": snap_after_wipe_restore["mimoKeyMatch"],
            "llmKeyPreserved": snap_after_wipe_restore["llmKeyMatch"],
        },
    )

    # M0-2: 恢复后真实业务闭环（断点续跑 26/200 -> 仅剩 174 章 C027..C200 + 缓存两章捕获三音色真实线上传输参考音频摘要 + 飞行断网连播 24/24 + 冷启动无重复恢复提示）
    if args.mock_url:
        mock_reqs_file = Path(args.mock_logdir) / "mock-requests.jsonl" if args.mock_logdir else None

        def read_mock_reqs_after(offset_lines: int):
            if not mock_reqs_file or not mock_reqs_file.exists():
                return []
            lines = mock_reqs_file.read_text(encoding="utf-8", errors="replace").splitlines()
            out = []
            for raw in lines[offset_lines:]:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    out.append(json.loads(raw))
                except Exception:
                    pass
            return out

        def current_mock_line_count() -> int:
            if not mock_reqs_file or not mock_reqs_file.exists():
                return 0
            return len(mock_reqs_file.read_text(encoding="utf-8", errors="replace").splitlines())

        # M0-2A: 恢复后从第 27 章继续 26/200 断点，仅涉及剩余 174 章，按章节集合去重统计
        mock_admin_call(args.mock_admin_url, args.mock_admin_token, "/__admin/reset", {})
        llm_start_offset = current_mock_line_count()

        # 打开本书 -> 切到「角色与音色」 -> 点击「继续本轮普通解析（剩 174 章）」
        click_nav_tab(port, "书架")
        eval_js(
            port,
            """(() => {
              const card = [...document.querySelectorAll('article.book-card')].find(c => (c.querySelector('h3.book-title')?.textContent||'').includes('testbook_C_200ch'));
              if (!card) throw new Error('testbook_C_200ch card not found');
              card.querySelector('.book-actions button.btn--primary').click();
              return true;
            })()""",
        )
        time.sleep(0.8)
        eval_js(
            port,
            """(() => {
              const btn = [...document.querySelectorAll('button')].find(b => (b.textContent||'').trim().startsWith('角色与音色'));
              if (btn) btn.click();
              return true;
            })()""",
        )
        time.sleep(0.5)
        eval_js(
            port,
            """(() => {
              const btn = [...document.querySelectorAll('button')].find(b => (b.textContent||'').includes('继续本轮普通解析'));
              if (!btn) throw new Error('resume parse button not found: ' + [...document.querySelectorAll('button')].map(b => b.textContent.trim()).join('|'));
              btn.click();
              return btn.textContent.trim();
            })()""",
        )

        # 等待 174 章续跑全部完成（aiParsedChapters === 200 且 pendingReparse === null）
        wait_until(
            lambda: (
                (st := dump_full_idb_state(port))
                and st["books"][0]["aiParsedChapters"] == 200
                and st["books"][0]["pendingReparse"] is None
            ),
            timeout_sec=360,
            interval=3.0,
            label="resume AI parse remaining 174 chapters",
        )
        llm_reqs = [r for r in read_mock_reqs_after(llm_start_offset) if r.get("kind") == "llm"]
        unique_llm_chapters = sorted({cid for r in llm_reqs for cid in (r.get("chapterIds") or [])})
        overlap_old_26 = [cid for cid in unique_llm_chapters if cid <= "C026"]
        snap_after_resume = dump_full_idb_state(port)
        record(
            "M0_2A_post_restore_resume_174ch",
            len(unique_llm_chapters) == 174
            and unique_llm_chapters[0] == "C027"
            and unique_llm_chapters[-1] == "C200"
            and len(overlap_old_26) == 0
            and snap_after_resume["books"][0]["aiParsedChapters"] == 200
            and snap_after_resume["books"][0]["pendingReparse"] is None
            and snap_after_resume["manualStyledLineCount"] >= 2,
            {
                "llmBatchRequests": len(llm_reqs),
                "uniqueChaptersRequested": len(unique_llm_chapters),
                "firstChapter": unique_llm_chapters[0] if unique_llm_chapters else None,
                "lastChapter": unique_llm_chapters[-1] if unique_llm_chapters else None,
                "overlapWithFirst26": overlap_old_26,
                "manualStyledLinesPreserved": snap_after_resume["manualStyledLineCount"],
            },
        )

        # M0-2B: 闲时缓存第 1~2 章（24 句），从 Mock 服务端捕获旁白、陆沉、白芷实际线上传输的参考音频 SHA-256 摘要
        mock_admin_call(args.mock_admin_url, args.mock_admin_token, "/__admin/reset", {})
        tts_start_offset = current_mock_line_count()

        # 切回「章节」或直接点击顶部「闲时缓存」按钮
        eval_js(
            port,
            """(() => {
              const btn = [...document.querySelectorAll('button')].find(b => (b.textContent||'').includes('闲时缓存'));
              if (!btn) throw new Error('idle cache button not found');
              btn.click();
              return true;
            })()""",
        )
        time.sleep(0.6)
        # 在闲时缓存弹窗中分两步选择 起始章节=0 (第1章)、等待重渲染后再选 结束章节=1 (第2章)，点击「开始缓存」
        eval_js(
            port,
            """(() => {
              const dlg = document.querySelector('div[role="dialog"]');
              if (!dlg) throw new Error('idle cache dialog not open');
              const selects = [...dlg.querySelectorAll('select')];
              if (selects.length < 2) throw new Error('range selects not found');
              selects[0].value = '0';
              selects[0].dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })()""",
        )
        time.sleep(0.4)
        eval_js(
            port,
            """(() => {
              const dlg = document.querySelector('div[role="dialog"]');
              const selects = [...dlg.querySelectorAll('select')];
              selects[1].value = '1';
              selects[1].dispatchEvent(new Event('change', { bubbles: true }));
              return dlg.innerText.slice(-260);
            })()""",
        )
        time.sleep(0.4)
        eval_js(
            port,
            """(() => {
              const dlg = document.querySelector('div[role="dialog"]');
              const btn = [...dlg.querySelectorAll('button')].find(b => (b.textContent||'').includes('开始缓存'));
              if (!btn) throw new Error('start cache button not found: ' + [...dlg.querySelectorAll('button')].map(b => b.textContent.trim()).join('|'));
              btn.click();
              return btn.textContent.trim();
            })()""",
        )

        wait_until(
            lambda: "已完成" in (eval_js(port, "document.querySelector('div[role=\"dialog\"]')?.innerText || ''") or ""),
            timeout_sec=120,
            interval=1.0,
            label="idle cache 2 chapters (24 lines) done",
        )
        # 关闭闲时缓存弹窗
        eval_js(
            port,
            """(() => {
              const dlg = document.querySelector('div[role="dialog"]');
              const btn = dlg && [...dlg.querySelectorAll('button')].find(b => ['完成','关闭','收起'].includes((b.textContent||'').trim()));
              if (btn) btn.click();
              return true;
            })()""",
        )
        time.sleep(0.5)

        tts_reqs = [r for r in read_mock_reqs_after(tts_start_offset) if r.get("kind") == "tts"]
        wire_voice_counts = {}
        for r in tts_reqs:
            vs = r.get("voiceSha256") or ""
            wire_voice_counts[vs] = wire_voice_counts.get(vs, 0) + 1
        models_used = sorted({r.get("model") or "" for r in tts_reqs})
        record(
            "M0_2B_idle_cache_2ch_wire_voice_digests",
            len(tts_reqs) == 24
            and wire_voice_counts.get(wav3_sha, 0) > 0
            and wire_voice_counts.get(wav1_sha, 0) > 0
            and wire_voice_counts.get(wav2_sha, 0) > 0
            and models_used == ["mimo-v2.5-tts-voiceclone"],
            {
                "ttsRequests": len(tts_reqs),
                "modelsUsed": models_used,
                "narratorWireCount": wire_voice_counts.get(wav3_sha, 0),
                "luchenWireCount": wire_voice_counts.get(wav1_sha, 0),
                "baizhiWireCount": wire_voice_counts.get(wav2_sha, 0),
                "expectedDigests": {"narrator": wav3_sha[:16], "luchen": wav1_sha[:16], "baizhi": wav2_sha[:16]},
                "capturedDigests": {k[:16]: v for k, v in wire_voice_counts.items()},
            },
        )

        # M0-2C: 飞行模式断网连播第 1~2 章（24/24），跨章 0 新增请求，冷启动 0 重复恢复提示
        stats_before_offline = mock_admin_call(args.mock_admin_url, args.mock_admin_token, "/__admin/stats")["stats"]
        adb(adb_bin, serial, "shell", "cmd", "connectivity", "airplane-mode", "enable", check=True)
        time.sleep(1.0)

        # 切到「章节」点第 1 章进入播放页并开播
        eval_js(
            port,
            """(() => {
              const chTab = [...document.querySelectorAll('button')].find(b => (b.textContent||'').trim().startsWith('章节'));
              if (chTab) chTab.click();
              return true;
            })()""",
        )
        time.sleep(0.4)
        eval_js(
            port,
            """(() => {
              const firstCh = document.querySelector('.chapter-list .chapter-item button');
              if (!firstCh) throw new Error('first chapter item not found');
              firstCh.click();
              return true;
            })()""",
        )
        time.sleep(0.8)
        # 在播放页点击「播放」（若未自动开播）
        eval_js(
            port,
            """(() => {
              const btn = document.querySelector('button[aria-label="播放"]');
              if (btn) btn.click();
              return Boolean(btn);
            })()""",
        )

        def count_ended_events():
            txt = eval_js(port, "(async () => await window.__qingguReadDiagnostics())()") or ""
            return txt.count("player.audio.ended")

        ended_count = wait_until(
            lambda: (n := count_ended_events()) if False else (count_ended_events() if count_ended_events() >= 24 else 0),
            timeout_sec=90,
            interval=1.5,
            label="offline cross-chapter playback 24/24",
        )
        # 停止播放避免进入未缓存第 3 章发请求
        eval_js(
            port,
            """(() => {
              const btn = document.querySelector('button[aria-label="暂停"]');
              if (btn) btn.click();
              return Boolean(btn);
            })()""",
        )
        time.sleep(0.5)
        adb(adb_bin, serial, "shell", "cmd", "connectivity", "airplane-mode", "disable", check=True)
        time.sleep(1.0)
        stats_after_offline = mock_admin_call(args.mock_admin_url, args.mock_admin_token, "/__admin/stats")["stats"]
        new_requests_during_offline = stats_after_offline["total"] - stats_before_offline["total"]

        # 冷启动：绝不应弹出重复恢复提示弹窗
        cold_restart_app(adb_bin, serial, port, wait_after_sec=4.0)
        dup_modal = eval_js(port, "document.querySelector('div[role=\"dialog\"]')?.innerText || ''") or ""
        record(
            "M0_2C_offline_24_24_and_clean_cold_restart",
            ended_count >= 24 and new_requests_during_offline == 0 and dup_modal == "",
            {
                "endedEvents": ended_count,
                "newHttpRequestsDuringOffline": new_requests_during_offline,
                "duplicateRecoveryModalAfterRestart": dup_modal[:120],
            },
        )

        if args.m0_business_only:
            diag_len = save_diag(port, out_dir / "diag-export.txt")
            mem_diag = call_plugin(port, "MockTestFault", "getMemoryDiagnostics")
            (out_dir / "native-memory-diag.json").write_text(json.dumps(mem_diag, ensure_ascii=False, indent=2), encoding="utf-8")
            logcat = adb(adb_bin, serial, "logcat", "-d", "-v", "time").stdout
            (out_dir / "logcat.txt").write_text(logcat, encoding="utf-8")
            report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
            report["diagChars"] = diag_len
            report["hasChromiumIdbCorruptionInLogcat"] = "missing start of fragmented record" in logcat or "recovering from a corrupted" in logcat
            report["allPassed"] = all(v["ok"] for v in report["scenarios"].values())
            (out_dir / "summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"[build20-e2e] M0 BUSINESS CLOSURE COMPLETE: allPassed={report['allPassed']} diagChars={diag_len}")
            return

    # 4) Partial chapter loss (delete 1 chapter out of 200) -> cold start -> detects partial_missing -> freezes -> restores cleanly
    eval_js(
        port,
        f"""(async () => {{
          const db = await new Promise((resolve, reject) => {{
            const req = indexedDB.open('qinggu_tts_db');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          }});
          const tx = db.transaction('chapters', 'readwrite');
          tx.objectStore('chapters').delete({json.dumps(main_book_id)} + ':137');
          await new Promise((res, rej) => {{ tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }});
          db.close();
          return true;
        }})()""",
    )
    cold_restart_app(adb_bin, serial, port, wait_after_sec=3.0)
    partial_modal = wait_until(
        lambda: eval_js(port, "document.querySelector('div[role=\"dialog\"]')?.innerText || ''"),
        timeout_sec=20,
        label="partial_missing RecoveryPromptModal",
    )
    click_button_in(port, 'div[role="dialog"]', "恢复数据")
    wait_until(lambda: eval_js(port, "!document.querySelector('div[role=\"dialog\"]')"), timeout_sec=60, label="partial restore complete")
    snap_after_partial = dump_full_idb_state(port)
    record(
        "S4_partial_chapter_loss_recovery",
        "不完整" in partial_modal and snap_after_partial["digest"] == snap_before_wipe["digest"] and snap_after_partial["chapterCount"] == 200,
        {"modalSnippet": partial_modal[:120], "digestMatch": snap_after_partial["digest"] == snap_before_wipe["digest"]},
    )

    # 5) Unexpected whole-book disappearance + cloned-voice disappearance protection (native UNEXPECTED_DATA_LOSS)
    # Import second book A (3ch), back up as v4 (C + A), then delete book A directly in IDB without delete_book op
    book_a_path = ROOT / "tmp" / "testdata" / "testbook_A_3ch.txt"
    eval_js(port, cdp_setfile.build_expr(book_a_path.read_text(encoding="utf-8"), book_a_path.name))
    wait_until(lambda: dump_full_idb_state(port)["bookCount"] == 2, timeout_sec=30, label="2 books after importing A")
    v4_status = wait_native_status(
        port,
        lambda s: s.get("latestAllocatedGeneration", 0) >= v3_gen + 1 and len(s.get("generations", [])) >= 1 and s["generations"][0]["summary"]["bookCount"] == 2,
        timeout_sec=30,
        label="backup v4 with 2 books",
    )
    v4_gen = v4_status["generations"][0]["generation"]
    snap_two_books = dump_full_idb_state(port)
    book_a_id = [b["id"] for b in snap_two_books["books"] if b["id"] != main_book_id][0]

    # Silently drop book A directly from IndexedDB (simulating unexpected loss)
    eval_js(
        port,
        f"""(async () => {{
          const db = await new Promise((resolve, reject) => {{
            const req = indexedDB.open('qinggu_tts_db');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          }});
          const tx = db.transaction(['books', 'chapters', 'characters'], 'readwrite');
          tx.objectStore('books').delete({json.dumps(book_a_id)});
          for (const storeName of ['chapters', 'characters']) {{
            const all = await new Promise((res, rej) => {{ const r = tx.objectStore(storeName).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }});
            for (const item of all) if (item.bookId === {json.dumps(book_a_id)}) tx.objectStore(storeName).delete(item.id);
          }}
          await new Promise((res, rej) => {{ tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }});
          db.close();
          return true;
        }})()""",
    )
    cold_restart_app(adb_bin, serial, port, wait_after_sec=3.0)
    missing_book_modal = wait_until(
        lambda: eval_js(port, "document.querySelector('div[role=\"dialog\"]')?.innerText || ''"),
        timeout_sec=20,
        label="missing whole book RecoveryPromptModal",
    )
    # Also test: clicking 「暂不恢复」 then navigating to Settings confirms 「立即备份」 is disabled while frozen!
    click_button_in(port, 'div[role="dialog"]', "暂不恢复")
    time.sleep(0.5)
    click_nav_tab(port, "设置")
    manual_btn_disabled = eval_js(
        port,
        """(() => {
          const sec = document.querySelector('section[data-testid="data-protection-section"]');
          const btn = [...sec.querySelectorAll('button')].find(b => (b.textContent||'').trim() === '立即备份');
          return Boolean(btn && btn.disabled);
        })()""",
    )
    # Verify native generation was NOT bumped by any background/manual write
    assert get_native_status(port)["latestAllocatedGeneration"] == v4_gen

    # Restore v4 via Settings UI (or cold restart modal) -> both books restored
    cold_restart_app(adb_bin, serial, port, wait_after_sec=3.0)
    wait_until(lambda: eval_js(port, "Boolean(document.querySelector('div[role=\"dialog\"]'))"), timeout_sec=20, label="modal reappears")
    click_button_in(port, 'div[role="dialog"]', "恢复数据")
    wait_until(lambda: eval_js(port, "!document.querySelector('div[role=\"dialog\"]')"), timeout_sec=60, label="2-book restore done")
    snap_two_restored = dump_full_idb_state(port)
    record(
        "S5_whole_book_loss_frozen_and_restored",
        "不完整" in missing_book_modal
        and manual_btn_disabled is True
        and snap_two_restored["digest"] == snap_two_books["digest"]
        and snap_two_restored["bookCount"] == 2,
        {
            "manualBtnDisabledWhileFrozen": manual_btn_disabled,
            "v4Gen": v4_gen,
            "digestMatch": snap_two_restored["digest"] == snap_two_books["digest"],
        },
    )

    # 5b) Cloned voices unexpected wipe -> cold start -> detects anomaly & restores all 3 cloned voices bit-for-bit
    eval_js(
        port,
        """(async () => {
          const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open('qinggu_tts_db');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          const tx = db.transaction('clonedVoices', 'readwrite');
          tx.objectStore('clonedVoices').clear();
          await new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
          db.close();
          return true;
        })()""",
    )
    cold_restart_app(adb_bin, serial, port, wait_after_sec=3.0)
    voice_wipe_modal = wait_until(
        lambda: eval_js(port, "document.querySelector('div[role=\"dialog\"]')?.innerText || ''"),
        timeout_sec=20,
        label="clonedVoices wipe RecoveryPromptModal",
    )
    click_button_in(port, 'div[role="dialog"]', "恢复数据")
    wait_until(lambda: eval_js(port, "!document.querySelector('div[role=\"dialog\"]')"), timeout_sec=60, label="voice restore done")
    snap_voices_restored = dump_full_idb_state(port)
    record(
        "S5b_cloned_voices_wipe_and_restore",
        "不完整" in voice_wipe_modal
        and snap_voices_restored["digest"] == snap_two_books["digest"]
        and snap_voices_restored["clonedVoiceCount"] == 3
        and snap_voices_restored["voiceDigests"] == snap_two_books["voiceDigests"],
        {
            "clonedVoiceCount": snap_voices_restored["clonedVoiceCount"],
            "digestMatch": snap_voices_restored["digest"] == snap_two_books["digest"],
        },
    )

    # 6) Fault injections on real Android BackupStore:
    #    6a) Restore epoch barrier (`RESTORE_BARRIER`) rejects stale commit after restoreEpoch increments
    restore_state_before = call_plugin(port, "NativeBackup", "getRestoreState")
    old_epoch = restore_state_before["restoreEpoch"]
    latest_manifest = call_plugin(port, "NativeBackup", "readGenerationManifest", {"generation": v4_gen})
    call_plugin(port, "NativeBackup", "beginRestore")
    call_plugin(port, "NativeBackup", "endRestore")
    restore_state_after = call_plugin(port, "NativeBackup", "getRestoreState")
    barrier_res = eval_js(
        port,
        f"""(async () => {{
          try {{
            await window.Capacitor.Plugins.NativeBackup.commitGeneration({{
              manifest: {json.dumps(latest_manifest)},
              retainCount: 2,
              expectedLatestGeneration: {v4_gen},
              expectedRestoreEpoch: {old_epoch},
            }});
            return JSON.stringify({{ rejected: false }});
          }} catch (e) {{
            return JSON.stringify({{ rejected: true, code: e?.code || '', msg: e?.message || String(e) }});
          }}
        }})()""",
    )
    barrier_obj = json.loads(barrier_res)

    #    6b) Write crash + Disk full + Keystore unavailable via MockTestFault
    call_plugin(port, "MockTestFault", "injectWriteCrash", {"enabled": True})
    crash_res = json.loads(
        eval_js(
            port,
            f"""(async () => {{
              try {{
                await window.Capacitor.Plugins.NativeBackup.commitGeneration({{
                  manifest: {json.dumps(latest_manifest)},
                  retainCount: 2,
                  expectedLatestGeneration: {v4_gen},
                  expectedRestoreEpoch: {restore_state_after["restoreEpoch"]},
                }});
                return JSON.stringify({{ rejected: false }});
              }} catch (e) {{
                return JSON.stringify({{ rejected: true, msg: e?.message || String(e) }});
              }}
            }})()""",
        )
    )
    call_plugin(port, "MockTestFault", "injectDiskFull", {"enabled": True})
    disk_res = json.loads(
        eval_js(
            port,
            f"""(async () => {{
              try {{
                await window.Capacitor.Plugins.NativeBackup.putChunk({{ category: 'progress', key: 'fault-disk-test', text: '[]' }});
                return JSON.stringify({{ rejected: false }});
              }} catch (e) {{
                return JSON.stringify({{ rejected: true, code: e?.code || '', msg: e?.message || String(e) }});
              }}
            }})()""",
        )
    )
    call_plugin(port, "MockTestFault", "injectDiskFull", {"enabled": False})

    call_plugin(port, "MockTestFault", "injectKeystoreUnavailable", {"enabled": True})
    ks_status = get_native_status(port)
    call_plugin(port, "MockTestFault", "injectKeystoreUnavailable", {"enabled": False})
    ks_recovered = call_plugin(port, "NativeBackup", "verifyGeneration", {"generation": v4_gen})

    record(
        "S6_native_fault_injections",
        barrier_obj.get("rejected") is True
        and barrier_obj.get("code") == "RESTORE_BARRIER"
        and crash_res.get("rejected") is True
        and disk_res.get("rejected") is True
        and disk_res.get("code") == "INSUFFICIENT_SPACE"
        and ks_status.get("keystoreHealthy") is False
        and ks_recovered.get("valid") is True,
        {
            "restoreBarrier": barrier_obj,
            "writeCrash": crash_res,
            "diskFull": disk_res,
            "keystoreHealthyDuringFault": ks_status.get("keystoreHealthy"),
            "v4StillValidAfterFaults": ks_recovered.get("valid"),
        },
    )

    # 7) Corrupt latest manifest (v4) AND corrupt index.enc -> rescan discovers previous valid v3 -> wipe IDB -> fallback restore v3 succeeds!
    corrupt_man = call_plugin(port, "MockTestFault", "corruptLatestBackupManifest")
    corrupt_idx = call_plugin(port, "MockTestFault", "corruptBackupIndex")
    listed_after_corrupt = call_plugin(port, "NativeBackup", "listGenerations")

    # Wipe IDB on disk & cold restart -> startup must offer v3 (previous valid) and restore cleanly!
    wipe_webview_idb_on_disk(adb_bin, serial, port, wait_after_sec=3.0)
    wait_until(lambda: eval_js(port, "Boolean(document.querySelector('div[role=\"dialog\"]'))"), timeout_sec=20, label="fallback recovery modal")
    click_button_in(port, 'div[role="dialog"]', "恢复数据")
    wait_until(lambda: eval_js(port, "!document.querySelector('div[role=\"dialog\"]')"), timeout_sec=60, label="fallback restore done")
    snap_fallback = dump_full_idb_state(port)

    # Also test P2-1 live on Android: after v4 was corrupted & rescanned, committing a new backup succeeds as v5 without STALE_GENERATION loop!
    click_nav_tab(port, "设置")
    click_button_in(port, 'section[data-testid="data-protection-section"]', "立即备份")
    v5_status = wait_native_status(
        port,
        lambda s: s.get("latestAllocatedGeneration", 0) >= v4_gen + 1 and len(s.get("generations", [])) >= 1 and s["generations"][0]["generation"] >= v4_gen + 1,
        timeout_sec=45,
        label="post-corrupt backup v5 without STALE_GENERATION loop",
    )
    verify_v5 = call_plugin(port, "NativeBackup", "verifyGeneration", {"generation": v5_status["generations"][0]["generation"]})
    verify_v3_still = call_plugin(port, "NativeBackup", "verifyGeneration", {"generation": v3_gen})

    record(
        "S7_corrupt_latest_and_index_rescan_fallback_and_v5",
        listed_after_corrupt.get("rescanned") is True
        and listed_after_corrupt.get("latestAllocatedGeneration") == v4_gen
        and listed_after_corrupt.get("latestRecoverableGeneration") == v3_gen
        and snap_fallback["digest"] == snap_before_wipe["digest"]
        and verify_v5.get("valid") is True
        and verify_v3_still.get("valid") is True,
        {
            "corruptedFile": corrupt_man.get("corruptedFile"),
            "corruptIdx": corrupt_idx,
            "rescanned": listed_after_corrupt.get("rescanned"),
            "latestAllocated": listed_after_corrupt.get("latestAllocatedGeneration"),
            "latestRecoverable": listed_after_corrupt.get("latestRecoverableGeneration"),
            "fallbackDigestMatchesV3": snap_fallback["digest"] == snap_before_wipe["digest"],
            "v5Gen": v5_status["generations"][0]["generation"],
            "v5Valid": verify_v5.get("valid"),
            "v3StillValid": verify_v3_still.get("valid"),
        },
    )

    # 8) Save direct in-memory diagnostics (without navigating Settings export) & logcat
    diag_len = save_diag(port, out_dir / "diag-export.txt")
    mem_diag = call_plugin(port, "MockTestFault", "getMemoryDiagnostics")
    (out_dir / "native-memory-diag.json").write_text(json.dumps(mem_diag, ensure_ascii=False, indent=2), encoding="utf-8")
    logcat = adb(adb_bin, serial, "logcat", "-d", "-v", "time").stdout
    (out_dir / "logcat.txt").write_text(logcat, encoding="utf-8")
    has_idb_corruption_log = "missing start of fragmented record" in logcat or "recovering from a corrupted" in logcat

    report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    report["diagChars"] = diag_len
    report["hasChromiumIdbCorruptionInLogcat"] = has_idb_corruption_log
    report["allPassed"] = all(v["ok"] for v in report["scenarios"].values())
    (out_dir / "summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[build20-e2e] ALL SCENARIOS COMPLETE: allPassed={report['allPassed']} diagChars={diag_len}")


if __name__ == "__main__":
    main()
