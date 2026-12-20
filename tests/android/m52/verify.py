"""Collect and validate one completed lab run; never infer device eligibility."""
import argparse
from array import array
from datetime import datetime
import hashlib
import io
import json
import math
import subprocess
import sys
import wave
from models import HERE, LOCK, PACKAGE

sys.path.insert(0, str(HERE.parent))
from m51_baseline import corpus


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def read_wav(raw, row):
    with wave.open(io.BytesIO(raw)) as audio:
        check(audio.getsampwidth() == 2 and audio.getnchannels() == 1, 'expected mono PCM16')
        rate, frames = audio.getframerate(), audio.getnframes()
        check(rate == row['rate'] and frames > 0, 'sample rate or frame count')
        check(abs(frames - row['seconds'] * rate) <= 1, 'duration mismatch')
        samples = array('h', audio.readframes(frames))
    if sys.byteorder != 'little':
        samples.byteswap()
    check(len(samples) == frames and max(samples) - min(samples) > 8, 'truncated or silent')
    return hashlib.sha256(raw).hexdigest()


def collect(args):
    def read(name):
        return subprocess.check_output([args.adb, '-s', args.serial, 'exec-out', 'run-as',
                                        PACKAGE, 'cat', 'files/' + name], timeout=45)

    tag = f'{args.engine}-{args.threads}-{args.backend}'
    log = read(tag + '.jsonl')
    header, *rows, end = [json.loads(line) for line in log.splitlines() if line.strip()]
    check(end.get('complete') is True, 'incomplete run')
    check(header['engine'] == args.engine and header['threads'] == args.threads and header['backend'] == args.backend, 'wrong configuration')
    check(header['archiveSha256'] == LOCK[args.engine]['sha256'], 'different model')
    check(header['rows'] in (8, 240), 'unknown corpus size')
    expected = [(r['id'], i, int(args.engine == 'kokoro' and s['voice'] == 'B'))
                for r in json.loads(corpus())[:header['rows']] for i, s in enumerate(r['segments'])]
    check(len(rows) == len(expected), 'missing segments')
    directory = HERE.parents[2] / 'logs/m52' / (datetime.now().strftime('%Y%m%d-%H%M%S-%f-') + tag)
    directory.mkdir(parents=True)
    hashes = {}
    for row, (key, part, sid) in zip(rows, expected):
        name = f'{tag}-{key}-{part}.wav'
        check((row['id'], row['part'], row['sid'], row['wav']) == (key, part, sid, name), 'routing mismatch')
        check(0 < row['generateMs'] <= row['toFileMs'], 'invalid timing')
        raw = read(name)
        hashes[name] = read_wav(raw, row)
        (directory / name).write_bytes(raw)
    check(read(tag + '.jsonl') == log, 'run changed during collection')
    duration = sum(row['seconds'] for row in rows)
    ratio = sum(row['generateMs'] for row in rows) / (1000 * duration)
    check(math.isclose(ratio, end['generateRtf']), 'inconsistent RTF')
    summary = dict(header, seconds=duration, generateRtf=ratio, segments=len(rows),
                   sampledMaxPssKiB=max(r['pssKiB'] for r in rows), wavSha256=hashes)
    (directory / 'run.jsonl').write_bytes(log)
    (directory / 'verified.json').write_text(json.dumps(summary, indent=2), encoding='utf8')
    print(directory.name, len(rows), 'segments', round(duration, 3), 's, generation RTF', round(ratio, 3))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--serial', required=True)
    parser.add_argument('--adb', default='adb')
    parser.add_argument('engine', choices=LOCK)
    parser.add_argument('threads', type=int, choices=(2, 4))
    parser.add_argument('backend', choices=('cpu', 'nnapi'))
    collect(parser.parse_args())
