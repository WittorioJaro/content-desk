## What’s new in 0.3.0

- **Publish**, a fourth step: draft up to three titles and three thumbnails for YouTube’s A/B test, and have your editing agent write the description and timestamps from the finished cut. Timestamps follow the cut when you change it. You upload in YouTube Studio.
- **Paste media into the chat.** Images, screenshots and videos go to the project’s Media folder and are attached to your message. Dropping files and the paper clip work too.
- **Project files on another Mac.** While you edit remotely, the folder button shows that Mac’s project: look at files, add some, or save one here. Thumbnails stay on that Mac. Update both Macs.
- **Archive and free up space.** The archive moved to Publish. It can now move local media to the Trash after comparing every file with the archive, bring it back, and run when you mark a video as posted. All of it is off until you choose a folder.

## Install on an Apple silicon Mac

Download **Content-Desk-arm64.zip**, unzip it and put **Content Desk.app** in Applications. Quit the old version before replacing it. Your projects and settings stay in their existing folders.

This build is ad-hoc signed and has no Apple notarization. macOS may require approval in System Settings → Privacy & Security. Update archives have a separate cryptographic signature verified by Content Desk.

## Updates

Use **Content Desk → Check for Updates…** or the download button beside Sync. Confirm **Update and restart** to install a newer version. Finish recordings and exports first.

The app includes the editing toolkit, motion library and camera project. Video editing requires Node.js 22+, ffmpeg, uv and a signed-in editing agent. Recording requires macOS 26, Xcode and iPhone signing setup. See the [setup guide](https://github.com/WittorioJaro/content-desk#install-on-a-mac).
