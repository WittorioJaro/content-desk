"""Stream a project to the same receiver on a mounted volume or over SSH.
No temporary local movie or tarball. Only the receiver publishes a snapshot.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile

BLOCK = 1024 * 1024


def inventory(root):
    files = {}

    def visit(folder):
        for item in sorted(folder.iterdir()):
            name = item.relative_to(root).as_posix()
            if (name == 'Edit/work' or item.name == '.DS_Store' or
                    item.name.startswith(('.desk-render-', '.desk-sync-'))):
                continue
            if item.is_symlink():
                raise ValueError(f'Linked file outside the archive policy. Replace the link with a file first: {name}')
            if item.is_dir():
                visit(item)
            elif item.is_file():
                stat = item.stat()
                files[name] = [stat.st_size, stat.st_mtime_ns]
            else:
                raise ValueError(f'Cannot archive special file: {name}')

    visit(root)
    return files


def digest(file):
    sha = hashlib.sha256()
    with file.open('rb') as src:
        for chunk in iter(lambda: src.read(BLOCK), b''):
            sha.update(chunk)
    return sha.hexdigest()


def emit(**event):
    print(json.dumps(event), flush=True)


def receive():
    stream = sys.stdin.buffer
    header = json.loads(stream.readline())
    dest = Path(header['directory']).expanduser().resolve(strict=True)
    files = header['files']
    project = header['name']
    if not dest.is_dir() or Path(project).name != project or project in ('', '.', '..'):
        raise ValueError('Choose an existing archive folder.')
    for name in files:
        if Path(name).is_absolute() or '..' in Path(name).parts:
            raise ValueError('Invalid project path.')
    key = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()[:16]
    final = dest / f'{project} - {key}'
    if final.exists():
        raise ValueError(f'Snapshot already exists. Kept the existing archive at {final}')
    if shutil.disk_usage(dest).free < sum(size for size, _ in files.values()):
        raise ValueError('Not enough space on the archive server.')
    staging = Path(tempfile.mkdtemp(prefix='.desk-upload-', dir=dest))
    try:
        # Keep the manifest outside the restored project, even if it has one of its own.
        folder = staging / 'Project'
        folder.mkdir()
        checks = {}
        for name, (size, mtime) in files.items():
            target = folder / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as out:
                remaining = size
                while remaining:
                    data = stream.read(min(BLOCK, remaining))
                    if not data:
                        raise ValueError('Transfer interrupted.')
                    out.write(data)
                    remaining -= len(data)
            os.utime(target, ns=(mtime, mtime))
            expected = stream.readline().decode().strip()
            if digest(target) != expected:
                raise ValueError(f'Checksum failed for {name}')
            checks[name] = expected
        if stream.readline() != b'commit\n':
            raise ValueError('Project changed or transfer interrupted.')
        (staging / 'SHA256.json').write_text(json.dumps(checks, indent=2))
        staging.rename(final)
        emit(path=str(final), count=len(files))
    finally:
        if staging.exists():
            shutil.rmtree(staging)


def send(root, destination):
    root = root.resolve(strict=True)
    if destination.startswith(('/', '~/')):
        dest = Path(destination).expanduser().resolve(strict=True)
        if dest == root or root in dest.parents:
            raise ValueError('Choose a directory outside this project.')
        cmd = [sys.executable, __file__, 'receive']
        directory = str(dest)
    else:
        host, _, directory = destination.partition(':')
        if not re.fullmatch(r'(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][a-zA-Z0-9._-]*', host) or not directory.startswith(('/', '~/')):
            raise ValueError('Use /Volumes/Share/Archive or host:~/backups.')
        # Only a fixed program crosses the remote shell. All paths travel as JSON on stdin.
        code = base64.b64encode(Path(__file__).read_bytes()).decode()
        cmd = ['/usr/bin/ssh', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
               '-oConnectTimeout=10', '-oServerAliveInterval=20', '-oServerAliveCountMax=3',
               host, 'python3 -c "import base64;exec(base64.b64decode(\'' + code + '\'))" receive']
    files = inventory(root)
    total = sum(size for size, _ in files.values())
    sent, last = 0, -1
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as receiver:
        try:
            with receiver.stdin as pipe:
                header = dict(directory=directory, files=files, name=root.name)
                pipe.write(json.dumps(header).encode() + b'\n')
                for name, (size, _) in files.items():
                    sha = hashlib.sha256()
                    with (root / name).open('rb') as src:
                        remaining = size
                        while remaining:
                            chunk = src.read(min(BLOCK, remaining))
                            if not chunk:
                                raise ValueError(f'File changed during archive: {name}')
                            pipe.write(chunk)
                            sha.update(chunk)
                            sent += len(chunk)
                            remaining -= len(chunk)
                            percent = int(sent * 100 / total)
                            if percent != last:
                                emit(percent=percent, total=total)
                                last = percent
                    pipe.write(sha.hexdigest().encode() + b'\n')
                if files != inventory(root):
                    raise ValueError('Project changed during transfer. Retry when editing has stopped.')
                pipe.write(b'commit\n')
        except BrokenPipeError:
            receiver.wait()
            sys.exit(1)
        result = receiver.stdout.read()
        if receiver.wait() != 0:
            sys.exit(1)
        emit(**json.loads(result))


def stop(*_):
    raise SystemExit(1)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)
    try:
        if sys.argv[1] == 'receive':
            receive()
        else:
            send(Path(sys.argv[1]), sys.argv[2])
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
