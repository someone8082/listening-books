# Deterministic test books for the Android emulator acceptance (A=3, B=20, C=200+ chapters).
# Writes into tmp/testdata/ (gitignored). Run: python tests/android/gen-testdata.py
import os, random

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), 'tmp', 'testdata')
os.makedirs(ROOT, exist_ok=True)

NAMES = ['林夏', '陈默', '苏晚', '周航', '许宁']
NOUNS = ['旧书店', '灯塔', '雨巷', '车站', '老钟楼', '码头', '图书馆', '天桥']
VERBS = ['看向窗外', '翻开书页', '轻声说道', '停下脚步', '抬起头', '写下笔记', '握紧手里的信', '望向远方']


def chapter_text(idx, title):
    rnd = random.Random(1000 + idx)
    lines = [f'第{idx}章 {title}', '']
    for k in range(18):
        who = NAMES[rnd.randrange(len(NAMES))]
        place = NOUNS[rnd.randrange(len(NOUNS))]
        v = VERBS[rnd.randrange(len(VERBS))]
        lines.append(f'{who}走进{place}，{v}。')
        lines.append(f'“这是第{idx}章第{k + 1}句对白，你记得{place}吗？”{who}说。')
    return '\n'.join(lines)


def book(prefix, n):
    parts = []
    for i in range(1, n + 1):
        parts.append(chapter_text(i, f'{prefix}书第{i}章'))
    return '\n\n'.join(parts)

for name, n in [('A', 3), ('B', 20), ('C', 200)]:
    path = os.path.join(ROOT, f'testbook_{name}_{n}ch.txt')
    with open(path, 'w', encoding='utf-8') as f:
        f.write(book(name, n))
    print(path, os.path.getsize(path), 'bytes', n, 'chapters')
