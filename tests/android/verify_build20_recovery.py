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
import struct
import subprocess
import sys
import tarfile
import time
import urllib.request
import wave
import io
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
import cdp_eval  # noqa: E402
import cdp_setfile  # noqa: E402


PKG = "cn.qinggu.tts.mocktest"
ACTIVITY = "cn.qinggu.tts.mocktest/cn.qinggu.tts.MainActivity"
SECRET_API_KEY = "sk-mimo-build20-secret-preserve-998877"
SECRET_LLM_KEY = "sk-llm-build20-secret-preserve-665544"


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
        boundCharacters: characters.filter(c => c.clonedVoiceId).map(c => ({ id: c.id, name: c.name, clonedVoiceId: c.clonedVoiceId })),
        clonedVoiceCount: clonedVoices.length,
        voiceDigests,
        aiHistoryCount: aiHistory.length,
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
    ap.add_argument("--serial", required=True)
    ap.add_argument("--port", type=int, default=9333)
    ap.add_argument("--out-dir", required=True)
    args = ap.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    adb_bin = args.adb
    serial = args.serial
    port = args.port

    report = {"serial": serial, "pkg": PKG, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"), "scenarios": {}}

    def record(name, ok, detail):
        report["scenarios"][name] = {"ok": bool(ok), "detail": detail}
        status_tag = "PASS" if ok else "FAIL"
        print(f"[build20-e2e] {status_tag} {name}: {json.dumps(detail, ensure_ascii=False)[:300]}")
        (out_dir / "summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        if not ok:
            raise RuntimeError(f"Scenario failed: {name} -> {detail}")

    # 0) Clean app data & launch fresh Build 20 mockTest
    adb(adb_bin, serial, "shell", "pm", "clear", PKG, check=True)
    adb(adb_bin, serial, "logcat", "-c")
    pid = cold_restart_app(adb_bin, serial, port, wait_after_sec=3.0)
    call_plugin(port, "MockTestFault", "resetFaults")
    init_status = get_native_status(port)
    record(
        "S0_native_ready",
        init_status.get("available") is True and init_status.get("encrypted") is True and init_status.get("keystoreHealthy") is True,
        {"pid": pid, "status": init_status},
    )

    # 1) Configure secret API keys in localStorage & import 200-chapter book C via real UI input[type=file]
    set_keys_js = f"""(() => {{
      const cur = JSON.parse(localStorage.getItem('qinggu_tts_settings_v1') || '{{}}');
      cur.mimo = Object.assign({{}}, cur.mimo || {{}}, {{ apiKey: {json.dumps(SECRET_API_KEY)} }});
      cur.llm = Object.assign({{}}, cur.llm || {{}}, {{ apiKey: {json.dumps(SECRET_LLM_KEY)} }});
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

    # 2) Add 3 synthetic cloned voices (real WAV Base64), AI-annotated chapters + bindings + pendingReparse + reading progress, then trigger v2 & v3
    wav1 = make_synth_wav_b64(260)
    wav2 = make_synth_wav_b64(390)
    wav3 = make_synth_wav_b64(520)

    seed_rich_js = f"""(async () => {{
      const db = await new Promise((resolve, reject) => {{
        const req = indexedDB.open('qinggu_tts_db');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }});
      const tx = db.transaction(['books', 'chapters', 'characters', 'clonedVoices'], 'readwrite');
      const books = await new Promise((res, rej) => {{ const r = tx.objectStore('books').getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }});
      const book = books[0];
      const allChs = await new Promise((res, rej) => {{ const r = tx.objectStore('chapters').getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }});
      const bookChs = allChs.filter(c => c.bookId === book.id).sort((a, b) => a.index - b.index);

      const voices = [
        {{ id: 'cv-build20-1', name: '男主合成声', gender: 'male', ageGroup: 'youth', tags: ['沉稳'], defaultStyle: '', mimeType: 'audio/wav', base64Data: {json.dumps(wav1)}, durationSec: 1.2, sizeBytes: {len(base64.b64decode(wav1))}, createdAt: 1700000001000 }},
        {{ id: 'cv-build20-2', name: '女主合成声', gender: 'female', ageGroup: 'youth', tags: ['清亮'], defaultStyle: '', mimeType: 'audio/wav', base64Data: {json.dumps(wav2)}, durationSec: 1.2, sizeBytes: {len(base64.b64decode(wav2))}, createdAt: 1700000002000 }},
        {{ id: 'cv-build20-3', name: '旁白合成声', gender: 'neutral', ageGroup: 'middle', tags: ['旁白'], defaultStyle: '', mimeType: 'audio/wav', base64Data: {json.dumps(wav3)}, durationSec: 1.2, sizeBytes: {len(base64.b64decode(wav3))}, createdAt: 1700000003000 }},
      ];
      for (const v of voices) tx.objectStore('clonedVoices').put(v);

      const chars = [
        {{ id: book.id + ':narrator', bookId: book.id, name: '旁白', gender: 'neutral', ageGroup: 'middle', description: '旁白', voiceSource: 'cloned', clonedVoiceId: 'cv-build20-3', isNarrator: true, color: '#6b7280', lineCount: 400 }},
        {{ id: book.id + ':hero', bookId: book.id, name: '林舟', gender: 'male', ageGroup: 'youth', description: '主角', voiceSource: 'cloned', clonedVoiceId: 'cv-build20-1', isNarrator: false, color: '#2563eb', lineCount: 120 }},
        {{ id: book.id + ':heroine', bookId: book.id, name: '沈晴', gender: 'female', ageGroup: 'youth', description: '女主', voiceSource: 'cloned', clonedVoiceId: 'cv-build20-2', isNarrator: false, color: '#db2777', lineCount: 110 }},
      ];
      for (const c of chars) tx.objectStore('characters').put(c);

      // Mark first 25 chapters AI-annotated and keep a real pendingReparse breakpoint for remaining 175 chapters
      for (let i = 0; i < 25; i++) {{
        const ch = bookChs[i];
        const updatedLines = ch.lines.map((ln, idx) => ({{
          ...ln,
          speakerId: ln.isDialogue ? (idx % 2 === 0 ? book.id + ':hero' : book.id + ':heroine') : book.id + ':narrator',
        }}));
        tx.objectStore('chapters').put({{ ...ch, lines: updatedLines, aiAnnotated: true, aiAnnotationStatus: 'complete' }});
      }}
      const remainingIds = bookChs.slice(25).map(c => c.id);
      tx.objectStore('books').put({{
        ...book,
        aiParsedChapters: 25,
        lastChapterIndex: 18,
        lastLineIndex: 2,
        pendingReparse: {{
          mode: 'unannotated',
          remainingChapterIds: remainingIds,
          totalChapters: 200,
          completedChapters: 25,
          startedAt: 1700000010000,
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

    # Advance progress & add chapter 26 annotation, trigger v3 to test >=3 generations + rotation keeping 2 valid versions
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
            tx.objectStore('chapters').put({{ ...ch25, aiAnnotated: true, aiAnnotationStatus: 'complete' }});
          }}
          const rem = (b.pendingReparse?.remainingChapterIds || []).filter(id => id !== ({json.dumps(main_book_id)} + ':25'));
          tx.objectStore('books').put({{
            ...b,
            aiParsedChapters: 26,
            lastChapterIndex: 22,
            lastLineIndex: 3,
            pendingReparse: {{ ...b.pendingReparse, remainingChapterIds: rem, completedChapters: 26 }},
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
        [SECRET_API_KEY, SECRET_LLM_KEY, "testbook_C_200ch", "男主合成声", wav1[:48], "林舟"],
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
        and snap_after_wipe_restore["books"][0]["lastChapterIndex"] == 22
        and snap_after_wipe_restore["books"][0]["aiParsedChapters"] == 26
        and snap_after_wipe_restore["books"][0]["pendingReparse"]["completedChapters"] == 26
        and snap_after_wipe_restore["mimoKeyMatch"] is True
        and snap_after_wipe_restore["llmKeyMatch"] is True,
        {
            "modalDetected": "检测到本地书库数据异常" in modal_text,
            "digestBefore": snap_before_wipe["digest"][:16],
            "digestAfter": snap_after_wipe_restore["digest"][:16],
            "chapters": snap_after_wipe_restore["chapterCount"],
            "voices": snap_after_wipe_restore["clonedVoiceCount"],
            "mimoKeyPreserved": snap_after_wipe_restore["mimoKeyMatch"],
            "llmKeyPreserved": snap_after_wipe_restore["llmKeyMatch"],
        },
    )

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
