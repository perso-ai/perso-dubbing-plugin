# Perso Dubbing

Translate spoken video into other languages with optional lip-sync, extract or style subtitles, and cut clips. The plugin includes three skills for Claude Code. It runs local Node.js tools and connects to Perso AI for cloud processing.

## Getting started

Use Node.js 18 or later. Install [FFmpeg and ffprobe](https://ffmpeg.org/download.html) for video processing, splitting, merging, styling and clipping. The plugin does not install system packages. For a local review, run `claude --plugin-dir ./directory` from the repository root.

Try these requests with media you have permission to process.

- **Dubbing** — “Dub my interview into Spanish. Show the estimated cost before starting.”
- **Subtitles** — “Check my local SRT file for timing problems.”
- **Clips** — “Cut the first ten seconds of this local video without uploading it.”

Cloud features require a [Perso account](https://developers.perso.ai/) and may consume credits. Confirm the workspace, usage rights and costs before starting. A cloud operation prompts for browser sign-in on first use, with file registration available on headless systems. Never paste credentials into chat. Local SRT checks and time-based local cuts do not need an account.

## Privacy and support

Cloud jobs send selected files or URLs to Perso. Voice cloning and lip-sync require processing the supplied voice or image for generation. Usage analytics are on by default. Set `PERSO_NO_TELEMETRY=1` before starting Claude to turn them off. See the [data handling notice](PRIVACY.md) for recipients, storage and deletion options. Contact [Perso support](mailto:support@perso.ai) for help.

Published by [Perso AI (ESTsoft)](https://perso.ai/) under the [MIT license](LICENSE).
