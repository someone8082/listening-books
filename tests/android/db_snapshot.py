#!/usr/bin/env python3
"""G03 structured IndexedDB snapshot for Batch 3.3/4 (via cdp_eval.py).

Usage: python tests/android/db_snapshot.py --port 9333 [--target main] [--out file]
"""
import argparse
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=9333)
    ap.add_argument('--target', default='main')
    ap.add_argument('--out', default='')
    a = ap.parse_args()
    rawfile = os.path.join(HERE, 'db_snapshot_raw.js')
    p = subprocess.run([sys.executable, os.path.join(HERE, 'cdp_eval.py'), '--port', str(a.port),
                        '--target', a.target, '--expr-file', rawfile],
                       capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60)
    line = (p.stdout or '').strip().splitlines()[-1] if p.stdout.strip() else ''
    if not line:
        print('db_snapshot: cdp_eval failed', p.stderr[:500]); sys.exit(1)
    msg = json.loads(line)
    val = msg.get('result', {}).get('result', {}).get('value', '{}')
    data = json.loads(val)
    books = data.get('books', []); chapters = data.get('chapters', []); chars = data.get('characters', [])
    out = []
    for b in books:
        bch = [c for c in chapters if c.get('bookId') == b.get('id')]
        bchar = [c for c in chars if c.get('bookId') == b.get('id')]
        narrator = next((c.get('id') for c in bchar if c.get('isNarrator')), '%s:narrator' % b.get('id'))
        narration = dialogue = wrongN = wrongD = unknown = 0
        for c in bch:
            for ln in c.get('lines', []):
                sid = ln.get('speakerId') or ''
                if ln.get('isDialogue'):
                    dialogue += 1
                    if sid == narrator: wrongD += 1
                else:
                    narration += 1
                    if sid != narrator: wrongN += 1
                if not sid: unknown += 1
        out.append({
            'bookId': b.get('id'), 'title': b.get('title'), 'chapterCount': b.get('chapterCount'),
            'aiParsedChapters': b.get('aiParsedChapters'),
            'chapters': [{'index': c.get('index'), 'aiAnnotated': c.get('aiAnnotated'),
                          'aiAnnotationStatus': c.get('aiAnnotationStatus')} for c in bch],
            'namedCharacters': len([c for c in bchar if not c.get('isNarrator')]),
            'characterNames': [c.get('name') for c in bchar],
            'narrationLines': narration, 'dialogueLines': dialogue,
            'wrongNarration': wrongN, 'wrongDialogue': wrongD, 'unknownSpeakerLines': unknown,
        })
    text = json.dumps(out, ensure_ascii=False, indent=1)
    print(text)
    if a.out:
        with open(a.out, 'w', encoding='utf-8') as f: f.write(text)


if __name__ == '__main__':
    main()
