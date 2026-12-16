# Recording and editing reliability

Run `make test-reliability` from the repository root on a Mac with Xcode, Node, the editor dependencies, FFmpeg and ffprobe. The export test uses VideoToolbox. This suite is included in `make test`. It needs no phone, live microphone, or production project.

| Automated check | What must hold |
| --- | --- |
| `make test-transfer` | A socket disconnect after 357,013 bytes resumes at that offset. The result matches every source byte. A premature end leaves the previous movie intact and the next job completes. |
| `make test-recorder` | Includes crash recovery for audio, rejection of a single isolated sync match on a long take, and segmentation of a two-hour transcript. |
| `make test-editor` | Includes 250 reproducible sequences of 40 operations. Compare the edited timeline with an independent list of retained source times after splits, deletes and JSON reloads. Failures include the seed and step. |
| `make test-media` | Generate 72 seconds of flashes and audio bursts. Recover a 375 ms delay and 41.67 ppm drift, detect a deliberate 200 ms frame interval, and decode the real editor export across cuts and chunk boundaries. Check 180 frames and six burst onsets within one frame. |

## Inspect an existing take without modifying it

Use the intended frame rate for the recording. The audit returns a nonzero exit code for duplicate timestamps or intervals longer than 1.5 frame periods. Intentional variable frame rates can also trigger it.

```sh
node recorder/Tests/media.mjs --audit "$phone_movie" 30
recorder/build/mediacheck "$phone_movie" "$mac_audio"
recorder/build/mediacheck "$phone_movie" "$finished_movie"
```

The audio check compares the first audio track of each file. Raw mic offset and drift are expected. For the finished movie, check that the offset at both ends is within a frame. End offset in seconds equals start offset plus drift in ppm times duration in seconds divided by one million. Low residual alone cannot prove that the correct sound was selected. These checks cannot measure focus or detect every repeated image.

## Remaining scenarios

| Boundary | Experiment | Evidence to retain |
| --- | --- | --- |
| Physical capture | Point the phone at a moving timecode and play a synchronized click track. Record longer than a usual session, first in standard 4K30 and then Cinematic under the same conditions. Repeat with preview disabled. | Frame timestamps, visible timecodes, click offsets, thermal state, memory, battery and actual camera settings on a shared clock. Check the original before rendering. |
| Phone transfer | Copy a disposable file larger than 10 GB. Interrupt near 3.5 GB, near the end and during final acknowledgement. Restart each endpoint separately. | Peak phone memory, resume offsets, matching hashes and a retained original until verification. |
| Capture interruptions | Simulate mic removal, backgrounding, storage exhaustion and delayed start/stop acknowledgements at each recording state. | Recoverable files and an explicit warning whenever a track, range or confirmation is missing. |
| Edit and export | Combine fractional rates, irregular timestamps, multiple sources, trims, undo/redo, missing media, cancellation and restart. | Compare decoded frame identifiers and sound markers against an independent edit list. Preserve the seed, action trace and last good export on failure. |

Use disposable projects for fault injection. Add a deterministic reproduction for each incident and rerun it with the regular suite.

## Signed app recording test

Connect the iPhone and DJI receiver, switch on the transmitter and select 4K30 Cinematic. Quit Content Desk before starting. Use the installed matching release builds. The test records real room audio, plays spoken markers and writes a new project in the chosen directory. Use a fresh directory, at least 18 GB free on the phone and room for three movie files on the Mac. The recording test retains the phone original and restores the delete preference on completion.

Run the moving target on the display facing the camera. Set WD_BENCH_X to a horizontal coordinate on the other display. Use the zero-second run to check the screenshot, camera format and microphone before starting.

```sh
make recorder/build/display-target recorder/build/mediacheck
caffeinate -di recorder/build/display-target 'DELL S2725QS'
```

In another terminal, with the target still moving, run the following from the checkout.

```sh
export WD_BENCH_X=-1650
python3 recorder/Tests/record-ui.py recorder/build/preflight 0
open recorder/build/preflight/stage-0.png
```

The long run clicks Record, marks a mistake, clicks Stop and opens Takes. Start the audio markers as soon as the recording phase appears in the log. Stop the target after the stopped phase. Keep Content Desk open until the test finishes.

```sh
run=recorder/build/live-test
python3 recorder/Tests/record-ui.py "$run" 1200 &
app_pid=$!
while kill -0 "$app_pid" 2>/dev/null && ! grep -qs '"phase":"recording"' "$run/report.jsonl"; do sleep 1; done
python3 recorder/Tests/speech-markers.py "$run/report.jsonl"
wait "$app_pid" && python3 recorder/Tests/verify-ui.py "$run"
WD_BENCH_X=-1650 python3 recorder/Tests/record-export.py "$run"
```

The audit rejects missing preview updates, a UI freeze over two seconds, fallback preview transport, missing microphone samples, clock stalls, incomplete transcripts, lost manual marks and export timestamp changes. It decodes the original and the synced movie and checks exported audio alignment. The editor test seeds a three-clip timeline with losslessly remuxed excerpts from the beginning, middle and end of this take. It plays across both cuts and clicks Export in the real app. It does not launch a generative editing job.

## Recorder helper diagnostics

Quit Content Desk first so two clients do not compete for the same phone connection. Connect the phone and mic, launch the matching TetherCam build, and select 4K30 Cinematic. Use a disposable project with space for the original, Cinematic render, final movie and audio. The mic and phone record real room audio.

```sh
make recorder/build/display-target recorder/build/previewcheck
swift build --package-path recorder -c release
caffeinate -di recorder/build/display-target 'DELL S2725QS'
```

In a separate terminal, run the preview benchmark with the phone's USB serial number. It counts JPEG, hardware H.264 and uncompressed NV12 frames and bytes for ten seconds each. It does not measure power consumption.

```sh
recorder/build/previewcheck "$serial"
python3 recorder/Tests/soak.py recorder/build/new-run 1200
```

Inspect the generated preview.jpg in the new directory, then create an empty file named `start` there. An `exit` file cancels setup. Keep the target moving until capture ends. The driver stops after the requested duration plus one second, downloads, syncs and checks the source. Stop the target with Control-C. For a full decode of every frame, run the following against the original.

```sh
python3 recorder/Tests/verify-camera.py "$phone_movie" --duration 1200 --fps 30
```

The decode compares neighboring grayscale thumbnails. Identical thumbnails warrant investigation on a moving target. Different thumbnails alone cannot prove scene motion. The camera check does not establish mic coverage. Compare the external CAF duration with the movie, check the sync report and inspect the transcript.

Run `make test-mic-recovery` to interrupt a disposable audio session and verify reconnection with one recorded gap. For a continuous test, run `recorder/build/miccheck recorder/build/new-mic.caf 1200` and speak or play test speech during the run. The adjacent JSON contains the transcript. The mic test refuses to overwrite an existing output.
