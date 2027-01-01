# WEBDWNLDR

A Chrome extension for Windows that saves video and audio from the page you are on. A small helper program on your own PC does the work, using [yt-dlp](https://github.com/yt-dlp/yt-dlp) and [FFmpeg](https://ffmpeg.org/).

<p align="center"><img src="docs/popup.png" alt="The WEBDWNLDR popup" width="380"></p>

## What it does

- **Video and audio:** MP4 up to 4K, or MP3, FLAC, WAV and original audio.
- **Many sites:** YouTube, Instagram posts, reels and stories, Reddit, X, TikTok, Twitch, Vimeo and other sites yt-dlp supports. It can also detect streams playing on other pages.
- **Playlists, queue and batch import:** run 1 to 3 downloads at once, pause, resume and retry.
- **Trim:** save only the part you want, with a fast cut or a frame-exact one.
- **Live streams:** record, then stop and keep what you have.
- **Subtitles, chapters and SponsorBlock:** pick languages, embed them, and skip sponsor segments.
- **Screenshots:** save or copy the current video frame.

| Shortcut | Action |
| --- | --- |
| `Alt+Shift+S` | Save the current video frame |
| `Alt+Shift+C` | Copy the current video frame |
| `Alt+Shift+D` | Download or queue the current page |

## Install

You need Windows, Google Chrome and [Python 3.9 or newer](https://www.python.org/downloads/windows/). When installing Python, tick **Add Python to PATH**.

1. Download the ZIP from the [latest release](../../releases/latest) and extract it to a folder you will keep. Moving it later means repeating steps 2 and 3.
2. Double-click `ytdwnldr-host\install_host.bat`. Press Enter to accept each download it offers (yt-dlp and FFmpeg).
3. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `ytdwnldr-extension` folder.

To check it, open the popup, then **Settings → Tools → System Diagnostics**. The native host should show as connected.

Windows may warn about the `.bat` file because it came from the internet. You can open it and `install_host.ps1` in Notepad to see what they do.

### Uninstall

Remove the extension in `chrome://extensions`, delete the project folder, then run this in PowerShell:

```powershell
Remove-Item "HKCU:\SOFTWARE\Google\Chrome\NativeMessagingHosts\com.webdwnldr.host"
```

## Update

The popup tells you when a new version is out. Download the new ZIP, copy what is inside its folder over your existing one, and click the reload arrow on WEBDWNLDR in `chrome://extensions`.

## Problems?

- **Downloads suddenly fail:** sites change often. Update yt-dlp in **Settings → Tools**.
- **"Lost connection to native host":** run `install_host.bat` again and check that Python is on PATH.

## Permissions and privacy

The extension asks for broad access, so here is why:

- **All sites, tabs and web requests:** to detect video on whichever page you use.
- **Cookies:** to download things you can only see when signed in. Cookies for the site you download from go to the helper on your PC, which uses them to contact that site. This is on by default, except for YouTube. You can turn it off in Settings.
- **Native messaging:** to talk to the helper program.

The project has no analytics and no server of its own. When you open the popup, it asks GitHub at most once a day whether a newer version exists. It never installs one by itself.

yt-dlp, FFmpeg and aria2 are checked against a known SHA-256 fingerprint before they are installed.

## Use it responsibly

Only download content you own or have permission to save, and follow the law and each site's terms. This project is not affiliated with YouTube, Instagram or any other site, and does not remove DRM.

## For developers

- `ytdwnldr-extension/`: the Chrome extension (Manifest V3)
- `ytdwnldr-host/`: the Python helper and its installer
- `tests/`: automated tests

```
python -m unittest discover -s tests
node --test tests/test_extension.mjs
```

The `key` in `manifest.json` is public. It keeps the extension ID the same on every PC, so the installer knows it in advance.

## Licence

[MIT](LICENSE). The bundled [hls.js](https://github.com/video-dev/hls.js) 1.5.17 is under the [Apache License 2.0](ytdwnldr-extension/lib/hls.LICENSE.txt). yt-dlp, FFmpeg and aria2 are downloaded separately and have their own licences.
