"""Audit a finished camera file. Uses ffprobe timing, plus a full VideoToolbox decode."""
import argparse, json, statistics, subprocess
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('movie', type=Path)
parser.add_argument('--fps', type=float, default=30)
parser.add_argument('--duration', type=float, default=1200)
args = parser.parse_args()
probe = json.loads(subprocess.check_output([
    'ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=codec_name,width,height,nb_frames,duration,start_time:packet=pts_time',
    '-of', 'json', args.movie]))
stream = probe['streams'][0]
times = sorted(float(p['pts_time']) for p in probe['packets'])
deltas = [b-a for a,b in zip(times,times[1:])]
irregular = [dict(at=times[i], ms=round(dt*1000,3)) for i,dt in enumerate(deltas)
             if dt <= 0 or dt > 1.5 / args.fps]
report = dict(stream=stream, frames=len(times), firstPTS=times[0], lastPTS=times[-1],
              minMs=round(min(deltas)*1000,3), medianMs=round(statistics.median(deltas)*1000,3),
              maxMs=round(max(deltas)*1000,3), gaps=len(irregular), firstGaps=irregular[:10])
print(json.dumps(report),flush=True)
# Keep presentation timestamps. Avoid ffmpeg's default output frame duplication.
command = ['ffmpeg', '-xerror', '-nostdin', '-v', 'error', '-hwaccel', 'videotoolbox',
           '-i', args.movie, '-map', '0:v:0', '-vf', 'scale=160:90,format=gray',
           '-fps_mode', 'passthrough', '-enc_time_base', 'demux', '-f', 'framemd5', '-']
decoded = 0
identical = 0
last = None
with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as proc:
    for line in proc.stdout:
        if line.startswith('#'):
            continue
        checksum = line.rsplit(',',1)[-1].strip()
        identical += int(checksum == last)
        decoded += 1
        last = checksum
    if proc.wait():
        raise RuntimeError('Decode failed')
print(json.dumps(dict(decoded=decoded, identicalAdjacentThumbnails=identical)))
if (irregular or float(stream['duration']) < args.duration or
        times[-1]-times[0]+statistics.median(deltas) < args.duration or
        decoded != len(times) or decoded != int(stream['nb_frames']) or identical):
    raise SystemExit(1)
