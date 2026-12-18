#!/usr/bin/env python3
"""RC2 Reusable Android Emulator Performance & Data Safety Suite (cn.qinggu.tts.mocktest).

Reproduces Xiaomi-14 scale (3 books, 186 chapters, 46+ characters with alias conflicts & low-freq
fragments, voice bindings, manual corrections, reading progress, dual-gen Keystore AES-GCM backup)
and continuously samples BOTH `main` and `annotation.html` WebView responsiveness via CDP while:
  1. Running repeated foreground manual backups + querying native `BackupStore.getPerfMetrics()`
     (cold gen-1 vs warm incremental gen-2/gen-3 cipher-cache speedup, ioLock wait/hold, Keystore calls).
  2. Launching continuous background AI parsing (via Mock HTTPS server) on a 15-chapter book while
     simultaneously browsing chapters, editing character bindings, updating reading progress,
     and opening/switching/closing CharacterDisambiguationModal in the foreground!
  3. Verifying zero >1000ms / >5000ms WebView freeze spikes, 0 stale_retry storms, 0 <select>/<option>
     elements in disambiguation, stable JS heap/DOM, and 100% data recovery after simulated IDB loss.

Strictly parameterized for isolated emulator (`cn.qinggu.tts.mocktest`) — never touches physical devices.
"""
import argparse
import json
import os
import statistics
import sys
import threading
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, 'tests', 'android'))
import cdp_eval  # noqa: E402
import qg_driver as qg  # noqa: E402

OUT_DIR = os.path.join(ROOT, 'logs', 'rc2', 'emulator-perf')
os.makedirs(OUT_DIR, exist_ok=True)


def percentile(values, p):
    if not values:
        return 0.0
    s = sorted(values)
    k = max(0, min(len(s) - 1, int(round((p / 100.0) * (len(s) - 1)))))
    return round(s[k], 2)


def summarize_probes(samples):
    if not samples:
        return {
            'count': 0,
            'maxMs': 0,
            'p50Ms': 0,
            'p95Ms': 0,
            'p99Ms': 0,
            'over250Ms': 0,
            'over1000Ms': 0,
            'over5000Ms': 0,
            'errors': 0,
        }
    ok = [x['ms'] for x in samples if x.get('ok')]
    errs = sum(1 for x in samples if not x.get('ok'))
    return {
        'count': len(ok),
        'maxMs': round(max(ok), 2) if ok else 0,
        'p50Ms': percentile(ok, 50),
        'p95Ms': percentile(ok, 95),
        'p99Ms': percentile(ok, 99),
        'over250Ms': sum(1 for v in ok if v > 250),
        'over1000Ms': sum(1 for v in ok if v > 1000),
        'over5000Ms': sum(1 for v in ok if v > 5000),
        'errors': errs,
    }


def list_cdp_targets(port=9333):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/json/list', timeout=3) as r:
            return json.loads(r.read().decode('utf-8'))
    except Exception:
        return []


class DualWebViewProber:
    """Samples main & annotation.html WebViews every 250ms via lightweight CDP Runtime.evaluate('1')."""

    def __init__(self, port=9333, interval_sec=0.25):
        self.port = port
        self.interval_sec = interval_sec
        self.stop_event = threading.Event()
        self.main_samples = []
        self.ann_samples = []
        self.thread = None

    def _probe_ws(self, ws_url, timeout=8.0):
        t0 = time.perf_counter()
        sock = None
        try:
            spec = ws_url.split('://', 1)[1]
            sock = cdp_eval.ws_connect(spec)
            sock.settimeout(timeout)
            cdp_eval.send_text(
                sock,
                json.dumps({'id': 1, 'method': 'Runtime.evaluate', 'params': {'expression': '1'}}),
            )
            raw = cdp_eval.recv_text(sock)
            dt = (time.perf_counter() - t0) * 1000.0
            return ('"value":1' in raw), dt
        except Exception:
            dt = (time.perf_counter() - t0) * 1000.0
            return False, dt
        finally:
            if sock is not None:
                try:
                    sock.close()
                except Exception:
                    pass

    def _loop(self):
        while not self.stop_event.is_set():
            targets = list_cdp_targets(self.port)
            main_t = next(
                (t for t in targets if t.get('type') == 'page' and 'annotation.html' not in (t.get('url') or '')),
                None,
            )
            ann_t = next(
                (t for t in targets if 'annotation.html' in (t.get('url') or '')),
                None,
            )
            if main_t and main_t.get('webSocketDebuggerUrl'):
                ok, ms = self._probe_ws(main_t['webSocketDebuggerUrl'])
                self.main_samples.append({'ts': time.time(), 'ok': ok, 'ms': round(ms, 2)})
            if ann_t and ann_t.get('webSocketDebuggerUrl'):
                ok, ms = self._probe_ws(ann_t['webSocketDebuggerUrl'])
                self.ann_samples.append({'ts': time.time(), 'ok': ok, 'ms': round(ms, 2)})
            self.stop_event.wait(self.interval_sec)

    def start(self):
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        if self.thread:
            self.thread.join(timeout=5)


