"""Stream a project to the same receiver on a mounted volume or over SSH, and back.
No temporary local movie or tarball. Only the receiver publishes a snapshot.

  send <project> <destination>              copy the project into a new verified snapshot
  offload <project> <destination> <path>    compare every file with the snapshot, then move local media to the Trash
  restore <project> <destination> <path>    bring back what's missing locally, never overwriting

`receive`, `check` and `emit` are the archive's side of those three.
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
import time

BLOCK = 1024 * 1024
# What stays on this Mac when the media moves out: the drafts, their images and the publishing kit.
KEEP = {'Article.md', 'Video.md', 'Images', 'Publish'}
# Our own scratch and the archive record. Never part of a snapshot.
PRIVATE = ('.desk-render-', '.desk-sync-', '.desk-upload-', '.desk-offload-', '.desk-restore-', '.desk-archive')


def inventory(root):
    files = {}

    def visit(folder):
        for item in sorted(folder.iterdir()):
            name = item.relative_to(root).as_posix()
            if (name == 'Edit/work' or item.name == '.DS_Store' or
                    item.name.startswith(PRIVATE)):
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
        # The same files are already here. The sender compares them instead of copying again.
        return emit(path=str(final), count=len(files), existing=True)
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


def check():
    """Archive side of a comparison: the digest of each stored file, read from disk again."""
    stream = sys.stdin.buffer
    header = json.loads(stream.readline())
    folder = Path(header['path']).expanduser().resolve(strict=True) / 'Project'
    for name in header['names']:
        if Path(name).is_absolute() or '..' in Path(name).parts:
            raise ValueError('Invalid project path.')
        file = folder / name
        emit(name=name, sha=digest(file) if file.is_file() else None)


def emit_snapshot():
    """Archive side of a restore: sizes first, then the bytes of each file."""
    snapshot = Path(json.loads(sys.stdin.buffer.readline())['path']).expanduser().resolve(strict=True)
    folder = snapshot / 'Project'
    checks = json.loads((snapshot / 'SHA256.json').read_text())
    files = {}
    for name in checks:
        stat = (folder / name).stat()
        files[name] = [stat.st_size, stat.st_mtime_ns]
    out = sys.stdout.buffer
    out.write(json.dumps(dict(files=files, checks=checks)).encode() + b'\n')
    for name, (size, _) in files.items():
        with (folder / name).open('rb') as src:
            remaining = size
            while remaining:
                chunk = src.read(min(BLOCK, remaining))
                if not chunk:
                    raise ValueError(f'Archived file is incomplete: {name}')
                out.write(chunk)
                remaining -= len(chunk)
    out.flush()


def endpoint(destination, mode, root):
    """The command that runs `mode` where the archive lives, and the folder as that machine sees it."""
    if destination.startswith(('/', '~/')):
        dest = Path(destination).expanduser().resolve(strict=True)
        if dest == root or root in dest.parents:
            raise ValueError('Choose a directory outside this project.')
        return [sys.executable, __file__, mode], str(dest)
    host, _, directory = destination.partition(':')
    if not re.fullmatch(r'(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][a-zA-Z0-9._-]*', host) or not directory.startswith(('/', '~/')):
        raise ValueError('Use /Volumes/Share/Archive or host:~/backups.')
    # Only a fixed program crosses the remote shell. All paths travel as JSON on stdin.
    code = base64.b64encode(Path(__file__).read_bytes()).decode()
    return ['/usr/bin/ssh', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
            '-oConnectTimeout=10', '-oServerAliveInterval=20', '-oServerAliveCountMax=3',
            host, 'python3 -c "import base64;exec(base64.b64decode(\'' + code + '\'))" ' + mode], directory


class Progress:
    def __init__(self, total):
        self.total, self.done, self.last = total, 0, -1

    def add(self, size):
        self.done += size
        percent = int(self.done * 100 / self.total) if self.total else 100
        if percent != self.last:
            emit(percent=percent, total=self.total)
            self.last = percent


def send(root, destination):
    root = root.resolve(strict=True)
    cmd, directory = endpoint(destination, 'receive', root)
    files = inventory(root)
    size_of = sum(size for size, _ in files.values())
    progress = Progress(size_of)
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
                            remaining -= len(chunk)
                            progress.add(len(chunk))
                    pipe.write(sha.hexdigest().encode() + b'\n')
                if files != inventory(root):
                    raise ValueError('Project changed during transfer. Retry when editing has stopped.')
                pipe.write(b'commit\n')
        except BrokenPipeError:
            pass  # It stopped reading: it failed (said why on stderr), or it already has this snapshot.
        result = receiver.stdout.read()
        if receiver.wait() != 0 or not result.strip():
            sys.exit(1)
    result = json.loads(result)
    if result.get('existing'):
        compare(root, destination, result['path'])
    emit(**result, bytes=size_of)


def compare(root, destination, path):
    """Reads every local file and its archived copy again. Raises unless they all match."""
    cmd, _ = endpoint(destination, 'check', root)
    files = inventory(root)
    progress = Progress(sum(size for size, _ in files.values()))
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as other:
        try:
            with other.stdin as pipe:
                pipe.write(json.dumps(dict(path=path, names=list(files))).encode() + b'\n')
        except BrokenPipeError:
            pass
        # The archive hashes the next file while this Mac hashes the current one.
        for name, (size, _) in files.items():
            mine = digest(root / name)
            line = other.stdout.readline()
            if not line:
                other.wait()
                raise ValueError('Could not read the archive to compare it. Local files are unchanged.')
            theirs = json.loads(line)
            if theirs['name'] != name or theirs['sha'] != mine:
                other.kill()
                raise ValueError(f'Not in the archive as it is here: {name}. Archive the project again first. Local files are unchanged.')
            progress.add(size)
        if other.wait() != 0:
            raise ValueError('Could not finish comparing the archive. Local files are unchanged.')
    if files != inventory(root):
        raise ValueError('Project changed while comparing. Local files are unchanged.')
    return files


def trash(folder):
    """The Finder's Trash, without asking to control Finder. Raises if this volume has none."""
    script = ('ObjC.import("Foundation"); function run(a) { const e = Ref();'
              'if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError($.NSURL.fileURLWithPath(a[0]), null, e))'
              'throw Error(ObjC.unwrap(e[0].localizedDescription)); }')
    result = subprocess.run(['/usr/bin/osascript', '-l', 'JavaScript', '-e', script, str(folder)],
                            capture_output=True, text=True)
    # What counts is whether it went, whatever the helper says about itself.
    if folder.exists():
        raise ValueError('Could not move to the Trash. Local files are unchanged. ' + result.stderr.strip())


