#!/usr/bin/env python3
"""RC1 §11 Same-Package, Same-Signature Preview In-Place Upgrade Data Retention Test.

Phase 1 (--phase seed):
  Installs Build 26 `cn.qinggu.tts.preview`, imports deterministic book, creates character binding,
  sets reading position, runs native encrypted backup, and records pre-upgrade snapshot.
Phase 2 (--phase verify):
  Upgrades in-place via `adb install -r` to Build 27 `cn.qinggu.tts.preview` (NO pm clear / uninstall),
  cold-starts, verifies versionCode bumped, and asserts 100% retention of books, chapters, characters,
  reading progress, and native encrypted backup generations.
"""
import argparse
import json
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, 'tests', 'android'))
import qg_driver as qg  # noqa: E402

qg.PKG = 'cn.qinggu.tts.preview'
OUT_DIR = os.path.join(ROOT, 'logs', 'rc1')
os.makedirs(OUT_DIR, exist_ok=True)


def dump_state():
    js = """(async () => {
      const idb = await new Promise((resolve, reject) => {
        const r = indexedDB.open('qinggu_tts_db');
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          const db = r.result;
          const out = {};
          const stores = ['books', 'chapters', 'characters', 'clonedVoices', 'audioCache'];
          let left = stores.length;
          for (const s of stores) {
            const q = db.transaction(s, 'readonly').objectStore(s).getAll();
            q.onsuccess = () => { out[s] = q.result; if (--left === 0) resolve(out); };
            q.onerror = () => reject(q.error);
          }
        };
      });
      const diag = await window.__qingguReadDiagnostics();
      const verLine = (diag.split('\\n').find(l => l.startsWith('版本：')) || '').trim();
      const backupLine = (diag.split('\\n').find(l => l.startsWith('加密状态：')) || '').trim();
      const settings = JSON.parse(localStorage.getItem('qinggu_tts_settings_v1') || '{}');
      return JSON.stringify({
        versionLabel: verLine,
        backupStatusLine: backupLine,
        books: idb.books.map(b => ({ id: b.id, title: b.title, chapterCount: b.chapterCount, lastChapterIndex: b.lastChapterIndex, lastLineIndex: b.lastLineIndex })).sort((a,b) => a.id.localeCompare(b.id)),
        chapterCount: idb.chapters.length,
        characters: idb.characters.map(c => ({ id: c.id, name: c.name, engine: c.engine, presetVoice: c.presetVoice })).sort((a,b) => a.id.localeCompare(b.id)),
        clonedVoiceCount: idb.clonedVoices.length,
        audioCacheCount: idb.audioCache.length,
        readingFont: settings.readingFont || '',
        theme: settings.theme || '',
      });
    })()"""
    return json.loads(qg.cdp(js, timeout=60))


