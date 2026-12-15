#!/usr/bin/env python3
"""Deterministic test books for Android emulator acceptance (A=3, B=20, C=200 chapters).

IMPORTANT: never put bracketed [name]-style markers at line start - the app's structured
script parser (BRACKET_SPEAKER in scriptParser.ts) would treat them as character names.
Markers are ordinary natural-language tokens like QGA001L01 inside the prose.
Run: python tests/android/gen-testdata.py
"""
import os
import random

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), 'tmp', 'testdata')
os.makedirs(ROOT, exist_ok=True)

BOOKS = {
    'A': dict(place='青岚镇', names=['林夏', '陈默'], seed=1103, chapters=3,
              spots=['石桥', '稻田', '旧祠堂', '溪边'], acts=['割稻', '挑水', '磨豆腐', '赶集'],
              era='清晨'),
    'B': dict(place='星海城', names=['顾川', '沈月'], seed=2207, chapters=20,
              spots=['空港', '霓虹街', '轨道站', '天台'], acts=['看列车', '修天线', '值夜班', '送快递'],
              era='午后'),
    'C': dict(place='暮雪国', names=['陆沉', '白芷'], seed=3301, chapters=200,
              spots=['冰原', '雪岭', '王城', '驿站'], acts=['守夜', '煮茶', '练剑', '送信'],
              era='黄昏'),
}


def make_book(letter):
    b = BOOKS[letter]
    rnd = random.Random(b['seed'])
    out = []
    for ci in range(1, b['chapters'] + 1):
        out.append(f'第{ci}章 {b["place"]}纪事{ci}')
        out.append('')
        for li in range(1, 13):
            marker = f'QG{letter}{ci:03d}L{li:02d}'
            name = rnd.choice(b['names'])
            spot = rnd.choice(b['spots'])
            act = rnd.choice(b['acts'])
            if li % 2 == 1:
                out.append(f'{b["era"]}时分，{name}在{b["place"]}的{spot}{act}，心里记下了编号{marker}。')
            else:
                out.append(f'“{name}小声说，{b["place"]}的{spot}今天真安静，记录编号{marker}。”')
        out.append('')
    return '\n'.join(out)


if __name__ == '__main__':
    for name, n in [('A', 3), ('B', 20), ('C', 200)]:
        text = make_book(name)
        path = os.path.join(ROOT, f'testbook_{name}_{n}ch.txt')
        with open(path, 'w', encoding='utf-8') as f:
            f.write(text)
        print(path, os.path.getsize(path), 'bytes', n, 'chapters')