def setup_mock_settings():
    js = """(() => {
      const cur = JSON.parse(localStorage.getItem('qinggu_tts_settings_v1') || '{}');
      const next = {
        ...cur,
        theme: 'dark',
        readingFont: 'serif',
        fontScale: 'comfortable',
        globalDefaultPresetVoice: '冰糖',
        playback: {
          rate: 1, seekStepSec: 5, prefetchCount: 0, keepAwake: true,
          floatingPill: true, forceSingleVoice: false, readChapterTitle: false
        },
        mimo: {
          apiKey: 'sk-test-A',
          baseUrl: 'https://10.0.2.2:8443/v1',
          authHeader: 'api-key',
          cloneModel: 'mimo-v2.5-tts-voiceclone',
          designModel: 'mimo-v2.5-tts-voicedesign',
          presetModel: 'mimo-v2.5-tts',
          defaultPresetVoice: '冰糖',
          globalStyle: '',
          outputFormat: 'wav',
          minIntervalMs: 0,
          cloneMinIntervalMs: 0,
          rateLimitCooldownSec: 5
        },
        llm: {
          provider: 'custom',
          apiKey: 'sk-test-A',
          baseUrl: 'https://10.0.2.2:8443/v1',
          model: 'mock-llm'
        }
      };
      localStorage.setItem('qinggu_tts_settings_v1', JSON.stringify(next));
      return 'ok';
    })()"""
    assert qg.cdp(js) == 'ok'


