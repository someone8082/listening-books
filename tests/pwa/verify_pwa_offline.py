#!/usr/bin/env python3
"""Real Chrome headless PWA offline cold-start & update verifier (M5).

Uses only Python stdlib + local Chrome/Edge CDP WebSocket (zero third-party deps).
Modes:
  --mode repro : Reproduces offline cold-start on current dist/ (no extra reload).
  --mode full  : Full M5 acceptance:
                 1) Clean profile first load -> wait SW active (no reload)
                 2) Seed local book + cached chapter audio in IndexedDB + trigger /api/ request
                 3) Close Chrome + stop HTTP server (true offline)
                 4) Cold-start Chrome offline -> verify app shell renders, book & cached chapter load
                 5) Audit Cache Storage: no /api/, no keys, no private book text, no audio blobs
                 6) Deploy v2 build -> reload online -> verify SW updates & old cache purged
                 7) Stop server again -> cold-start Chrome offline -> verify v2 renders cleanly
"""
import argparse
import base64
import functools
import http.server
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CHROME_CANDIDATES = [
    r'C:\Program Files\Google\Chrome\Application\chrome.exe',
    r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
]


def find_browser():
    for p in CHROME_CANDIDATES:
        if os.path.exists(p):
            return p
    raise RuntimeError('Neither Chrome nor Edge found on host')


def pick_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class StaticDistServer:
    def __init__(self, directory, port):
        self.directory = directory
        self.port = port
        self.api_hits = []
        server_ref = self

        class QuietHandler(http.server.SimpleHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                if self.path.startswith('/api/'):
                    server_ref.api_hits.append(self.path)
                    body = json.dumps({'ok': True, 'secret': 'sk-demo-never-cache'}).encode('utf-8')
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                super().do_GET()

        handler = functools.partial(QuietHandler, directory=directory)
        self.httpd = http.server.ThreadingHTTPServer(('127.0.0.1', port), handler)
        self.httpd.allow_reuse_address = True
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


def ws_connect(ws_url):
    spec = ws_url.split('://', 1)[1]
    hostport, path = spec.split('/', 1)
    path = '/' + path
    host, port = hostport.split(':')
    s = socket.create_connection((host, int(port)), timeout=20)
    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        f'GET {path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\n'
        f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n'
    )
    s.sendall(req.encode())
    buf = b''
    while b'\r\n\r\n' not in buf:
        buf += s.recv(4096)
    if b' 101 ' not in buf.split(b'\r\n', 1)[0]:
        raise RuntimeError('WS handshake failed')
    return s


def ws_send(s, payload_dict):
    data = json.dumps(payload_dict).encode('utf-8')
    hdr = bytearray([0x81])
    n = len(data)
    if n < 126:
        hdr.append(0x80 | n)
    elif n < 65536:
        hdr.append(0x80 | 126)
        hdr += struct.pack('>H', n)
    else:
        hdr.append(0x80 | 127)
        hdr += struct.pack('>Q', n)
    mask = os.urandom(4)
    hdr += mask
    s.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))


def _recv_exact(s, n):
    buf = b''
    while len(buf) < n:
        c = s.recv(n - len(buf))
        if not c:
            raise EOFError()
        buf += c
    return buf


def ws_recv_json(s, timeout=15):
    s.settimeout(timeout)
    while True:
        h = _recv_exact(s, 2)
        b0, b1 = h[0], h[1]
        opcode = b0 & 0x0F
        ln = b1 & 0x7F
        if ln == 126:
            ln = struct.unpack('>H', _recv_exact(s, 2))[0]
        elif ln == 127:
            ln = struct.unpack('>Q', _recv_exact(s, 8))[0]
        payload = _recv_exact(s, ln) if ln else b''
        if opcode == 8:
            raise EOFError('closed')
        if opcode == 9:
            s.sendall(bytes([0x8A, 0x80]) + os.urandom(4))
            continue
        if opcode in (1, 2):
            return json.loads(payload.decode('utf-8', 'replace'))


