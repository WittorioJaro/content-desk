"""Run Content Desk itself against a fresh project. First use 0 seconds to inspect stage-0.png."""
import json, os, pathlib, subprocess, sys, time
root = pathlib.Path(sys.argv[1]).resolve()
seconds = int(sys.argv[2])
if not 0 <= seconds <= 7200:
    raise ValueError('Specify duration in seconds from 0 to 7200')
root.mkdir(parents=True, exist_ok=False)
home = root / 'home'
home.mkdir()
project = root / 'projects' / 'USB Monitor Test'
project.mkdir(parents=True)
piece = 'P0000000-0000-4000-8000-000000000001'
now = time.time() - 978307200
(home / 'state.json').write_text(json.dumps(dict(articles=[dict(id=piece, title=project.name,
    created=now-3600, updated=now, body='USB monitor test.', youtube=dict(title=project.name, body='Test.'))],
    ideas=[], taste=dict(by='Bench', updated=now, text=''), accountability=dict(dailyGoal=500, byDevice={}), tombstones={})))
(home / 'projects.json').write_text(json.dumps(dict(root=str(project.parent), folders={piece:str(project)})))
result = root / 'report.json'
env = dict(os.environ, CONTENT_DESK_HOME=str(home), WD_BENCH=str(result), WD_T0=str(seconds) + (':speaker' if '--speaker' in sys.argv[3:] else ''),
           WD_BENCH_JS=str(pathlib.Path('app/bench/record.js').resolve()), WD_COVER_DEBOUNCE='600000', WD_E2E='1')
subprocess.run(['/usr/bin/caffeinate', '-di', '/Applications/Content Desk.app/Contents/MacOS/content-desk'],
               env=env, check=True)
report = json.loads(result.read_text())
print(report)
if report['errors'] or (seconds and not report.get('take')):
    raise SystemExit(1)
