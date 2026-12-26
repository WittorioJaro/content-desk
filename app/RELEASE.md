## What’s new in 0.5.0

- **Work on several videos at once.** Write, Record, Edit, Publish and the new Brand are now areas of the whole app instead of steps of one video.
  - **Edit** opens on all your videos, each with its picture, length and status. Select several to edit them with one brief or export them together. Three are edited at a time (you can change that) and the rest wait in line.
  - Switch videos freely: each keeps its undo history, playhead, selection and unsent message for as long as the app is open. **⌃Tab** goes to the next one.
  - **Record** can switch to the next video between takes, and a take can be moved to another video.
- **Vertical shorts.** Mark a part of a finished video and press **Make short**, or let your agent **Find moments** and pick from its suggestions. Each short is its own 1080×1920 edit with captions, and the frame follows your face. Graphics, titles and B-roll stay in the wide video.
- **Captions on the timeline.** They have their own row: double-click to edit one there or on the picture, drag to retime, split, merge or hide. A panel lists them all for proofreading, corrects a misheard word everywhere and has six styles. They follow your cuts, and export as `.srt` too.
- **Brand page.** Describe a look and an agent designs it: colors, type, a moving background, motion graphics and captions, all shown live. Ask for changes, go back to an earlier version, or start from four ready-made styles. Pick a brand for each video or one for all new ones.
- **Music and sound effects.** Agents can add background music and put effects on the beats of motion graphics, and you can do both by hand. The library starts with eight music beds and 34 effects; import your own or save new ones to reuse. Music gets quieter while you speak, and exports stay at -14 LUFS.
- **Updates keep your macOS permissions.** After this update, macOS shouldn’t ask for the microphone and folders again each time.

Remote Edit: update both Macs to use the new features from the other one.

## Install on an Apple silicon Mac

Download **Content-Desk-arm64.zip**, unzip it and put **Content Desk.app** in Applications. Quit the old version before replacing it. Your projects and settings stay in their existing folders.

This build is signed with Content Desk’s own certificate and has no Apple notarization. Coming from 0.4.0 or older, macOS asks for permissions (microphone, folders) one last time; later updates keep them. macOS may require approval in System Settings → Privacy & Security. Update archives have a separate cryptographic signature verified by Content Desk.

## Updates

Use **Content Desk → Check for Updates…** or the download button beside Sync. Confirm **Update and restart** to install a newer version (or **Update \<Host\>** to update your connected Remote Edit Mac). Finish recordings and exports first.

The app includes the editing toolkit, motion library and camera project. Video editing requires Node.js 22+, ffmpeg, uv and a signed-in editing agent. Recording requires macOS 26, Xcode and iPhone signing setup. See the [setup guide](https://github.com/WittorioJaro/content-desk#install-on-a-mac).