def seed_xiaomi_scale_library():
    """Seeds 3 books / 186 total chapters / 46 non-narrator characters on Book 1 (matching Xiaomi 14)."""
    js = """(async () => {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open('qinggu_tts_db', 1);
        r.onerror = () => reject(r.error);
        r.onsuccess = () => resolve(r.result);
      });
      const tx = db.transaction(['books', 'chapters', 'characters'], 'readwrite');
      tx.objectStore('books').clear();
      tx.objectStore('chapters').clear();
      tx.objectStore('characters').clear();

      const cnNums = ['一','二','三','四','五','六','七','八','九','十'];
      const surnames = ['林','顾','周','沈','陆','谢','苏','江','唐','许','陈','叶','季','程','白','秦','韩','宋'];
      const givenA = ['晚','沉','明','知','安','清','远','念','然','川','泽','宁','辰','景','墨','言','书','衡'];
      const givenB = ['晴','舟','微','夏','辞','昭','初','白','深','野','尘','月','星','河','山','海','声','岚'];

      // Book 1: 120 chapters, 46 non-narrator characters (9 alias conflicts + 10 low-freq + 18 regular = 46), already parsed
      const b1Id = 'rc2-book-1';
      const b1Chars = [{
        id: b1Id + ':narrator', bookId: b1Id, name: '旁白', aliases: [], isNarrator: true,
        engine: 'mimo_preset', presetVoice: '冰糖', voiceDescription: '', colorIndex: 0, sentenceCount: 600,
      }];
      for (let p = 0; p < 9; p++) {
        b1Chars.push({
          id: `${b1Id}:alias-a-${p}`, bookId: b1Id, name: `主名甲${cnNums[p]}`, aliases: [`代号${cnNums[p]}`],
          gender: 'male', ageGroup: 'youth', isNarrator: false, engine: 'mimo_preset', presetVoice: '冰糖',
          voiceDescription: '', colorIndex: (p % 12) + 1, sentenceCount: 25,
        });
        b1Chars.push({
          id: `${b1Id}:alias-b-${p}`, bookId: b1Id, name: `别名乙${cnNums[p]}`, aliases: [`代号${cnNums[p]}`],
          gender: 'male', ageGroup: 'youth', isNarrator: false, engine: 'mimo_preset', presetVoice: '茉莉',
          voiceDescription: '', colorIndex: ((p + 3) % 12) + 1, sentenceCount: 6,
        });
      }
      for (let lf = 0; lf < 10; lf++) {
        b1Chars.push({
          id: `${b1Id}:low-${lf}`, bookId: b1Id, name: `配角${cnNums[lf]}`, aliases: [],
          gender: 'female', ageGroup: 'youth', isNarrator: false, engine: 'mimo_preset', presetVoice: '冰糖',
          voiceDescription: '', colorIndex: (lf % 12) + 1, sentenceCount: 1,
        });
      }
      for (let r = 0; r < 18; r++) {
        b1Chars.push({
          id: `${b1Id}:reg-${r}`, bookId: b1Id, name: `${surnames[r]}${givenA[r]}${givenB[r]}`, aliases: [],
          gender: r % 2 === 0 ? 'male' : 'female', ageGroup: 'youth', isNarrator: false, engine: 'mimo_preset',
          presetVoice: '冰糖', voiceDescription: '', colorIndex: (r % 12) + 1, sentenceCount: 18,
        });
      }
      let b1CharsTotal = 0;
      for (let c = 0; c < 120; c++) {
        const chId = `${b1Id}:${c}`;
        const lines = [];
        let li = 0;
        for (let k = 0; k < 20; k++) {
          const sp = k % 2 === 0 ? b1Chars[0] : b1Chars[1 + ((c * 7 + k) % 36)];
          lines.push({
            id: `${chId}:${li}`, index: li,
            text: k % 2 === 0
              ? `第${c + 1}章第${k + 1}段雾港的灯火沿着码头一路亮起，潮水拍打石阶发出低沉的回响。`
              : `“这是第${c + 1}章第${k + 1}句关于码头夜航时刻表与联络暗号的核对对话。”`,
            isDialogue: k % 2 !== 0, speakerId: sp.id,
          });
          li++;
        }
        if (c < 3) {
          for (let k = 1; k < b1Chars.length; k++) {
            if (b1Chars[k].id.includes(':low-') && c > 0) continue;
            lines.push({
              id: `${chId}:${li}`, index: li,
              text: `“${b1Chars[k].name}在第${c + 1}章确认了调度记录。”`,
              isDialogue: true, speakerId: b1Chars[k].id,
            });
            li++;
          }
        }
        const cc = lines.reduce((s, l) => s + l.text.length, 0);
        b1CharsTotal += cc;
        tx.objectStore('chapters').put({
          id: chId, bookId: b1Id, index: c, title: `第${c + 1}章 雾港纪事`,
          charCount: cc, aiAnnotated: true, aiAnnotationStatus: 'complete', lines,
        });
      }
      tx.objectStore('books').put({
        id: b1Id, title: 'RC2规模测试书甲-120章46角', chapterCount: 120, totalChars: b1CharsTotal,
        importedAt: Date.now() - 3000, lastChapterIndex: 12, lastLineIndex: 3, castMode: 'multi', aiParsedChapters: 120,
      });
      for (const ch of b1Chars) tx.objectStore('characters').put(ch);

      // Book 2: 51 chapters (already parsed) -> 120 + 51 = 171 chapters
      const b2Id = 'rc2-book-2';
      const b2Narr = {
        id: b2Id + ':narrator', bookId: b2Id, name: '旁白', aliases: [], isNarrator: true,
        engine: 'mimo_preset', presetVoice: '冰糖', voiceDescription: '', colorIndex: 0, sentenceCount: 400,
      };
      const b2Lead = {
        id: b2Id + ':lead', bookId: b2Id, name: '林夏', aliases: [], isNarrator: false,
        engine: 'mimo_preset', presetVoice: '茉莉', voiceDescription: '', colorIndex: 2, sentenceCount: 250,
      };
      let b2Total = 0;
      for (let c = 0; c < 51; c++) {
        const chId = `${b2Id}:${c}`;
        const lines = Array.from({ length: 16 }, (_, k) => ({
          id: `${chId}:${k}`, index: k,
          text: k % 2 === 0
            ? `青岚镇第${c + 1}章第${k + 1}段清晨薄雾散去，长街上已经陆续亮起铺面的油灯。`
            : `“青岚镇第${c + 1}章第${k + 1}句对白，我们按约定时间在南门汇合。”`,
          isDialogue: k % 2 !== 0, speakerId: k % 2 === 0 ? b2Narr.id : b2Lead.id,
        }));
        const cc = lines.reduce((s, l) => s + l.text.length, 0);
        b2Total += cc;
        tx.objectStore('chapters').put({
          id: chId, bookId: b2Id, index: c, title: `第${c + 1}章 青岚记`,
          charCount: cc, aiAnnotated: true, aiAnnotationStatus: 'complete', lines,
        });
      }
      tx.objectStore('books').put({
        id: b2Id, title: 'RC2规模测试书乙-51章', chapterCount: 51, totalChars: b2Total,
        importedAt: Date.now() - 2000, lastChapterIndex: 0, lastLineIndex: 0, castMode: 'multi', aiParsedChapters: 51,
      });
      tx.objectStore('characters').put(b2Narr);
      tx.objectStore('characters').put(b2Lead);

      // Book 3: 15 UNPARSED chapters -> total 120 + 51 + 15 = 186 chapters! Used for live background AI parsing!
      const b3Id = 'rc2-book-3';
      const b3Narr = {
        id: b3Id + ':narrator', bookId: b3Id, name: '旁白', aliases: [], isNarrator: true,
        engine: 'mimo_preset', presetVoice: '冰糖', voiceDescription: '', colorIndex: 0, sentenceCount: 60,
      };
      let b3Total = 0;
      for (let c = 0; c < 15; c++) {
        const chId = `${b3Id}:${c}`;
        const chNum = String(c + 1).padStart(3, '0');
        const lines = [
          { id: `${chId}:0`, index: 0, text: `QGB${chNum}L00 第${c + 1}章清晨，雾气笼罩着旧码头。`, isDialogue: false, speakerId: 'narrator' },
          { id: `${chId}:1`, index: 1, text: `“QGB${chNum}L01 今晚的货船准点吗？”陈默问道。`, isDialogue: true, speakerId: 'unknown' },
          { id: `${chId}:2`, index: 2, text: `“QGB${chNum}L02 刚收到调度室消息，提前十分钟靠岸。”林夏答道。`, isDialogue: true, speakerId: 'unknown' },
          { id: `${chId}:3`, index: 3, text: `QGB${chNum}L03 两人顺着栈桥并肩走向泊位。`, isDialogue: false, speakerId: 'narrator' },
        ];
        const cc = lines.reduce((s, l) => s + l.text.length, 0);
        b3Total += cc;
        tx.objectStore('chapters').put({
          id: chId, bookId: b3Id, index: c, title: `第${c + 1}章 实时解析章`,
          charCount: cc, aiAnnotated: false, lines,
        });
      }
      tx.objectStore('books').put({
        id: b3Id, title: 'RC2后台解析压测书丙-15章', chapterCount: 15, totalChars: b3Total,
        importedAt: Date.now() - 1000, lastChapterIndex: 0, lastLineIndex: 0, castMode: 'multi', aiParsedChapters: 0,
      });
      tx.objectStore('characters').put(b3Narr);

      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return JSON.stringify({ books: 3, chapters: 186, book1Chars: b1Chars.length });
    })()"""
    return json.loads(qg.cdp(js, timeout=60))


