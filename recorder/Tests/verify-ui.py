"""Audit the real app's UI report, recordings and export. A helper-only take cannot pass."""
import json
from pathlib import Path
import subprocess
import sys


def require(ok, message):
    if not ok:
        raise ValueError(message)


def check_monitor(rows, seconds):
    active = [r for r in rows if r['phase'] == 'recording']
    require(active and active[0]['elapsed'] <= 2 and active[-1]['elapsed'] >= seconds - 10,
            'No continuous UI recording evidence')
    for row in active:
        require(row.get('transport') == 'NV12' and not row.get('errors') and row['worst'] <= 2000,
                'Preview was paused, frozen or not rendered from USB frames')
        require(row.get('mic') and not row.get('noSignal'), 'External mic failed')
    for a, b in zip(active, active[1:]):
        dt = (b['at'] - a['at']) / 1000
        require(0 < dt < 15 and b['paints'] - a['paints'] >= 2 * dt, 'Missing preview updates')
        require(b['tc'] != a['tc'] and abs(b['elapsed'] - a['elapsed'] - dt) < 1.5, 'Clock stalled')
    return len(active)


def check_speaker(rows):
    active = [r for r in rows if r['phase'] == 'recording']
    faces = sum(bool(r.get('face')) for r in active)
    focused = sum(bool(r.get('faceFocus')) for r in active)
    print(f'Face reported in {faces}/{len(active)} samples, focus selected in {focused}')
    require(active and faces >= 0.8 * len(active), 'Face detected in fewer than 80% of samples')
    require(focused >= 0.8 * len(active), 'Face selected for focus in fewer than 80% of samples')


def self_test():
    rows = [dict(phase='recording', elapsed=t, at=t*1000, tc=str(t), paints=t*9,
                 worst=150, mic=True, transport='NV12') for t in range(0, 1201, 10)]
    check_monitor(rows, 1200)
    for change in [dict(paints=0), dict(errors=['Live USB preview unavailable']), dict(worst=2100),
                   dict(mic=False), dict(noSignal=True), dict(transport='JPEG'), dict(tc='590')]:
        bad = rows.copy()
        bad[60] = {**rows[60], **change}
        try:
            check_monitor(bad, 1200)
        except ValueError:
            continue
        raise AssertionError(f'Accepted failed UI run {change}')
    speaker = [dict(row, face=True, faceFocus=True) for row in rows]
    check_speaker(speaker)
    for field in ('face', 'faceFocus'):
        try:
            check_speaker([{**r, field: False} for r in speaker])
        except ValueError:
            continue
        raise AssertionError(f'Accepted missing {field}')
    print('PASS: rejected frozen, paused and fallback previews, missing mic and stalled clock')


def probe(path, fields, select):
    return json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-select_streams', select,
        '-show_entries', fields, '-of', 'json', path]))


def pts(path):
    return sorted(float(p['pts_time']) for p in probe(path, 'packet=pts_time', 'v:0')['packets'])


def verify(root):
    report = json.loads((root / 'report.json').read_text())
    rows = [json.loads(line) for line in (root / 'report.jsonl').read_text().splitlines()]
    seconds = report['seconds']
    require(seconds >= 1200 and not report['errors'], f"UI run failed {report['errors']}")
    n = check_monitor(rows, seconds)
    if report.get('mode') == 'speaker':
        check_speaker(rows)
    require(report['maxGapMs'] <= 2000 and report['paints'] >= seconds * 2, 'Preview stalled')
    require(rows[-1]['phase'] == 'done' and rows[0]['device'].startswith('DJI'), 'Wrong input or incomplete take')
    print('UI samples', n, 'preview frames', report['paints'], 'worst interval ms', report['maxGapMs'], flush=True)
    take = report['take']
    folder = Path(take['folder']).resolve()
    require(folder.is_relative_to(root.resolve()) and take['status'] == 'done', 'Wrong project')
    def item(suffix):
        return folder / (take['id'] + suffix)
    sync = json.loads(item('_sync.json').read_text())
    require(not sync['warnings'] and sync['method'] == 'audio-match' and sync['cadence']['gaps'] == 0,
            f'Capture or sync warning {sync}')
    require('Cinematic blur rendered' in take['detail'], 'Cinematic render failed')
    transcript = json.loads(item('_transcript.json').read_text())
    require(transcript.get('manualSnaps') and item('.srt').stat().st_size, 'Missing mistake mark or subtitles')
    spoken = [s for s in transcript['segments'] if s['text'].strip()]
    require(len(spoken) >= 3 and spoken[0]['start'] < 60 and spoken[-1]['end'] > seconds-60,
            'Missing transcript coverage')
    print('Transcript segments', len(spoken), 'manual marks', transcript['manualSnaps'], flush=True)
    original, movie = item('_iphone.mov'), item('.mov')
    orig, final = pts(original), pts(movie)
    require(len(orig) == len(final) == sync['cadence']['frames'], 'Frame count changed during render')
    delta = max(abs(a-b) for a,b in zip(orig, final))
    require(delta < 0.001, 'Frame timing changed during render')
    print('Frames preserved', len(orig), 'max timestamp change ms', delta*1000, flush=True)
    for path in [item('_audio.caf'), movie]:
        length = float(probe(path, 'stream=duration', 'a:0')['streams'][0]['duration'])
        require(length >= sync['videoDuration'] - .1, 'Audio truncated')
        audio = subprocess.run(['ffmpeg', '-xerror', '-v', 'info', '-nostdin', '-i', path,
            '-map', '0:a:0', '-af', 'silencedetect=n=-90dB:d=0.02', '-f', 'null', '-'],
            check=True, stderr=subprocess.PIPE, text=True)
        require('silence_start' not in audio.stderr, f'Digital silence in {path.name}')
        print(path.name, length, 'seconds, no digital silence >=20 ms', flush=True)
    match = subprocess.check_output(['recorder/build/mediacheck', original, movie], text=True)
    metrics = dict(kv.split('=') for kv in match.split())
    offset = float(metrics['offsetSeconds'])
    end = offset + float(metrics['driftPPM']) * sync['videoDuration'] / 1e6
    print('Export sync', match.strip(), 'end offset ms', end*1000, flush=True)
    require(max(abs(offset), abs(end)) < 1/30, 'Audio outside one frame')
    for path in [original, movie]:
        print('Checking', path.name, flush=True)
        subprocess.run([sys.executable, 'recorder/Tests/verify-camera.py', path, '--duration', str(seconds)], check=True)
    print('PASS: UI, live preview, camera, mic, transcript, mark, transfer, sync and rendered movie')


if __name__ == '__main__':
    if sys.argv[1] == '--self-test':
        self_test()
    else:
        verify(Path(sys.argv[1]))
