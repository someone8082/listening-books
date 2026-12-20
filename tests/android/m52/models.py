"""Prepare pinned data files. With --serial, stage and activate in the lab sandbox only."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tarfile
import uuid

HERE = Path(__file__).resolve().parent
LOCK = json.loads((HERE / 'src/main/assets/models.json').read_text(encoding='utf8'))
CACHE = HERE.parents[2] / 'tmp/m52'
PACKAGE = 'cn.qinggu.m52'


def digest(stream):
    sha = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        sha.update(chunk)
    return sha.hexdigest()


def verify(directory, files):
    for name, expected in files.items():
        with (directory / name).open('rb') as data:
            if digest(data) != expected:
                raise ValueError('digest mismatch: ' + name)


def prepare(key, spec):
    archive = CACHE / spec['archive']
    dest = CACHE / (key + '-' + spec['sha256'][:12])
    files = spec['files']
    with archive.open('rb') as data:
        if digest(data) != spec['sha256']:
            raise ValueError('archive mismatch: ' + archive.name)
    if not dest.exists():
        stage = CACHE / uuid.uuid4().hex
        stage.mkdir()
        allowed = {archive.name[:-8] + '/' + name: name for name in files}
        with tarfile.open(archive, 'r|bz2') as tar:
            for member in tar:
                if member.name not in allowed:
                    continue
                if not member.isfile():
                    raise ValueError('not a regular file')
                with (stage / allowed[member.name]).open('xb') as out:
                    src = tar.extractfile(member)
                    for chunk in iter(lambda: src.read(1024 * 1024), b''):
                        out.write(chunk)
        verify(stage, files)
        stage.rename(dest)
    verify(dest, files)
    print(key, 'download', archive.stat().st_size, 'installed', sum((dest / f).stat().st_size for f in files))
    return dest


def deploy(adb, serial, directory, files):
    def private(*cmd, data=None):
        p = subprocess.run([adb, '-s', serial, 'exec-in' if data else 'shell',
                            'run-as', PACKAGE, *cmd], stdin=data, capture_output=True,
                           check=True, timeout=180)
        return p.stdout.decode().strip()

    target = 'files/' + directory.name
    if private('ls', '-d', 'files') != 'files':
        raise ValueError('Launch the isolated lab once first')
    paths = private('ls', 'files').splitlines()
    if directory.name not in paths:
        stage = 'files/stage-' + uuid.uuid4().hex
        private('mkdir', stage)
        for name in files:
            with (directory / name).open('rb') as data:
                private('dd', 'of=' + stage + '/' + name, 'bs=65536', data=data)
        check = stage
    else:
        check = target
    for name, expected in files.items():
        if private('sha256sum', check + '/' + name).split()[0] != expected:
            raise ValueError('device digest mismatch: ' + name)
    if check != target:
        private('mv', '-T', check, target)
    print(target, 'verified')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--serial')
    parser.add_argument('--adb', default='adb')
    args = parser.parse_args()
    for key, spec in LOCK.items():
        directory = prepare(key, spec)
        if args.serial:
            deploy(args.adb, args.serial, directory, spec['files'])
