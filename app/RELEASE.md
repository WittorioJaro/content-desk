## What’s new in 0.2.0

- Edit remotely over Tailscale with local media caching.
- Remote animations load earlier and retry stalled requests. Playback pauses if a graphic is still unavailable, and the cache badge flags missing overlays.
- Standard edits preserve natural pauses by default. The agent can review three seconds of speech on either side of a short pause and tighten individual gaps.
- Full-frame graphics now cover the bottom edge of the preview.

## Install on an Apple silicon Mac

Download **Content-Desk-arm64.zip**, unzip it and put **Content Desk.app** in Applications. Quit the old version before replacing it. Your projects and settings stay in their existing folders.

This build is ad-hoc signed and has no Apple notarization. macOS may require approval in System Settings → Privacy & Security. Update archives have a separate cryptographic signature verified by Content Desk.

## Updates

Use **Content Desk → Check for Updates…** or the download button beside Sync. Confirm **Update and restart** to install a newer version. Finish recordings and exports first.

The app includes the editing toolkit, motion library and camera project. Video editing requires Node.js 22+, ffmpeg, uv and a signed-in editing agent. Recording requires macOS 26, Xcode and iPhone signing setup. See the [setup guide](https://github.com/WittorioJaro/content-desk#install-on-a-mac).
