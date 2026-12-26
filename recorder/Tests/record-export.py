"""Use short lossless excerpts of the verified take to exercise the editor and Export button."""
import json, os, pathlib, subprocess, sys
root = pathlib.Path(sys.argv[1]).resolve()
take = json.loads((root / 'report.json').read_text())['take']
movie = pathlib.Path(take['output']).resolve()
project = root / 'projects' / 'USB Monitor Test'
if not movie.is_relative_to(project) or take['status'] != 'done' or (project/'Edit/edit.json').exists():
    raise ValueError('Expected fresh UI test project')
sources = []
for i, start in enumerate([8, 598, 1178]):
    clip = project / f'sample-{i}.mov'
    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-ss', str(start), '-i', movie,
                    '-t', '10', '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', clip], check=True)
    sources.extend(['--source', clip])


def edit(*args):
    subprocess.run(['node', 'editor/bin/cdedit.mjs', *args, '--project', project], check=True)


edit('init', *sources)
file = project / 'Edit/edit.json'
timeline = json.loads(file.read_text())
timeline['fps'] = 30
timeline['clips'] = [dict(id=f'c{i}', src=src, **{'in': 1, 'out': 7}) for i, src in enumerate(timeline['sources'])]
file.write_text(json.dumps(timeline))
edit('check')
edit('proxy')
report = root / 'export.json'
env = dict(os.environ, CONTENT_DESK_HOME=str(root / 'home'), WD_BENCH=str(report),
           WD_BENCH_JS=str(pathlib.Path('app/bench/record-export.js').resolve()), WD_E2E='1')
subprocess.run(['/usr/bin/caffeinate', '-di', '/Applications/Content Desk.app/Contents/MacOS/content-desk'],
               env=env, check=True)
result = json.loads(report.read_text())
print(result, flush=True)
if result.get('error') or result['duration'] != 18:
    raise ValueError('Editor failed')
video = result['output']
subprocess.run([sys.executable, 'recorder/Tests/verify-camera.py', video, '--duration', '18'], check=True)
subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-i', video, '-map', '0:a:0', '-f', 'null', '-'], check=True)