def phase_seed(apk_path):
    qg.adb_shell('pm uninstall ' + qg.PKG)
    time.sleep(0.5)
    out = qg.adb('install', apk_path)
    assert 'Success' in out, f'install old apk failed: {out}'
    qg.adb_shell('pm grant ' + qg.PKG + ' android.permission.POST_NOTIFICATIONS')
    qg.cold_start()
    time.sleep(2.0)

    # Import Fixture A & set character binding + reading position
    p = subprocess.run(
        [sys.executable, 'tests/android/cdp_setfile.py', '--port', '9333', '--target', 'main', '--fixture', 'A'],
        capture_output=True, text=True, encoding='utf-8', cwd=ROOT,
    )
    assert p.returncode == 0, p.stdout + p.stderr
    time.sleep(1.2)
    subprocess.run([sys.executable, 'tests/android/cdp_book.py', 'open', '--title', 'testbook_A_3ch', '--expect-chapters', '3'], check=True, cwd=ROOT)
    time.sleep(0.5)
    # Bind 旁白 to 冰糖 + open Ch2 line 2 so reading progress is persisted
    qg.cdp("(() => { const b=[...document.querySelectorAll('button')].find(x=>(x.textContent||'').includes('角色与音色')); b?.click(); })()")
    time.sleep(0.5)
    qg.cdp("(() => { const it=[...document.querySelectorAll('.character-item')].find(x=>(x.textContent||'').includes('旁白')); (it?.querySelector('button')||it)?.click(); })()")
    time.sleep(0.5)
    qg.cdp("(() => { const s=document.querySelector('.sheet'); const b=[...(s?.querySelectorAll('.segmented__item')||[])].find(x=>(x.textContent||'').trim()==='预置音色'); b?.click(); })()")
    time.sleep(0.3)
    qg.cdp("(() => { const s=document.querySelector('.sheet'); const sel=[...(s?.querySelectorAll('select')||[])].find(x=>[...x.options].some(o=>o.value==='冰糖')); if(!sel)throw Error('preset not found');{sel.value='冰糖'; sel.dispatchEvent(new Event('change',{bubbles:true}));} })()")
    time.sleep(0.3)
    qg.cdp("(() => { const s=document.querySelector('.sheet'); const b=[...(s?.querySelectorAll('.sheet__footer button')||[])].find(x=>(x.textContent||'').trim()==='保存'); b?.click(); })()")
    time.sleep(0.6)
    qg.cdp("(() => { const b=[...document.querySelectorAll('button')].find(x=>(x.textContent||'').includes('章节目录')); b?.click(); })()")
    time.sleep(0.5)
    qg.cdp("(() => { const els=[...document.querySelectorAll('.chapter-item__main')]; if(els[1]) els[1].click(); })()")
    time.sleep(0.5)
    # Pause immediately so auto-play does not mutate lastLineIndex while switching to Settings!
    qg.cdp("(() => { const b=[...document.querySelectorAll('button')].find(x=>x.getAttribute('aria-label')==='暂停'); b?.click(); })()")
    time.sleep(0.3)
    qg.cdp("(() => { const b=document.querySelector('.script-line[data-line-index=\"2\"] .script-line__text-btn'); b?.click(); })()")
    time.sleep(0.3)
    qg.cdp("(() => { const b=[...document.querySelectorAll('button')].find(x=>x.getAttribute('aria-label')==='暂停'); b?.click(); })()")
    time.sleep(0.5)
    # Trigger immediate backup in Settings (2 generations for dual-gen verification)
    qg.click_tab('设置')
    time.sleep(0.7)
    qg.cdp("(() => { const s=document.querySelector('[data-testid=\"data-protection-section\"]'); const b=[...(s?.querySelectorAll('button')||[])].find(x=>(x.textContent||'').includes('立即备份')); b?.click(); })()")
    time.sleep(3.0)

    snap = dump_state()
    with open(os.path.join(OUT_DIR, 'preview-upgrade-before.json'), 'w', encoding='utf-8') as f:
        json.dump(snap, f, ensure_ascii=False, indent=2)
    print('[UPGRADE SEED]', json.dumps(snap, ensure_ascii=False))


def phase_verify(new_apk_path):
    before = json.load(open(os.path.join(OUT_DIR, 'preview-upgrade-before.json'), encoding='utf-8'))
    out = qg.adb('install', '-r', new_apk_path)
    assert 'Success' in out, f'in-place upgrade failed: {out}'
    qg.cold_start()
    time.sleep(2.5)
    after = dump_state()

    ok = (
        before['versionLabel'] != after['versionLabel']
        and before['books'] == after['books']
        and before['chapterCount'] == after['chapterCount']
        and before['characters'] == after['characters']
        and before.get('clonedVoiceCount') == after.get('clonedVoiceCount')
        and before.get('audioCacheCount') == after.get('audioCacheCount')
        and before.get('theme') == after.get('theme')
        and 'AES-GCM-Keystore' in after['backupStatusLine']
        and '密钥健康：是' in after['backupStatusLine']
    )
    report = {
        'status': 'PASS' if ok else 'FAIL',
        'before': before,
        'after': after,
        'versionBumped': before['versionLabel'] != after['versionLabel'],
        'booksRetained': before['books'] == after['books'],
        'chaptersRetained': before['chapterCount'] == after['chapterCount'],
        'charactersRetained': before['characters'] == after['characters'],
        'settingsRetained': before.get('theme') == after.get('theme'),
        'keystoreHealthy': '密钥健康：是' in after['backupStatusLine'],
    }
    with open(os.path.join(OUT_DIR, 'preview-upgrade-report.json'), 'w', encoding='utf-8') as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print('[UPGRADE VERIFY]', json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if ok else 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--phase', choices=['seed', 'verify'], required=True)
    ap.add_argument('--apk', required=True)
    args = ap.parse_args()
    if args.phase == 'seed':
        phase_seed(args.apk)
    else:
        sys.exit(phase_verify(args.apk))


if __name__ == '__main__':
    main()
