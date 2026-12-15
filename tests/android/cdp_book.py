#!/usr/bin/env python3
"""Exact-title book selection helpers for the Android WebView UI (via CDP).

Replaces the brittle "button index" approach: find the book card by its exact
`h3.book-title`, click only that card's `.book-actions button.btn--primary`,
then re-verify `h1.book-hero__title` and the chapter count on the detail page.
Any mismatch is fatal (non-zero exit) — no auto-fallback.

Subcommands:
  shelf                          list all book cards (title / chapters / parsed chip)
  open --title T --expect-chapters N
  tab --text 书架|本书|播放|设置
  state                          JSON summary of the current page
  buttons                        list visible button labels (debug)
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def _eval(port, target, expr, timeout=60):
    fd, path = tempfile.mkstemp(prefix='cdp_book_', suffix='.js', dir=os.path.join(ROOT, 'tmp'))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(expr)
        p = subprocess.run([sys.executable, os.path.join(HERE, 'cdp_eval.py'), '--port', str(port),
                            '--target', target, '--expr-file', path],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=timeout)
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    if p.returncode != 0:
        print('cdp_book: cdp_eval exit', p.returncode)
        print((p.stdout or '')[-1200:])
        print((p.stderr or '')[-500:])
        sys.exit(p.returncode)
    lines = [l for l in p.stdout.splitlines() if l.strip().startswith('{')]
    if not lines:
        print('cdp_book: no json'); sys.exit(1)
    m = json.loads(lines[-1])
    r = m.get('result', {})
    if r.get('exceptionDetails'):
        txt = ''
        exc = r['exceptionDetails']
        try:
            txt = exc.get('exception', {}).get('description', '')
        except Exception:
            pass
        print('cdp_book: JS exception:', (txt or json.dumps(exc, ensure_ascii=False))[:500])
        sys.exit(3)
    val = r.get('result', {}).get('value')
    try:
        return json.loads(val) if isinstance(val, str) else val
    except Exception:
        return val


SHELF_JS = r"""
(() => {
  const cards = [...document.querySelectorAll('article.book-card')].map(card => {
    const title = (card.querySelector('h3.book-title')?.textContent || '').trim();
    const meta = (card.querySelector('.book-meta')?.textContent || '').replace(/\s+/g, ' ').trim();
    const chip = [...card.querySelectorAll('.chip')].map(x => (x.textContent || '').trim()).find(t => t.includes('已解析')) || '';
    const btn = card.querySelector('.book-actions button.btn--primary');
    return { title, meta, parsedChip: chip, buttonText: (btn?.textContent || '').trim(), buttonDisabled: !!btn?.disabled };
  });
  return JSON.stringify({ onShelf: !!document.querySelector('.book-grid'), count: cards.length, cards });
})()
"""

STATE_JS = r"""
(() => {
  const h1 = document.querySelector('h1.book-hero__title');
  const meta = document.querySelector('.book-hero__meta');
  const text = document.body.innerText || '';
  const aiRunning = /暂停解析/.test(text);
  const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
  return JSON.stringify({
    h1: h1 ? h1.textContent.trim() : null,
    meta: meta ? meta.textContent.replace(/\s+/g, ' ').trim() : null,
    hasShelf: !!document.querySelector('.book-grid'),
    hasChapterList: !!document.querySelector('.chapter-list'),
    aiParseButtons: lines.filter(t => t.includes('解析全书') || t.includes('解析本章') || t.includes('继续解析') || t.includes('继续本轮')),
    aiStatusLines: lines.filter(t => t.includes('已解析') || t.includes('正在') || t.includes('暂停')),
    textHead: text.slice(0, 500),
  });
})()
"""


def cmd_shelf(a):
    print(json.dumps(_eval(a.port, a.target, SHELF_JS), ensure_ascii=False, indent=1))


def cmd_state(a):
    print(json.dumps(_eval(a.port, a.target, STATE_JS), ensure_ascii=False, indent=1))


def cmd_tab(a):
    js = "(() => { const els=[...document.querySelectorAll('button,a')].filter(e => (e.textContent||'').replace(/\\s+/g,'') === " + json.dumps(
        a.text) + "); if (els.length !== 1) throw new Error('nav count ' + els.length + ' for ' + " + json.dumps(
        a.text) + "); els[0].click(); return JSON.stringify({ok:true, text: " + json.dumps(a.text) + "}); })()"
    print(json.dumps(_eval(a.port, a.target, js), ensure_ascii=False))


def cmd_open(a):
    # 1) make sure we are on the shelf (page with article.book-card)
    cur = _eval(a.port, a.target, STATE_JS)
    if not cur.get('hasShelf'):
        cmd_tab(argparse.Namespace(port=a.port, target=a.target, text='书架'))
    # 2) exact title card -> click its own .book-actions button.btn--primary -> wait for detail page
    expr = r"""
(() => {
  const cards = [...document.querySelectorAll('article.book-card')];
  const matches = cards.filter(card => (card.querySelector('h3.book-title')?.textContent || '').trim() === __TITLE__);
  if (matches.length !== 1) throw new Error('目标书籍匹配数量异常 ' + matches.length);
  const button = matches[0].querySelector('.book-actions button.btn--primary');
  if (!button || button.disabled) throw new Error('打开本书按钮不可用');
  button.click();
  return new Promise(res => setTimeout(() => {
    const t = (document.querySelector('h1.book-hero__title')?.textContent || '').trim();
    const meta = (document.querySelector('.book-hero__meta')?.textContent || '').replace(/\s+/g, ' ').trim();
    const m = meta.match(/^(\d+)\s*章/);
    res(JSON.stringify({ok: true, title: t, meta, chapterCount: m ? Number(m[1]) : null,
      hasChapterList: !!document.querySelector('.chapter-list'), textHead: (document.body.innerText||'').slice(0,300)}));
  }, 600));
})()
"""
    expr = expr.replace('__TITLE__', json.dumps(a.title, ensure_ascii=False))
    out = _eval(a.port, a.target, expr)
    if out.get('title') != a.title:
        print('cdp_book.open: detail title mismatch', repr(out.get('title')), '!=', repr(a.title)); sys.exit(4)
    if a.expect_chapters is not None and out.get('chapterCount') != a.expect_chapters:
        print('cdp_book.open: chapter count mismatch', out.get('chapterCount'), '!=', a.expect_chapters); sys.exit(4)
    print(json.dumps(out, ensure_ascii=False, indent=1))


def cmd_buttons(a):
    js = "JSON.stringify([...document.querySelectorAll('button')].map(b => (b.textContent||'').replace(/\\s+/g,' ').trim()).filter(Boolean).slice(0,80))"
    print(json.dumps(_eval(a.port, a.target, js), ensure_ascii=False))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=9333)
    ap.add_argument('--target', default='main')
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('shelf').set_defaults(fn=cmd_shelf)
    sub.add_parser('state').set_defaults(fn=cmd_state)
    p = sub.add_parser('tab'); p.add_argument('--text', required=True); p.set_defaults(fn=cmd_tab)
    p = sub.add_parser('open'); p.add_argument('--title', required=True); p.add_argument('--expect-chapters', type=int); p.set_defaults(fn=cmd_open)
    sub.add_parser('buttons').set_defaults(fn=cmd_buttons)
    a = ap.parse_args()
    a.fn(a)


if __name__ == '__main__':
    main()