class BrowserSession:
    def __init__(self, browser_exe, profile_dir, start_url):
        self.debug_port = pick_free_port()
        self.proc = subprocess.Popen(
            [
                browser_exe,
                '--headless=new',
                f'--remote-debugging-port={self.debug_port}',
                f'--user-data-dir={profile_dir}',
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-gpu',
                '--window-size=390,844',
                start_url,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        ws_url = None
        t0 = time.time()
        while time.time() - t0 < 15:
            try:
                raw = urllib.request.urlopen(f'http://127.0.0.1:{self.debug_port}/json', timeout=2).read()
                pages = json.loads(raw)
                cand = [p for p in pages if p.get('type') == 'page' and p.get('webSocketDebuggerUrl')]
                if cand:
                    ws_url = cand[0]['webSocketDebuggerUrl']
                    break
            except Exception:
                time.sleep(0.25)
        if not ws_url:
            self.close()
            raise RuntimeError('Failed to connect to Chrome CDP')
        self.sock = ws_connect(ws_url)
        self.seq = 0
        self.events = []
        self.call('Network.enable')
        self.call('Page.enable')
        self.call('Runtime.enable')
        self.call('Log.enable')

    def call(self, method, params=None, timeout=20):
        self.seq += 1
        cid = self.seq
        ws_send(self.sock, {'id': cid, 'method': method, 'params': params or {}})
        t0 = time.time()
        while time.time() - t0 < timeout:
            msg = ws_recv_json(self.sock, timeout=max(1, timeout - (time.time() - t0)))
            if msg.get('id') == cid:
                return msg
            self.events.append(msg)
        raise TimeoutError(f'CDP call timed out: {method}')

    def eval_js(self, expr, timeout=20):
        res = self.call(
            'Runtime.evaluate',
            {'expression': expr, 'returnByValue': True, 'awaitPromise': True},
            timeout=timeout,
        )
        if res.get('result', {}).get('exceptionDetails'):
            raise RuntimeError(json.dumps(res['result']['exceptionDetails'], ensure_ascii=False))
        return res.get('result', {}).get('result', {}).get('value')

    def drain_events(self, wait_sec=0.5):
        end = time.time() + wait_sec
        while time.time() < end:
            try:
                msg = ws_recv_json(self.sock, timeout=0.15)
                self.events.append(msg)
            except (socket.timeout, TimeoutError):
                break
            except Exception:
                break

    def failed_requests(self):
        out = []
        for ev in self.events:
            if ev.get('method') == 'Network.loadingFailed':
                p = ev.get('params', {})
                out.append({'type': p.get('type'), 'errorText': p.get('errorText')})
        return out

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass
        try:
            self.proc.terminate()
            self.proc.wait(timeout=5)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass
        time.sleep(0.5)


def inspect_caches(sess):
    return json.loads(sess.eval_js("""(async () => {
      const keys = await caches.keys();
      const detail = {};
      for (const k of keys) {
        const c = await caches.open(k);
        const reqs = await c.keys();
        detail[k] = reqs.map(r => new URL(r.url).pathname);
      }
      const regs = await navigator.serviceWorker.getRegistrations();
      return JSON.stringify({
        cacheKeys: keys,
        cacheEntries: detail,
        swActive: regs.map(r => ({ scope: r.scope, active: r.active?.state, scriptURL: r.active?.scriptURL })),
      });
    })()"""))


def wait_sw_active(sess, timeout=15):
    return json.loads(sess.eval_js(f"""(async () => {{
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((_, rej) => setTimeout(() => rej(new Error('SW ready timeout')), {timeout * 1000})),
      ]);
      // Wait briefly for install/activate promises to settle
      await new Promise(r => setTimeout(r, 600));
      return JSON.stringify({{
        scope: reg.scope,
        activeState: reg.active?.state || null,
        controlled: Boolean(navigator.serviceWorker.controller),
      }});
    }})()"""))


def run_repro(dist_dir, out_json):
    browser = find_browser()
    port = pick_free_port()
    profile = os.path.join(ROOT, 'tmp', f'pwa-profile-repro-{int(time.time())}')
    os.makedirs(profile, exist_ok=True)
    server = StaticDistServer(dist_dir, port)
    url = f'http://127.0.0.1:{port}/'
    report = {'mode': 'repro', 'distDir': dist_dir, 'port': port}
    try:
        # Step 1: First visit, wait for SW activation, DO NOT RELOAD
        s1 = BrowserSession(browser, profile, url)
        try:
            time.sleep(2.0)
            report['onlineFirstLoad'] = {
                'title': s1.eval_js('document.title'),
                'appTextLen': len(s1.eval_js('document.body.innerText') or ''),
                'sw': wait_sw_active(s1),
                'caches': inspect_caches(s1),
            }
            # Clear ephemeral HTTP disk cache (NOT Cache Storage / SW) to test true SW precache
            s1.call('Network.clearBrowserCache')
        finally:
            s1.close()

        # Step 2: Stop HTTP server completely (true offline)
        server.stop()
        server = None

        # Step 3: Cold start browser offline
        s2 = BrowserSession(browser, profile, url)
        try:
            time.sleep(2.5)
            s2.drain_events(0.6)
            body_text = s2.eval_js('document.body.innerText') or ''
            app_html_len = s2.eval_js('document.getElementById("app")?.innerHTML.length || 0')
            has_tabbar = bool(s2.eval_js('Boolean(document.querySelector(".tabbar"))'))
            failed = s2.failed_requests()
            report['offlineColdStart'] = {
                'title': s2.eval_js('document.title'),
                'appHtmlLen': app_html_len,
                'hasTabbar': has_tabbar,
                'bodyPreview': body_text[:160],
                'failedNetworkCount': len(failed),
                'failedRequests': failed[:10],
                'offlineRenderOk': bool(has_tabbar and app_html_len > 200),
            }
        finally:
            s2.close()
    finally:
        if server:
            server.stop()
        shutil.rmtree(profile, ignore_errors=True)

    if out_json:
        os.makedirs(os.path.dirname(out_json), exist_ok=True)
        with open(out_json, 'w', encoding='utf-8') as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


def run_full(dist_dir, out_json):
    browser = find_browser()
    port = pick_free_port()
    profile = os.path.join(ROOT, 'tmp', f'pwa-profile-full-{int(time.time())}')
    work_dist = os.path.join(ROOT, 'tmp', f'pwa-dist-staging-{int(time.time())}')
    shutil.copytree(dist_dir, work_dist)
    os.makedirs(profile, exist_ok=True)
    server = StaticDistServer(work_dist, port)
    url = f'http://127.0.0.1:{port}/'
    report = {'mode': 'full', 'port': port, 'steps': {}}
    try:
        # 1. Clean profile first visit -> wait SW active (NO reload)
        s1 = BrowserSession(browser, profile, url)
        try:
            time.sleep(2.0)
            sw_info = wait_sw_active(s1)
            caches_v1 = inspect_caches(s1)
            # Trigger a same-origin /api/ fetch and store local book + cached chapter audio in IDB + key in localStorage
            seed_res = json.loads(s1.eval_js("""(async () => {
              await fetch('./api/test-no-cache').then(r => r.json());
              const settings = JSON.parse(localStorage.getItem('qinggu_tts_settings_v1') || '{}');
              settings.mimo = { ...(settings.mimo || {}), apiKey: 'sk-pwa-secret-never-cache' };
              localStorage.setItem('qinggu_tts_settings_v1', JSON.stringify(settings));
              // Seed 1 book + 1 chapter + 1 audioCache blob directly via app IndexedDB
              await new Promise((resolve, reject) => {
                const req = indexedDB.open('qinggu_tts_db');
                req.onerror = () => reject(req.error);
                req.onsuccess = () => {
                  const db = req.result;
                  const tx = db.transaction(['books', 'chapters', 'characters', 'audioCache'], 'readwrite');
                  const now = Date.now();
                  tx.objectStore('books').put({
                    id: 'pwa-book-1', title: 'PWA离线测试书', author: '测试',
                    createdAt: now, updatedAt: now, chapterCount: 1, totalChars: 16,
                    lastChapterIndex: 0, lastLineIndex: 0, castMode: 'single',
                  });
                  tx.objectStore('chapters').put({
                    id: 'pwa-book-1:0', bookId: 'pwa-book-1', index: 0, title: '第一章 离线验证',
                    lines: [{ id: 'l0', text: '这是离线缓存验证句子。', speakerId: 'pwa-book-1:narrator', isDialogue: false }],
                    aiAnnotated: true, aiAnnotationStatus: 'done',
                  });
                  tx.objectStore('characters').put({
                    id: 'pwa-book-1:narrator', bookId: 'pwa-book-1', name: '旁白', isNarrator: true,
                    colorIndex: 0, engine: 'mimo_preset', presetVoice: 'bingtang', aliases: [],
                  });
                  const wav = new Uint8Array(64);
                  wav.set([0x52,0x49,0x46,0x46, 56,0,0,0, 0x57,0x41,0x56,0x45, 0x66,0x6d,0x74,0x20, 16,0,0,0, 1,0, 1,0, 0x80,0x3e,0,0, 0x00,0x7d,0,0, 2,0, 16,0, 0x64,0x61,0x74,0x61, 20,0,0,0]);
                  tx.objectStore('audioCache').put({
                    key: 'pwa-offline-audio-key', bookId: 'pwa-book-1', mimeType: 'audio/wav',
                    blob: new Blob([wav], { type: 'audio/wav' }), sizeBytes: wav.length, createdAt: now,
                  });
                  tx.oncomplete = () => resolve(true);
                  tx.onerror = () => reject(tx.error);
                };
              });
              return JSON.stringify({ seeded: true });
            })()"""))
            report['steps']['firstInstallOnline'] = {
                'status': 'PASS' if sw_info['activeState'] == 'activated' else 'FAIL',
                'sw': sw_info,
                'caches': caches_v1,
                'seeded': seed_res['seeded'],
            }
            s1.call('Network.clearBrowserCache')
        finally:
            s1.close()

        # 2. Stop server -> true offline cold start (WITHOUT having reloaded earlier!)
        server.stop()
        server = None

        s2 = BrowserSession(browser, profile, url)
        try:
            time.sleep(2.5)
            s2.drain_events(0.6)
            offline_check = json.loads(s2.eval_js(r"""(async () => {
              const hasTabbar = Boolean(document.querySelector('.tabbar'));
              const text = document.body.innerText || '';
              const hasBook = text.includes('PWA离线测试书');
              // Click book card open button -> open chapter list
              const card = [...document.querySelectorAll('.book-card')].find(el => (el.textContent||'').includes('PWA离线测试书'));
              const openBtn = card?.querySelector('.book-actions button.btn--primary');
              if (openBtn) openBtn.click();
              await new Promise(r => setTimeout(r, 700));
              const bookViewText = document.body.innerText || '';
              const hasChapter = bookViewText.includes('第一章 离线验证');
              // Audit Cache Storage for privacy/isolation
              const keys = await caches.keys();
              const allUrls = [];
              let leakedSecret = false;
              let leakedBook = false;
              for (const k of keys) {
                const c = await caches.open(k);
                const reqs = await c.keys();
                for (const req of reqs) {
                  allUrls.push(new URL(req.url).pathname);
                  const resp = await c.match(req);
                  if (resp) {
                    const txt = await resp.clone().text().catch(() => '');
                    if (txt.includes('sk-pwa-secret-never-cache') || txt.includes('sk-demo-never-cache')) leakedSecret = true;
                    if (txt.includes('PWA离线测试书')) leakedBook = true;
                  }
                }
              }
              const apiCached = allUrls.some(u => u.includes('/api/'));
              const audioCachedInShell = allUrls.some(u => /\.(mp3|wav|m4a|ogg)$/i.test(u));
              return JSON.stringify({
                hasTabbar, hasBook, hasChapter,
                cacheKeys: keys,
                cachedPathCount: allUrls.length,
                apiCached, audioCachedInShell, leakedSecret, leakedBook,
              });
            })()"""))
            failed_v1 = s2.failed_requests()
            ok_v1 = (
                offline_check['hasTabbar']
                and offline_check['hasBook']
                and offline_check['hasChapter']
                and not offline_check['apiCached']
                and not offline_check['audioCachedInShell']
                and not offline_check['leakedSecret']
                and not offline_check['leakedBook']
                and len(failed_v1) == 0
            )
            report['steps']['offlineColdStartV1'] = {
                'status': 'PASS' if ok_v1 else 'FAIL',
                **offline_check,
                'failedNetworkCount': len(failed_v1),
                'failedRequests': failed_v1[:5],
            }
        finally:
            s2.close()

        # 3. Deploy v2 build to staging dir (bump ONLY SHELL_CACHE constant + index marker) -> go online -> verify update
        sw_path = os.path.join(work_dist, 'sw.js')
        idx_path = os.path.join(work_dist, 'index.html')
        sw_src = open(sw_path, encoding='utf-8').read()
        sw_v2 = sw_src.replace("const SHELL_CACHE = 'qinggu-app-shell-", "const SHELL_CACHE = 'qinggu-app-shell-v2-", 1)
        open(sw_path, 'w', encoding='utf-8').write(sw_v2)
        idx_src = open(idx_path, encoding='utf-8').read()
        idx_v2 = idx_src.replace('</head>', '<meta name="qinggu-pwa-rev" content="rc1-v2" /></head>')
        open(idx_path, 'w', encoding='utf-8').write(idx_v2)

        server = StaticDistServer(work_dist, port)
        s3 = BrowserSession(browser, profile, url)
        try:
            time.sleep(2.5)
            upd = json.loads(s3.eval_js("""(async () => {
              const reg = await navigator.serviceWorker.ready;
              await reg.update();
              await new Promise(r => setTimeout(r, 1200));
              const keys = await caches.keys();
              const rev = document.querySelector('meta[name="qinggu-pwa-rev"]')?.getAttribute('content') || null;
              return JSON.stringify({ cacheKeys: keys, rev });
            })()"""))
            has_v2_cache = any('qinggu-app-shell-v2-' in k for k in upd['cacheKeys'])
            old_purged = len(upd['cacheKeys']) == 1 and has_v2_cache
            report['steps']['onlineUpgradeV2'] = {
                'status': 'PASS' if (has_v2_cache and old_purged) else 'FAIL',
                **upd,
                'oldCachePurged': old_purged,
            }
            s3.call('Network.clearBrowserCache')
        finally:
            s3.close()

        # 4. Stop server again -> cold start offline v2
        server.stop()
        server = None
        s4 = BrowserSession(browser, profile, url)
        try:
            time.sleep(2.5)
            s4.drain_events(0.5)
            v2_off = json.loads(s4.eval_js("""(() => JSON.stringify({
              hasTabbar: Boolean(document.querySelector('.tabbar')),
              hasBook: (document.body.innerText || '').includes('PWA离线测试书'),
              rev: document.querySelector('meta[name="qinggu-pwa-rev"]')?.getAttribute('content') || null,
            }))()"""))
            failed_v2 = s4.failed_requests()
            ok_v2 = v2_off['hasTabbar'] and v2_off['hasBook'] and v2_off['rev'] == 'rc1-v2' and len(failed_v2) == 0
            report['steps']['offlineColdStartV2'] = {
                'status': 'PASS' if ok_v2 else 'FAIL',
                **v2_off,
                'failedNetworkCount': len(failed_v2),
            }
        finally:
            s4.close()

        report['allPass'] = all(v.get('status') == 'PASS' for v in report['steps'].values())
    finally:
        if server:
            server.stop()
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(work_dist, ignore_errors=True)

    if out_json:
        os.makedirs(os.path.dirname(out_json), exist_ok=True)
        with open(out_json, 'w', encoding='utf-8') as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report.get('allPass') else 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--mode', choices=['repro', 'full'], required=True)
    ap.add_argument('--dist', default=os.path.join(ROOT, 'dist'))
    ap.add_argument('--out', default='')
    args = ap.parse_args()
    if args.mode == 'repro':
        sys.exit(run_repro(args.dist, args.out))
    else:
        sys.exit(run_full(args.dist, args.out))


if __name__ == '__main__':
    main()
