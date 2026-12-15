#!/usr/bin/env python3
"""Deterministic test books for Android emulator acceptance (A=3, B=20, C=200 chapters).

Each book uses its OWN seed / characters / place / vocabulary and every line carries a unique
marker like [A-001-01] so the mock LLM service can tell book / chapter / line from the request text.
Run: python tests/android/gen-testdata.py
"""
import os
import random
import re

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), 'tmp', 'testdata')
os.makedirs(ROOT, exist_ok=True)

BOOKS = {
    'A': dict(place='青岚镇', names=['林夏', '陈默'], seed=1103, chapters=3,
              spots=['石桥', '稻田', '旧祠堂', '溪边'], acts=['割稻', '挑水', '磨豆腐', '赶集']),
    'B': dict(place='星海城', names=['顾川', '沈月'], seed=2207, chapters=20,
              spots=['空港', '霓虹街', '轨道站', '天台'], acts=['看列车', '修天线', '值夜班', '送快递']),
    'C': dict(place='暮雪国', names=['陆沉', '白芷'], seed=3301, chapters=200,
              spots=['冰原', '雪岭', '王城', '驿站'], acts=['守夜', '煮茶', '练剑', '送信']),
}


def make_book(letter):
    b = BOOKS[letter]
    rnd = random.Random(b['seed'])
    lines = []
    for ci in range(1, b['chapters'] + 1):
        lines.append(f"第{ci}章 {b['place']}纪事{ci}")
        for li in range(1, 21):
            name = rnd.choice(b['names'])
            spot = rnd.choice(b['spots'])
            act = rnd.choice(b['acts'])
            lines.append(f"[{letter}-{ci:03d}-{li:02d}] {name}在{b['place']}的{spot}{act}。这是{letter}书{ci}章第{li}句。")
        lines.append('')
    return '\n'.join(lines)


def body_lines(text):
    """Normalized body lines (strip markers) for the overlap check."""
    out = []
    for ln in text.splitlines():
        ln = ln.strip()
        if not ln or ln.startswith('第') and '章 ' in ln and '[' not in ln:
            continue
        out.append(re.sub(r'^\[[A-Z]-\d{3}-\d{2}\]\s*', '', ln))
    return out


texts = {}
for name, n in [('A', 3), ('B', 20), ('C', 200)]:
    text = make_book(name)
    texts[name] = text
    path = os.path.join(ROOT, f'testbook_{name}_{n}ch.txt')
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)
    print(path, os.path.getsize(path), 'bytes', n, 'chapters')

for a, b in [('A', 'B'), ('A', 'C'), ('B', 'C')]:
    sa, sb = set(body_lines(texts[a])), set(body_lines(texts[b]))
    inter = len(sa & sb)
    print(f'overlap {a}-{b}: {inter}/{min(len(sa), len(sb))} ({inter / max(1, min(len(sa), len(sb))) * 100:.1f}%)')