def offload(root, destination, path):
    root = root.resolve(strict=True)
    files = compare(root, destination, path)
    moving = [p for p in sorted(root.iterdir()) if p.name not in KEEP and not p.name.startswith('.')]
    freed = sum(size for name, (size, _) in files.items() if name.split('/')[0] in {p.name for p in moving})
    if not moving:
        return emit(freed=0, moved=0)
    # Gathered in one folder first, so the Trash holds a single item and a failure puts everything back.
    staging = Path(tempfile.mkdtemp(prefix=f'.desk-offload-{os.getpid()}-', dir=root))
    bundle = staging / f'{root.name} (archived {time.strftime("%Y-%m-%d %H.%M.%S")})'
    done = []
    try:
        bundle.mkdir()
        for item in moving:
            item.rename(bundle / item.name)
            done.append(item)
        trash(bundle)
        done = []
    finally:
        for item in done:
            if (bundle / item.name).exists() and not item.exists():
                (bundle / item.name).rename(item)
        # Only ever removes empty folders: anything still inside stays recoverable.
        for empty in (bundle, staging):
            try:
                empty.rmdir()
            except OSError:
                pass
    emit(freed=freed, moved=len(moving), trashed=bundle.name)


def restore(root, destination, path):
    root = root.resolve(strict=True)
    cmd, _ = endpoint(destination, 'emit', root)
    staging = Path(tempfile.mkdtemp(prefix=f'.desk-restore-{os.getpid()}-', dir=root))
    try:
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as other:
            try:
                with other.stdin as pipe:
                    pipe.write(json.dumps(dict(path=path)).encode() + b'\n')
            except BrokenPipeError:
                pass
            line = other.stdout.readline()
            if not line:
                other.wait()
                raise ValueError('Could not read the archive.')
            header = json.loads(line)
            files, checks = header['files'], header['checks']
            total = sum(size for size, _ in files.values())
            if shutil.disk_usage(root).free < total:
                raise ValueError('Not enough space on this Mac.')
            progress = Progress(total)
            for name, (size, mtime) in files.items():
                if Path(name).is_absolute() or '..' in Path(name).parts:
                    raise ValueError('Invalid project path.')
                target = staging / name
                target.parent.mkdir(parents=True, exist_ok=True)
                sha = hashlib.sha256()
                with target.open('xb') as out:
                    remaining = size
                    while remaining:
                        data = other.stdout.read(min(BLOCK, remaining))
                        if not data:
                            raise ValueError('Transfer interrupted.')
                        out.write(data)
                        sha.update(data)
                        remaining -= len(data)
                        progress.add(len(data))
                if sha.hexdigest() != checks[name]:
                    raise ValueError(f'Checksum failed for {name}')
                os.utime(target, ns=(mtime, mtime))
            if other.wait() != 0:
                raise ValueError('Transfer interrupted.')
        restored = kept = 0
        for name in files:
            target = root / name
            if target.exists() or target.is_symlink():
                kept += 1
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            (staging / name).rename(target)
            restored += 1
        emit(restored=restored, kept=kept)
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def stop(*_):
    raise SystemExit(1)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)
    try:
        mode = sys.argv[1]
        if mode in ('receive', 'check', 'emit'):
            {'receive': receive, 'check': check, 'emit': emit_snapshot}[mode]()
        elif mode in ('send', 'offload', 'restore'):
            {'send': send, 'offload': offload, 'restore': restore}[mode](Path(sys.argv[2]), *sys.argv[3:])
        else:
            raise ValueError('Unknown archive command.')
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