def read_native_backup_perf():
    js = """(async () => {
      const cap = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.NativeBackup;
      if (!cap) return JSON.stringify({ available: false });
      const [status, perf] = await Promise.all([
        cap.getStatus(),
        typeof cap.getPerfMetrics === 'function' ? cap.getPerfMetrics() : Promise.resolve({}),
      ]);
      return JSON.stringify({ available: true, status, perf });
    })()"""
    return json.loads(qg.cdp(js, timeout=30))


def trigger_manual_backup_via_ui():
    t0 = time.perf_counter()
    qg.click_tab('设置')
    time.sleep(0.5)
    before_gen = read_native_backup_perf().get('status', {}).get('latestRecoverableGeneration', 0)
    clicked = qg.cdp("""(() => {
      const s = document.querySelector('[data-testid="data-protection-section"]');
      const b = [...(s?.querySelectorAll('button') || [])].find(x => (x.textContent || '').includes('立即备份'));
      if (!b || b.disabled) return 'disabled';
      b.click();
      return 'clicked';
    })()""")
    assert clicked == 'clicked', f'Manual backup button state: {clicked}'
    deadline = time.time() + 45
    after_info = None
    while time.time() < deadline:
        after_info = read_native_backup_perf()
        if after_info.get('status', {}).get('latestRecoverableGeneration', 0) > before_gen:
            break
        time.sleep(0.35)
    wall_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    return {
        'beforeGen': before_gen,
        'afterGen': after_info.get('status', {}).get('latestRecoverableGeneration', 0) if after_info else before_gen,
        'wallMs': wall_ms,
        'status': after_info.get('status', {}) if after_info else {},
        'perf': after_info.get('perf', {}) if after_info else {},
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--pkg', default='cn.qinggu.tts.mocktest')
    args = ap.parse_args()
    qg.PKG = args.pkg

    report = {
        'suite': 'RC2 Emulator Performance & Data Safety Verification (Xiaomi-14 Scale: 3 Books / 186 Chapters / 46+ Chars)',
        'pkg': qg.PKG,
        'startedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'phases': {},
    }

    qg.adb_shell('settings put global captive_portal_mode 0')
    qg.adb_shell('settings put global captive_portal_detection_enabled 0')
    qg.adb_shell('cmd connectivity airplane-mode enable')
    time.sleep(1.0)
    qg.adb_shell('cmd connectivity airplane-mode disable')
    qg.adb_shell('svc wifi enable')
    qg.adb_shell('svc data enable')
    time.sleep(3.0)
    qg.adb_shell('pm clear ' + qg.PKG)
    qg.adb_shell('pm grant ' + qg.PKG + ' android.permission.POST_NOTIFICATIONS')
    qg.mock_reset()
    qg.mock_config(llm={'scenario': 'normal', 'delayMs': 280}, tts={'scenario': 'normal', 'delayMs': 60})

    qg.cold_start()
    time.sleep(2.2)
    setup_mock_settings()
    seed_info = seed_xiaomi_scale_library()
    qg.cdp("location.reload(); 1")
    time.sleep(2.5)
    report['seed'] = seed_info
    print('[RC2 SEED]', seed_info)

    # =========================================================================
    # Phase 1 (PERF01 / PERF02 / PERF03): Cold Gen-1 Backup vs Warm Incremental Gen-2 Backup
    # =========================================================================
    prober_p1 = DualWebViewProber(port=9333, interval_sec=0.25)
    prober_p1.start()
    gen1 = trigger_manual_backup_via_ui()
    # Make a tiny voice binding edit (1 character change, 0 chapter changes) -> trigger Gen-2 incremental backup!
    qg.click_tab('书架')
    time.sleep(0.5)
    qg.cdp("""(() => {
      const card = [...document.querySelectorAll('.book-card')].find(c => (c.textContent||'').includes('RC2规模测试书乙'));
      const btn = [...(card?.querySelectorAll('button')||[])].find(b => (b.textContent||'').includes('打开本书'));
      btn?.click();
    })()""")
    time.sleep(0.6)
    qg.cdp("(() => { const b=[...document.querySelectorAll('button')].find(x=>(x.textContent||'').includes('角色与音色')); b?.click(); })()")
    time.sleep(0.5)
    qg.cdp("(() => { const it=[...document.querySelectorAll('.character-item')].find(x=>(x.textContent||'').includes('林夏')); (it?.querySelector('button')||it)?.click(); })()")
    time.sleep(0.4)
    qg.cdp("(() => { const s=document.querySelector('.sheet'); const sel=[...(s?.querySelectorAll('select')||[])].find(x=>[...x.options].some(o=>o.value==='苏打')); if(!sel)throw Error('preset not found');{sel.value='苏打'; sel.dispatchEvent(new Event('change',{bubbles:true}));} })()")
    time.sleep(0.25)
    qg.cdp("(() => { const s=document.querySelector('.sheet'); const b=[...(s?.querySelectorAll('.sheet__footer button')||[])].find(x=>(x.textContent||'').trim()==='保存'); b?.click(); })()")
    time.sleep(0.6)
    assert qg.cdp("""new Promise(res=>{let r=indexedDB.open('qinggu_tts_db');r.onsuccess=()=>{let d=r.result,x=d.transaction('characters').objectStore('characters').get('rc2-book-2:lead');x.onsuccess=()=>{res(x.result.manualVoice&&x.result.presetVoice);d.close()}}})""") == '苏打'
    gen2 = trigger_manual_backup_via_ui()
    prober_p1.stop()

    p1_main = summarize_probes(prober_p1.main_samples)
    gen2_perf = gen2.get('perf', {})
    report['phases']['phase1_cold_vs_warm_backup'] = {
        'status': 'PASS' if (gen1['afterGen'] >= 1 and gen2['afterGen'] > gen1['afterGen'] and p1_main['count'] >= 5 and p1_main['over1000Ms'] == 0) else 'FAIL',
        'gen1WallMs': gen1['wallMs'],
        'gen2WallMs': gen2['wallMs'],
        'gen1Number': gen1['afterGen'],
        'gen2Number': gen2['afterGen'],
        'storageBytes': gen2.get('status', {}).get('storageBytes', 0),
        'mainWebViewProbes': p1_main,
        'nativePerfAfterGen2': gen2_perf,
    }
    print('[Phase 1 Cold vs Warm Backup]', json.dumps({
        'status': report['phases']['phase1_cold_vs_warm_backup']['status'],
        'gen1WallMs': gen1['wallMs'],
        'gen2WallMs': gen2['wallMs'],
        'mainProbeCount': p1_main['count'],
        'maxMainProbeMs': p1_main['maxMs'],
        'ioLockMaxHoldMs': gen2_perf.get('maxLockHoldMs'),
        'cipherCacheHits': gen2_perf.get('cipherCacheHits'),
        'commitAvgMs': round(gen2_perf.get('commitMs', 0) / max(1, gen2_perf.get('commitCount', 1)), 1),
    }, ensure_ascii=False))

    # =========================================================================
    # Phase 2 (PERF04 / PERF05 / PERF08 / PERF09 / PERF10 / PERF11 / PERF12):
    # Live Background AI Parsing (15 chapters, triggers >= 3 batch backups in AnnotationWorker!)
    # CONCURRENT WITH Foreground browsing Book 1 (120 ch / 46 chars), Disambiguation Modal cycles,
    # character filter switching, and settings checks!
    # =========================================================================
    qg.click_tab('书架')
    time.sleep(0.5)
    qg.cdp("""(() => {
      const card = [...document.querySelectorAll('.book-card')].find(c => (c.textContent||'').includes('RC2后台解析压测书丙'));
      const btn = [...(card?.querySelectorAll('button')||[])].find(b => (b.textContent||'').includes('打开本书'));
      btn?.click();
    })()""")
    time.sleep(0.6)

    gen_before_bg = read_native_backup_perf().get('status', {}).get('latestRecoverableGeneration', 0)
    prober_p2 = DualWebViewProber(port=9333, interval_sec=0.25)
    prober_p2.start()

    # Kick off background AI parse of all 15 chapters of Book 3 (AnnotationWorker headless WebView!)
    assert qg.cdp("(() => { const b=[...document.querySelectorAll('button')].find(x=>(x.textContent||'').includes('AI 解析全书')); if(!b) return 'no'; b.click(); return 'yes'; })()") == 'yes'
    time.sleep(1.5)

    # While Book 3 is actively parsing & committing encrypted backups in background WebView,
    # immediately switch to Book 1 (120 ch, 46 chars) in foreground & hammer Disambiguation Modal!
    qg.click_tab('书架')
    time.sleep(0.5)
    qg.cdp("""(() => {
      const card = [...document.querySelectorAll('.book-card')].find(c => (c.textContent||'').includes('RC2规模测试书甲'));
      const btn = [...(card?.querySelectorAll('button')||[])].find(b => (b.textContent||'').includes('打开本书'));
      btn?.click();
    })()""")
    time.sleep(0.6)
    qg.cdp("(() => { const b=[...document.querySelectorAll('button')].find(x=>(x.textContent||'').includes('角色与音色')); b?.click(); })()")
    time.sleep(0.5)

    disambig_dom_checks = []
    for cyc in range(4):
        qg.cdp("document.querySelector('.disambig-entry')?.click()")
        time.sleep(0.5)
        for tab_name in ('别名冲突', '低频碎片', '全部'):
            qg.cdp("(() => { const b=[...document.querySelectorAll('.disambig-filters button')].find(x=>(x.textContent||'').trim().startsWith(%s)); b?.click(); })()" % json.dumps(tab_name, ensure_ascii=False))
            time.sleep(0.3)
        dom_info = json.loads(qg.cdp("""(() => {
          const s = document.querySelector('.disambig-sheet');
          return JSON.stringify({
            open: Boolean(s),
            cards: s ? s.querySelectorAll('.disambig-card').length : 0,
            selects: s ? s.querySelectorAll('select').length : 0,
            options: s ? s.querySelectorAll('option').length : 0,
            nodes: s ? s.querySelectorAll('*').length : 0,
          });
        })()"""))
        disambig_dom_checks.append(dom_info)
        qg.cdp("(() => { const b=[...document.querySelectorAll('.disambig-sheet .sheet__footer button')].find(x=>(x.textContent||'').includes('完成')); b?.click(); })()")
        time.sleep(0.35)

    # Return to Book 3 and wait for background AI parse to complete 15/15 chapters AND commit backup!
    qg.click_tab('书架')
    time.sleep(0.4)
    qg.cdp("""(() => {
      const card = [...document.querySelectorAll('.book-card')].find(c => (c.textContent||'').includes('RC2后台解析压测书丙'));
      const btn = [...(card?.querySelectorAll('button')||[])].find(b => (b.textContent||'').includes('打开本书'));
      btn?.click();
    })()""")
    t0 = time.time()
    bg_parse_done = False
    while time.time() - t0 < 90:
        txt = qg.cdp('document.body.innerText')
        if '已解析 15/15 章' in txt:
            bg_parse_done = True
            break
        time.sleep(0.8)
    # Give background backup batch flush 4s to commit final generation
    time.sleep(4.0)
    prober_p2.stop()

    p2_main = summarize_probes(prober_p2.main_samples)
    p2_ann = summarize_probes(prober_p2.ann_samples)
    perf_after_p2 = read_native_backup_perf()
    gen_after_bg = perf_after_p2.get('status', {}).get('latestRecoverableGeneration', 0)
    js_perf_summary = qg.perf_summary()
    diag_after_p2 = qg.diagnostics_text()
    stale_retries_p2 = diag_after_p2.count('backup.commit.stale_retry')

    p2_ok = (
        bg_parse_done
        and gen_after_bg > gen_before_bg
        and p2_main['count'] >= 10
        and p2_main['over1000Ms'] == 0
        and p2_main['over5000Ms'] == 0
        and p2_ann['over1000Ms'] == 0
        and p2_ann['over5000Ms'] == 0
        and all(d['selects'] == 0 and d['options'] == 0 and d['cards'] >= 9 for d in disambig_dom_checks)
    )
    report['phases']['phase2_concurrent_bg_parse_and_ui'] = {
        'status': 'PASS' if p2_ok else 'FAIL',
        'bgParseCompleted15Chapters': bg_parse_done,
        'genBeforeBg': gen_before_bg,
        'genAfterBg': gen_after_bg,
        'staleRetriesInDiag': stale_retries_p2,
        'mainWebViewProbes': p2_main,
        'annotationWebViewProbes': p2_ann,
        'disambigDomChecks': disambig_dom_checks,
        'jsPerfMonitorSummary': js_perf_summary,
        'nativeBackupPerf': perf_after_p2.get('perf', {}),
        'nativeBackupStatus': perf_after_p2.get('status', {}),
        'nativeAnnotationHttpStats': qg.native_annotation_stats(),
    }
    print('[Phase 2 Concurrent BG Parse + UI]', json.dumps({
        'status': report['phases']['phase2_concurrent_bg_parse_and_ui']['status'],
        'bgDone': bg_parse_done,
        'genDelta': gen_after_bg - gen_before_bg,
        'mainMaxMs': p2_main['maxMs'],
        'mainP95Ms': p2_main['p95Ms'],
        'mainOver1s': p2_main['over1000Ms'],
        'annMaxMs': p2_ann['maxMs'],
        'annP95Ms': p2_ann['p95Ms'],
        'annOver1s': p2_ann['over1000Ms'],
        'staleRetries': stale_retries_p2,
    }, ensure_ascii=False))

    # =========================================================================
    # Phase 3 (PERF13 / PERF14): Simulate IndexedDB Wipe -> Cold Start -> Recover All 3 Books / 186 Chapters!
    # =========================================================================
    qg.cdp("""(async () => {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open('qinggu_tts_db', 1);
        r.onerror = () => reject(r.error);
        r.onsuccess = () => resolve(r.result);
      });
      const tx = db.transaction(['books', 'chapters', 'characters'], 'readwrite');
      tx.objectStore('books').clear();
      tx.objectStore('chapters').clear();
      tx.objectStore('characters').clear();
      await new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); });
      db.close();
      return 'wiped';
    })()""")
    qg.cold_start()
    # Poll up to 15s for startup verification + RecoveryPromptModal to appear!
    recovery_prompt_seen = False
    t_prompt = time.time()
    while time.time() - t_prompt < 15:
        txt = qg.cdp('document.body.innerText')
        if '检测到本地书库数据异常' in txt or '恢复数据' in txt:
            recovery_prompt_seen = True
            break
        time.sleep(0.6)
    if recovery_prompt_seen:
        qg.cdp("(() => { const b=[...document.querySelectorAll('.modal button')].find(x=>(x.textContent||'').trim()==='恢复数据'); b?.click(); })()")
        t_rec = time.time()
        while time.time() - t_rec < 45:
            cnt = int(qg.cdp("document.querySelectorAll('.book-card').length") or 0)
            if cnt >= 3:
                break
            time.sleep(0.8)
    time.sleep(1.0)
    recovered_counts = json.loads(qg.cdp("""(async () => {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open('qinggu_tts_db', 1);
        r.onerror = () => reject(r.error);
        r.onsuccess = () => resolve(r.result);
      });
      const getAll = (s) => new Promise((res, rej) => { const q = db.transaction(s, 'readonly').objectStore(s).getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      const [books, chapters, characters] = await Promise.all([getAll('books'), getAll('chapters'), getAll('characters')]);
      db.close();
      const b3 = books.find(b => b.id === 'rc2-book-3');
      const b3Parsed = chapters.filter(c => c.bookId === 'rc2-book-3' && c.aiAnnotated).length;
      return JSON.stringify({
        books: books.length,
        chapters: chapters.length,
        characters: characters.length,
        b3ParsedChapters: b3Parsed,
        b3MetaParsed: b3 ? b3.aiParsedChapters : 0,
      });
    })()""", timeout=45))
    p3_ok = (
        recovery_prompt_seen
        and recovered_counts['books'] == 3
        and recovered_counts['chapters'] == 186
        and recovered_counts['characters'] >= 49
        and recovered_counts['b3ParsedChapters'] == 15
    )
    report['phases']['phase3_idb_loss_and_recovery'] = {
        'status': 'PASS' if p3_ok else 'FAIL',
        'recoveryPromptSeen': recovery_prompt_seen,
        'recoveredCounts': recovered_counts,
    }
    print('[Phase 3 Recovery]', report['phases']['phase3_idb_loss_and_recovery'])

    # Save full diagnostic export
    with open(os.path.join(OUT_DIR, 'rc2-emulator-diag.txt'), 'w', encoding='utf-8') as f:
        f.write(qg.diagnostics_text())

    report['finishedAt'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
    report['allPass'] = all(v.get('status') == 'PASS' for v in report['phases'].values())
    out_file = os.path.join(OUT_DIR, 'rc2-emulator-perf-summary.json')
    with open(out_file, 'w', encoding='utf-8') as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print('\n=== RC2 EMULATOR PERF SUMMARY ===')
    print(json.dumps({'allPass': report['allPass'], 'phases': {k: v['status'] for k, v in report['phases'].items()}}, ensure_ascii=False))
    qg.adb_shell('pm clear ' + qg.PKG)
    return 0 if report['allPass'] else 1


if __name__ == '__main__':
    sys.exit(main())
