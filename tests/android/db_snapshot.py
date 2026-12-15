#!/usr/bin/env python3
"""G03 structured IndexedDB snapshot for Batch 3.3/4 (via cdp_eval.py).

Compares every DB line against tmp/testdata/expected-annotations.json by QG marker.
"""
import argparse
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
MARK = re.compile(r'QG([ABC])(\d{3})L(\d{2})')


def load_expected(path):
    if not os.path.exists(path):
        return None
    raw = json.load(open(path, encoding='utf-8'))
    m = {}
    for letter, arr in raw.items():
        for it in arr:
            mm = MARK.search(it.get('text', ''))
            if mm:
                m[mm.group(0)] = {'speaker': it.get('speaker', ''), 'dialogue': bool(it.get('dialogue'))}
    return m


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=9333)
    ap.add_argument('--target', default='main')
    ap.add_argument('--expected', default=os.path.join(ROOT, 'tmp', 'testdata', 'expected-annotations.json'))
    ap.add_argument('--out', default='')
    a = ap.parse_args()

    rawfile = os.path.join(HERE, 'db_snapshot_raw.js')
    p = subprocess.run([sys.executable, os.path.join(HERE, 'cdp_eval.py'), '--port', str(a.port),
                        '--target', a.target, '--expr-file', rawfile],
                       capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60)
    if p.returncode != 0:
        print('db_snapshot: cdp_eval exit', p.returncode, p.stdout[-300:], p.stderr[-300:])
        sys.exit(1)
    line = next((l for l in reversed(p.stdout.splitlines()) if l.strip()), '')
    if not line or not line.lstrip().startswith('{'):
        print('db_snapshot: no cdp json'); sys.exit(1)
    msg = json.loads(line)
    res = msg.get('result', {}).get('result', {})
    if 'value' not in res or res.get('type') != 'string':
        print('db_snapshot: missing value (undefined/exception) -> refuse empty')
        sys.exit(1)
    data = json.loads(res['value'] or '{}')
    if not isinstance(data, dict) or 'books' not in data:
        print('db_snapshot: unexpected payload'); sys.exit(1)

    exp = load_expected(a.expected)
    books = data.get('books', []); chapters = data.get('chapters', []); chars = data.get('characters', [])
    out = []
    for b in books:
        bid = b.get('id')
        bch = [c for c in chapters if c.get('bookId') == bid]
        bchar = [c for c in chars if c.get('bookId') == bid]
        name_by_id = {c.get('id'): c.get('name') for c in bchar}
        narr_ids = {c.get('id') for c in bchar if c.get('isNarrator')}
        narration = dialogue = wrongN = wrongD = unknown = dangling = cross = 0
        seen_markers = {}
        for c in bch:
            for ln in c.get('lines', []):
                sid = ln.get('speakerId') or ''
                is_d = bool(ln.get('isDialogue'))
                if is_d: dialogue += 1
                else: narration += 1
                if not sid or sid.endswith(':unknown') or sid == 'unknown': unknown += 1
                actual = '旁白' if (sid in narr_ids or sid.endswith(':narrator')) else name_by_id.get(sid, '')
                mm = MARK.search(ln.get('text') or '')
                if mm: seen_markers[mm.group(0)] = seen_markers.get(mm.group(0), 0) + 1
                if exp is not None and mm:
                    e = exp.get(mm.group(0))
                    if e is not None:
                        if e['dialogue']:
                            if actual != e['speaker']: wrongD += 1
                        else:
                            if actual != '旁白': wrongN += 1
                if sid and not (sid in narr_ids or sid.endswith(':narrator')):
                    if sid not in name_by_id: dangling += 1
                    for o in books:
                        if o.get('id') != bid and sid.startswith(str(o.get('id'))):
                            cross += 1
        exp_letter = {k for k in (exp or {}) if k.startswith('QGA')}
        missing = 0; duplicate = 0
        if exp is not None:
            letter = None
            for k in exp:
                if any(mm.group(0) == k and (bid or '') for mm in [MARK.search(k)]):
                    pass
            # per-book expected markers = those whose text exists in this book's DB? use marker letter heuristic:
            for c in bch[:1]:
                for ln in c.get('lines', [])[:1]:
                    mm = MARK.search(ln.get('text') or '')
                    if mm: letter = mm.group(1); break
            if letter:
                from_letter = {k: v for k, v in exp.items() if k.startswith('QG' + letter)}
                missing = len(set(from_letter) - set(seen_markers))
                duplicate = sum(1 for v in seen_markers.values() if v > 1)
        pr = b.get('pendingReparse') if isinstance(b.get('pendingReparse'), dict) else None
        out.append({
            'bookId': bid, 'title': b.get('title'), 'chapterCount': b.get('chapterCount'),
            'aiParsedChapters': b.get('aiParsedChapters'),
            'completeChapters': sum(1 for c in bch if c.get('aiAnnotationStatus') == 'complete'),
            'partialChapters': sum(1 for c in bch if c.get('aiAnnotationStatus') not in (None, 'complete', '', 'pending')),
            'unparsedChapters': sum(1 for c in bch if not c.get('aiAnnotated')),
            'pendingReparse': pr,
            'namedCharacters': len([c for c in bchar if not c.get('isNarrator')]),
            'characterNames': [c.get('name') for c in bchar],
            'narrationLines': narration, 'dialogueLines': dialogue,
            'wrongNarration': wrongN, 'wrongDialogue': wrongD, 'unknownSpeakerLines': unknown,
            'danglingSpeakerLines': dangling, 'crossBookSpeakerLines': cross,
            'missingMarkers': missing, 'duplicateMarkers': duplicate,
        })
    text = json.dumps(out, ensure_ascii=False, indent=1)
    print(text)
    if a.out:
        os.makedirs(os.path.dirname(a.out), exist_ok=True)
        open(a.out, 'w', encoding='utf-8').write(text)


if __name__ == '__main__':
    main()
