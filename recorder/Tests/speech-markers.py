"""Play short, numbered speech markers while the UI test is actively recording."""
import json, pathlib, subprocess, sys, time
log = pathlib.Path(sys.argv[1])
start = next(row['at']/1000 for row in map(json.loads, log.read_text().splitlines()) if row['phase'] == 'recording')
for n, offset in enumerate([8, 24, *range(60, 1200, 60), 1180], 1):
    delay = start + offset - time.time()
    if delay < -4:
        continue
    time.sleep(max(delay, 0))
    row = json.loads(log.read_text().splitlines()[-1])
    if row['phase'] != 'recording' or abs(time.time() - row['at']/1000) > 20:
        break
    print(time.strftime('%T'), n, flush=True)
    subprocess.run(['say', '-r', '175', f'Camera test. Audio marker {n}. Recording time {offset} seconds.'], check=True)
