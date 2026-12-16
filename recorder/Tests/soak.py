"""Drive the release recorder in a new disposable project. Start only after inspecting preview.jpg."""
import json, os, pathlib, struct, subprocess, sys, time

root = pathlib.Path(sys.argv[1]).resolve()
root.mkdir(parents=True, exist_ok=False)
seconds = int(sys.argv[2])
engine = subprocess.Popen([os.environ.get('RECORDER_BIN','recorder/.build/release/content-desk-recorder')],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=(root/'engine.log').open('wb'))

def send(c, **args):
    engine.stdin.write((json.dumps(dict(c=c, **args))+'\n').encode())
    engine.stdin.flush()

send('project', path=str(root))
send('visible', on=True)
phase = 'setup'
frames = 0
last = 0
original = None
started = None
last_status = None
try:
    while True:
        header = engine.stdout.read(5)
        if len(header) != 5:
            raise RuntimeError('Recorder quit, check engine.log')
        size, kind = struct.unpack('>IB', header)
        payload = engine.stdout.read(size-1)
        if kind == 2:
            frames += 1
            if phase == 'setup' and frames % 10 == 1:
                (root/'preview.jpg').write_bytes(payload)
            continue
        s = json.loads(payload)
        if s.get('t') != 'state':
            continue
        p = s.get('phone') or {}
        now = time.monotonic()
        takes = s['takes']
        take = takes[0] if takes else {}
        status = (phase, take.get('status'), p.get('thermal'), p.get('cameraPressure'), p.get('captureWarning'))
        if now-last >= 10 or status != last_status:
            print(time.strftime('%T'), status, 'sec', round(p.get('recordingSeconds',0),2), 'preview', frames,
                  'paused', p.get('previewPaused'), 'drops', p.get('previewDrops'), 'freeGB',round(p.get('freeBytes',0)/1e9,1),
                  'mic', s['audio']['running'], 'copy', s['link'].get('download'), 'message', s['link'].get('message'), take.get('failure'), flush=True)
            last, last_status = now, status
        if phase == 'setup':
            if (root/'exit').exists():
                break
            if not p or not p.get('sessionRunning'):
                continue
            if p.get('isRecording') or s['busy']:
                raise RuntimeError('Busy')
            if original is None:
                original = s['settings']['deleteFromPhone']
                print(p['activeFormat'], p['settings'], s['audio']['format'], flush=True)
            if (root/'start').exists():
                if '3840' not in p['activeFormat'] or p['settings']['fps'] != 30 or not p['settings']['cinematic']:
                    raise RuntimeError('Expected 4K30 Cinematic')
                if not frames or p['thermal'] not in ('nominal','fair'):
                    continue
                if p['freeBytes'] <= 18_000_000_000 or not s['audio']['running']:
                    raise RuntimeError('Check phone storage and Mac audio input')
                send('setting',key='deleteFromPhone',value=False)
                send('start')
                phase = 'starting'
        elif phase == 'starting' and p.get('isRecording'):
            started = now
            phase = 'recording'
        elif phase == 'recording' and (p.get('recordingSeconds',0) >= seconds + 1 or now-started > seconds+15):
            send('stop')
            send('visible',on=False)
            phase = 'finishing'
        elif take.get('status') in ('done','failed'):
            print(take, flush=True)
            if take['status'] != 'done':
                raise RuntimeError('Test take failed')
            source = pathlib.Path(take['folder']) / (take['id'] + '_iphone.mov')
            duration = float(subprocess.check_output(['ffprobe','-v','error','-select_streams','v:0',
                '-show_entries','stream=duration','-of','csv=p=0',str(source)]))
            print('Source duration',duration,flush=True)
            subprocess.run(['node','recorder/Tests/media.mjs','--audit',str(source),'30'],check=True)
            mic = source.with_name(take['id'] + '_audio.caf')
            mic_duration = float(subprocess.check_output(['ffprobe','-v','error','-show_entries',
                'format=duration','-of','csv=p=0',str(mic)]))
            report = json.loads(source.with_name(take['id'] + '_sync.json').read_text())
            print('External mic duration', mic_duration, 'sync', report, flush=True)
            if mic_duration < duration - 0.1 or report['warnings'] or report['method'] != 'audio-match':
                raise RuntimeError('Check mic coverage and timing')
            if duration < seconds:
                raise RuntimeError('Short take')
            break
finally:
    if original is not None and phase != 'setup':
        send('setting',key='deleteFromPhone',value=original)
    engine.stdin.close()
    engine.wait()
