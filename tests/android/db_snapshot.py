#!/usr/bin/env python3
"""G03 structured IndexedDB snapshot for Batch 4 (via cdp_eval.py).

v2 — fixes after the A03 invalid-attempt review:
  * narrator ids are recognised in all three legal forms: 'narrator', the
    book's narrator character id (isNarrator), and '<bookId>:narrator'.
  * 'unknown' / '<bookId>:unknown' / empty speakerId is "waiting for AI parse",
    NOT a dangling speaker. Only an id that is neither narrator, unknown, nor
    a character of this book counts as dangling / cross-book.
  * phase-aware acceptance: --phase before|running|after.
  * strict expected-answer checking: --fixture A|B|C + --book-id + --strict.
    expectedLoaded / expectedLines / matchedLines / unmatchedLines /
    comparisonPerformed are explicit; a missing expected-answer file or a
    fixture that matches no marker is UNVERIFIABLE with a non-zero exit code.
  * the fixture letter is inferred from ALL QG markers in the book (never the
    first line of the first chapter only).
  * complete / partial / unparsed chapters are mutually exclusive.

Usage:
  python tests/android/db_snapshot.py --phase after  --fixture A --book-id <id> --strict --out x.json
  python tests/android/db_snapshot.py --phase before --fixture A --book-id <id> --strict --out x.json
  python tests/android/db_snapshot.py                # all books, report only (legacy-ish)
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

DEFAULT_EXPECTED = os.path.join(ROOT, 'tmp', 'testdata', 'expected-annotations.json')
DEFAULT_MANIFEST = os.path.join(ROOT, 'tmp', 'testdata', 'fixture-manifest.json')


def load_expected(path):
    """expected marker -> {speaker, dialogue}; None when the file is missing."""
    if not path or not os.path.exists(path):
        return None
    raw = json.load(open(path, encoding='utf-8'))
    out = {}
    for _letter, arr in raw.items():
        for it in arr:
            mm = MARK.search(it.get('text', ''))
            if mm:
                out[mm.group(0)] = {'speaker': it.get('speaker', ''), 'dialogue': bool(it.get('dialogue'))}
    return out


def load_manifest(path):
    if not path or not os.path.exists(path):
        return {}
    try:
        raw = json.load(open(path, encoding='utf-8'))
        return {b.get('letter'): b for b in raw.get('books', [])}
    except Exception:
        return {}


def collect_db(port, target):
    rawfile = os.path.join(HERE, 'db_snapshot_raw.js')
    p = subprocess.run([sys.executable, os.path.join(HERE, 'cdp_eval.py'), '--port', str(port),
                        '--target', target, '--expr-file', rawfile],
                       capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60)
    if p.returncode != 0:
        raise SystemExit('db_snapshot: cdp_eval exit %s %s %s' % (p.returncode, p.stdout[-300:], p.stderr[-300:]))
    line = next((l for l in reversed(p.stdout.splitlines()) if l.strip()), '')
    if not line or not line.lstrip().startswith('{'):
        raise SystemExit('db_snapshot: no cdp json')
    msg = json.loads(line)
    res = msg.get('result', {}).get('result', {})
    if 'value' not in res or res.get('type') != 'string':
        raise SystemExit('db_snapshot: missing value (undefined/exception) -> refuse empty')
    data = json.loads(res['value'] or '{}')
    if not isinstance(data, dict) or 'books' not in data:
        raise SystemExit('db_snapshot: unexpected payload')
    return data


def infer_letter(markers):
    """Fixture letter is inferred from ALL QG markers in a book (never first line only)."""
    counts = {}
    for m in markers:
        s = m if isinstance(m, str) else m.group(0)
        mm = MARK.search(s)
        if mm:
            counts[mm.group(1)] = counts.get(mm.group(1), 0) + 1
    letters = sorted(counts, key=lambda k: counts[k], reverse=True)
    if len(letters) == 1:
        return letters[0], counts[letters[0]]
    if len(letters) == 0:
        return None, 0
    # mixed markers inside one book -> do not pick a winner; caller will flag it
    return 'MIXED', sum(counts.values())


def snapshot_book(b, all_books, chapters, chars, exp, manifest):
    bid = b.get('id')
    bch = sorted([c for c in chapters if c.get('bookId') == bid], key=lambda c: c.get('index', 0))
    bchar = [c for c in chars if c.get('bookId') == bid]
    name_by_id = {c.get('id'): c.get('name') for c in bchar}
    narr_ids = {c.get('id') for c in bchar if c.get('isNarrator')}
    other_char_ids = {c.get('id') for c in chars if c.get('bookId') != bid}

    narration = dialogue = unknown = dangling = cross = 0
    wrong_n = wrong_d = 0
    seen_markers = {}
    all_markers = []
    judged_lines = judged_matched = 0
    judged_wrong = 0
    matched_lines = 0

    for c in bch:
        complete = bool(c.get('aiAnnotated')) and c.get('aiAnnotationStatus') != 'partial'
        for ln in c.get('lines', []):
            sid = ln.get('speakerId') or ''
            is_d = bool(ln.get('isDialogue'))
            if is_d:
                dialogue += 1
            else:
                narration += 1
            if sid == 'narrator' or sid == f'{bid}:narrator' or sid in narr_ids:
                actual = '旁白'
            elif (not sid) or sid == 'unknown' or sid == f'{bid}:unknown':
                actual = None
                unknown += 1
            elif sid in name_by_id:
                actual = name_by_id[sid]
            elif sid in other_char_ids:
                actual = None
                cross += 1
            else:
                actual = None
                dangling += 1

            mm = MARK.search(ln.get('text') or '')
            if mm:
                all_markers.append(mm.group(0))
                seen_markers[mm.group(0)] = seen_markers.get(mm.group(0), 0) + 1
                e = (exp or {}).get(mm.group(0))
                if e is not None:
                    ok = (actual == '旁白') if not e['dialogue'] else (actual == e['speaker'])
                    if ok:
                        matched_lines += 1
                    if complete:
                        judged_lines += 1
                        if ok:
                            judged_matched += 1
                        else:
                            judged_wrong += 1
                            if e['dialogue']:
                                wrong_d += 1
                            else:
                                wrong_n += 1

    letter, letter_n = infer_letter(all_markers)

    exp_for_letter = None
    if exp is not None and letter in ('A', 'B', 'C'):
        exp_for_letter = {k: v for k, v in exp.items() if k.startswith('QG' + letter)}
    expected_loaded = exp_for_letter is not None and len(exp_for_letter) > 0
    expected_lines = len(exp_for_letter) if exp_for_letter is not None else 0
    unmatched_lines = max(0, expected_lines - matched_lines)

    missing = len(set(exp_for_letter or {}) - set(seen_markers)) if exp_for_letter is not None else 0
    duplicate = sum(1 for v in seen_markers.values() if v > 1) if exp_for_letter is not None else 0
    extra = len(set(seen_markers) - set(exp_for_letter or {})) if exp_for_letter is not None else 0

    complete_n = sum(1 for c in bch if bool(c.get('aiAnnotated')) and c.get('aiAnnotationStatus') != 'partial')
    partial_n = sum(1 for c in bch if c.get('aiAnnotationStatus') == 'partial')
    unparsed_n = len(bch) - complete_n - partial_n
    pr = b.get('pendingReparse') if isinstance(b.get('pendingReparse'), dict) else None

    named = [c for c in bchar if not c.get('isNarrator')]
    man = manifest.get(letter) if isinstance(letter, str) else None
    exp_names = [c.get('name') for c in (man or {}).get('characters', [])]
    char_names = sorted(str(c.get('name')) for c in named)
    exp_names_sorted = sorted(exp_names) if exp_names else None
    char_gender_bad = 0
    if man:
        byname = {c.get('name'): c for c in named}
        for ec in man.get('characters', []):
            gc = byname.get(ec.get('name'))
            if not gc or (ec.get('gender') and gc.get('gender') != ec.get('gender')) or (
                    ec.get('ageGroup') and gc.get('ageGroup') != ec.get('ageGroup')):
                char_gender_bad += 1

    comparison_performed = bool(expected_loaded and len(set(seen_markers) & set(exp_for_letter or {})) > 0)

    return {
        'bookId': bid,
        'title': b.get('title'),
        'fixtureInferred': letter,
        'chapterCount': b.get('chapterCount'),
        'dbChapterCount': len(bch),
        'aiParsedChapters': b.get('aiParsedChapters'),
        'completeChapters': complete_n,
        'partialChapters': partial_n,
        'unparsedChapters': unparsed_n,
        'pendingReparse': pr,
        'roundCompletedChapters': (pr or {}).get('completedChapters'),
        'roundTotalChapters': (pr or {}).get('totalChapters'),
        'roundRemainingChapters': len((pr or {}).get('remainingChapterIds', [])) if pr else None,
        'pendingRemainingUnique': (len(set((pr or {}).get('remainingChapterIds', []))) == len((pr or {}).get('remainingChapterIds', []))) if pr else None,
        'pendingRemainingAllExist': all(x in {c.get('id') for c in bch} for x in (pr or {}).get('remainingChapterIds', [])) if pr else None,
        'pendingRemainingComplement': (len((pr or {}).get('remainingChapterIds', [])) + int((pr or {}).get('completedChapters') or 0) == len(bch)) if pr else None,
        'namedCharacters': len(named),
        'characterNames': [c.get('name') for c in bchar],
        'expectedCharacterNames': exp_names_sorted,
        'characterGenderMismatches': char_gender_bad,
        'narrationLines': narration,
        'dialogueLines': dialogue,
        'wrongNarration': wrong_n,
        'wrongDialogue': wrong_d,
        'unknownSpeakerLines': unknown,
        'danglingSpeakerLines': dangling,
        'crossBookSpeakerLines': cross,
        'missingMarkers': missing,
        'duplicateMarkers': duplicate,
        'extraMarkers': extra,
        'expectedLoaded': expected_loaded,
        'expectedLines': expected_lines,
        'matchedLines': matched_lines,
        'unmatchedLines': unmatched_lines,
        'comparisonPerformed': comparison_performed,
        'judgedLines': judged_lines,
        'judgedMatchedLines': judged_matched,
        'judgedWrongLines': judged_wrong,
        'aiParsedChaptersConsistent': b.get('aiParsedChapters') == complete_n,
    }


def build_checks(s, kind, phase, fixture, manifest):
    """kind: 'target' or 'other'."""
    c = []
    if kind == 'other':
        return c

    man = manifest.get(fixture or '') or {}
    exp_ch = man.get('chapters')
    exp_line = man.get('lines')
    exp_narr = man.get('narration')
    exp_dial = man.get('dialogue')

    def add(name, ok, detail=''):
        c.append({'name': name, 'ok': bool(ok), 'detail': str(detail)})

    add('expected_loaded', s['expectedLoaded'])
    add('comparison_performed', s['comparisonPerformed'])
    if exp_ch is not None:
        add('chapter_count_matches_fixture', s['chapterCount'] == exp_ch and s['dbChapterCount'] == exp_ch,
            '%s/%s' % (s['chapterCount'], s['dbChapterCount']))
    if exp_line is not None:
        add('line_total_matches_fixture', s['narrationLines'] + s['dialogueLines'] == exp_line,
            s['narrationLines'] + s['dialogueLines'])
    if exp_narr is not None:
        add('narration_count_matches_fixture', s['narrationLines'] == exp_narr, s['narrationLines'])
    if exp_dial is not None:
        add('dialogue_count_matches_fixture', s['dialogueLines'] == exp_dial, s['dialogueLines'])

    add('no_dangling_speaker', s['danglingSpeakerLines'] == 0, s['danglingSpeakerLines'])
    add('no_cross_book_speaker', s['crossBookSpeakerLines'] == 0, s['crossBookSpeakerLines'])
    add('no_wrong_narration', s['wrongNarration'] == 0, s['wrongNarration'])
    add('no_wrong_dialogue', s['wrongDialogue'] == 0, s['wrongDialogue'])
    add('no_missing_markers', s['missingMarkers'] == 0, s['missingMarkers'])
    add('no_duplicate_markers', s['duplicateMarkers'] == 0, s['duplicateMarkers'])
    add('ai_parsed_chapters_consistent', s['aiParsedChaptersConsistent'], s['aiParsedChapters'])

    pr = s.get('pendingReparse')
    if phase in ('running', 'paused', 'resumed'):
        add('pending_reparse_present', isinstance(pr, dict), json.dumps(pr, ensure_ascii=False)[:200])
        if isinstance(pr, dict):
            rem = pr.get('remainingChapterIds') or []
            done = int(pr.get('completedChapters') or 0)
            total = int(pr.get('totalChapters') or -1)
            add('pending_reparse_consistent', len(rem) + done == total and total == s['chapterCount'],
                '%s+%s/%s (chapterCount=%s)' % (done, len(rem), total, s['chapterCount']))
            add('pending_remaining_unique', s.get('pendingRemainingUnique') is True)
            add('pending_remaining_all_exist', s.get('pendingRemainingAllExist') is True)
            add('pending_remaining_complement', s.get('pendingRemainingComplement') is True)
            add('round_completed_matches_pending', s.get('roundCompletedChapters') == done, s.get('roundCompletedChapters'))
    else:
        add('no_pending_reparse', pr is None, json.dumps(pr, ensure_ascii=False)[:200])

    if phase == 'before':
        add('not_parsed_yet', s['completeChapters'] == 0 and s['partialChapters'] == 0 and s['aiParsedChapters'] == 0,
            '%s/%s/%s' % (s['completeChapters'], s['partialChapters'], s['aiParsedChapters']))
        add('no_named_characters_yet', s['namedCharacters'] == 0, s['namedCharacters'])
        add('unknown_lines_equal_dialogue', s['unknownSpeakerLines'] == s['dialogueLines'],
            '%s/%s' % (s['unknownSpeakerLines'], s['dialogueLines']))
    elif phase in ('running', 'paused', 'resumed'):
        add('judged_lines_all_correct', s['judgedWrongLines'] == 0 and s['judgedLines'] >= 0, s['judgedWrongLines'])
    elif phase == 'after':
        add('all_chapters_complete',
            s['completeChapters'] == s['chapterCount'] and s['partialChapters'] == 0 and s['unparsedChapters'] == 0,
            '%s/%s/%s' % (s['completeChapters'], s['partialChapters'], s['unparsedChapters']))
        add('ai_parsed_equals_chapter_count', s['aiParsedChapters'] == s['chapterCount'], s['aiParsedChapters'])
        add('no_unknown_speaker_left', s['unknownSpeakerLines'] == 0, s['unknownSpeakerLines'])
        add('matched_lines_full', s['matchedLines'] == s['expectedLines'] and s['unmatchedLines'] == 0,
            '%s/%s' % (s['matchedLines'], s['expectedLines']))
        if exp_ch is not None:
            add('named_character_count', s['namedCharacters'] == len(man.get('characters', [])), s['namedCharacters'])
            add('character_names_match', s['characterNames'] and sorted([n for n in s['characterNames'] if n != '旁白']) == sorted(
                [x['name'] for x in man.get('characters', [])]), s['characterNames'])
            add('character_gender_match', s['characterGenderMismatches'] == 0, s['characterGenderMismatches'])
    return c


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=9333)
    ap.add_argument('--target', default='main')
    ap.add_argument('--expected', default=DEFAULT_EXPECTED)
    ap.add_argument('--manifest', default=DEFAULT_MANIFEST)
    ap.add_argument('--phase', choices=['before', 'running', 'paused', 'resumed', 'after'], default='after')
    ap.add_argument('--fixture', choices=['A', 'B', 'C'], default=None)
    ap.add_argument('--book-id', default=None)
    ap.add_argument('--strict', action='store_true')
    ap.add_argument('--out', default='')
    a = ap.parse_args()

    data = collect_db(a.port, a.target)
    exp = load_expected(a.expected)
    manifest = load_manifest(a.manifest)

    books = data.get('books', [])
    chapters = data.get('chapters', [])
    chars = data.get('characters', [])

    blocks = [snapshot_book(b, books, chapters, chars, exp, manifest) for b in books]

    target_block = None
    if a.fixture or a.book_id:
        cand = blocks
        if a.book_id:
            cand = [x for x in cand if x['bookId'] == a.book_id]
        if a.fixture:
            cand = [x for x in cand if x['fixtureInferred'] == a.fixture]
        if len(cand) != 1:
            print('db_snapshot: target book not found/ambiguous (%d)' % len(cand))
            sys.exit(4)
        target_block = cand[0]

    out = {
        'phase': a.phase,
        'fixture': a.fixture,
        'bookId': target_block['bookId'] if target_block else None,
        'expectedLoaded': bool(target_block and target_block['expectedLoaded']),
        'expectedLines': target_block['expectedLines'] if target_block else None,
        'matchedLines': target_block['matchedLines'] if target_block else None,
        'unmatchedLines': target_block['unmatchedLines'] if target_block else None,
        'comparisonPerformed': bool(target_block and target_block['comparisonPerformed']),
        'books': blocks,
    }
    checks = build_checks(target_block, 'target', a.phase, a.fixture, manifest) if target_block else []
    for blk in blocks:
        blk['verdict'] = None
    if target_block is not None:
        verdict = 'PASS' if checks and all(c['ok'] for c in checks) else 'FAIL'
        if not target_block['expectedLoaded'] or not target_block['comparisonPerformed']:
            verdict = 'UNVERIFIABLE'
        target_block['verdict'] = verdict
        out['verdict'] = verdict
        out['checks'] = checks
    out['allBooks'] = [{
        'bookId': x['bookId'], 'title': x['title'], 'fixtureInferred': x['fixtureInferred'],
        'chapterCount': x['chapterCount'], 'aiParsedChapters': x['aiParsedChapters'],
        'completeChapters': x['completeChapters'], 'partialChapters': x['partialChapters'],
        'unparsedChapters': x['unparsedChapters'], 'pendingReparse': x['pendingReparse'],
        'namedCharacters': x['namedCharacters'], 'characterNames': x['characterNames'],
        'narrationLines': x['narrationLines'], 'dialogueLines': x['dialogueLines'],
        'wrongNarration': x['wrongNarration'], 'wrongDialogue': x['wrongDialogue'],
        'unknownSpeakerLines': x['unknownSpeakerLines'], 'danglingSpeakerLines': x['danglingSpeakerLines'],
        'crossBookSpeakerLines': x['crossBookSpeakerLines'], 'missingMarkers': x['missingMarkers'],
        'duplicateMarkers': x['duplicateMarkers'],
    } for x in blocks]

    text = json.dumps(out, ensure_ascii=False, indent=1)
    print(text)
    if a.out:
        os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
        with open(a.out, 'w', encoding='utf-8') as f:
            f.write(text)

    if a.strict and target_block is not None:
        if out.get('verdict') != 'PASS':
            sys.exit(1)
    if not a.strict and target_block is not None and out.get('verdict') == 'UNVERIFIABLE':
        sys.exit(1)


if __name__ == '__main__':
    main()
