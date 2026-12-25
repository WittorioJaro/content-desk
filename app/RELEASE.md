## What’s new in 0.4.0

- **Much faster video editing & sidebar revisions.**
  - **540p graphic previews during editing, automatic 4K masters at export:** `cdedit graphic render` renders lightweight 540p previews for fast visual review and timeline playback, then renders full 4K ProRes/H.264 masters automatically in parallel when you export.
  - **Shared-browser batch graphics:** multi-graphic renders share a single headless Chromium instance, pipe PNG frames directly to ffmpeg, and decode only QA check frames. Cached Playwright headless shells are discovered automatically, and external brand-kit assets are cached locally to avoid macOS folder-permission stalls.
  - **Faster drafts, proxies & batch edits:** partial draft renders slice cached voice audio and skip untouched overlays, overlay proxies encode in parallel with deduplication, web recordings default to 30 fps, and `cdedit batch` / `cdedit finish --no-changes` cut out repeated process startups.
  - **Faster sidebar revisions:** the Edit sidebar pre-injects your pin, playhead, and timeline summary directly into the revision brief so the agent can act immediately without extra exploration turns. Your chosen model and effort level are always respected.
- **Calibrated Standard preset & 7 new reusable HTML/GSAP motion templates.** Standard now targets a sharper, higher-cadence visual bar, backed by seven new built-in templates (`spec-card`, `chat-bubbles`, `toggle-reset`, `terminal-stack`, `packet-loss`, `coin-stack`, `disk-partition`).
- **Update your Remote Edit host from your client Mac.** **Check for Updates…** (and the **Check host update…** button in Remote Edit) now checks your connected Remote Edit host alongside this Mac, verifies the signed release archive on the host, installs it when idle, restarts the host, and confirms when it comes back online. *(Hosts running 0.3.0 or older need one manual update to 0.4.0 to enable remote updates going forward.)*

## Install on an Apple silicon Mac

Download **Content-Desk-arm64.zip**, unzip it and put **Content Desk.app** in Applications. Quit the old version before replacing it. Your projects and settings stay in their existing folders.

This build is signed with Content Desk’s own certificate and has no Apple notarization. Coming from 0.4.0 or older, macOS asks for permissions (microphone, folders) one last time; later updates keep them. macOS may require approval in System Settings → Privacy & Security. Update archives have a separate cryptographic signature verified by Content Desk.

## Updates

Use **Content Desk → Check for Updates…** or the download button beside Sync. Confirm **Update and restart** to install a newer version (or **Update \<Host\>** to update your connected Remote Edit Mac). Finish recordings and exports first.

The app includes the editing toolkit, motion library and camera project. Video editing requires Node.js 22+, ffmpeg, uv and a signed-in editing agent. Recording requires macOS 26, Xcode and iPhone signing setup. See the [setup guide](https://github.com/WittorioJaro/content-desk#install-on-a-mac).
