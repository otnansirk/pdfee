# PDFee — PDF Easy Editor

**Edit PDFs on your own computer. Nothing is ever uploaded.**

PDFee is a free, open-source PDF editor for Windows, macOS and Linux. Everything runs on your own
computer and works offline, so confidential documents stay private. The app is available in English
and Indonesian.

## Features

- Add and edit text (6 fonts, bold/italic, left/center/right alignment), freehand drawing,
  highlighter, stamps and signatures
- **True redaction**: text and images under the box are removed from the file, not just covered
- Fill in PDF forms
- Organize pages: rotate, reorder, delete, duplicate, merge several PDFs, extract pages
  (from the sidebar, beside each page, or with a right-click)
- Compress PDFs (3 levels)
- Watermark (text or logo) and page numbers
- Split a PDF into several files
- Save with a password (AES-256 encryption)
- Images (JPG/PNG) to PDF, and pages to images
- **ID photo**: make passport/ID photos in standard sizes with a new background color
- **Document scanner**: phone photos of documents and receipts become clean, straight scans
- Paste text and pictures from other apps (Ctrl+V / ⌘V)
- Text search (Ctrl+F / ⌘F)
- **Share** straight to WhatsApp, Telegram, email… without saving a file first
- Automatic drafts: unsaved work can be continued later
- Dark mode

## Download

Get it from the website **[pdfee.kirimna.com](https://pdfee.kirimna.com/)** or from the
**[Releases](https://github.com/otnansirk/pdfee/releases/latest)** page.

| System | File to download |
|---|---|
| Windows 10 / 11 | `PDFee_…_x64-setup.exe` (recommended) or `PDFee_…_x64_en-US.msi` |
| macOS 10.15+ (Apple Silicon & Intel) — **beta** | `PDFee_…_universal.dmg` |
| Ubuntu 22.04+, Debian 12+, Linux Mint | `pdfee_…_amd64.deb` |
| Fedora, openSUSE | `pdfee-….x86_64.rpm` |
| Other Linux | `pdfee_…_amd64.AppImage` |

### Warnings the first time you open it

The installers are **not code-signed yet** (code signing is paid), so Windows and macOS show a warning
the first time. This is normal for small open-source apps: the full source code is in this repository,
and the installers are built from it automatically by GitHub Actions.

**Windows (SmartScreen)**: "Windows protected your PC" appears:
1. Click **More info**.
2. Click **Run anyway**.

**macOS (Gatekeeper)**: "PDFee can't be opened" / "Apple could not verify…" appears:
1. Open the DMG and drag **PDFee** to the **Applications** folder.
2. Open PDFee once (it will be refused), then close the message.
3. Open **System Settings → Privacy & Security**, scroll down, click **Open Anyway** and enter your Mac password.
4. From now on PDFee opens normally.

If that button doesn't appear, run this in Terminal:
```sh
xattr -dr com.apple.quarantine /Applications/PDFee.app
```

> The macOS version is still **beta** because it hasn't been tested on many Macs yet. Please report
> problems in [Issues](https://github.com/otnansirk/pdfee/issues).

**Linux**: `.deb`: double-click it, or run `sudo apt install ./pdfee_…_amd64.deb`.
`.AppImage`: right-click → Properties → allow executing, or run `chmod +x pdfee_…AppImage`.

## Privacy

- PDFee never sends your documents anywhere: no analytics, no automatic updates, no uploads.
  The only internet connection is when you click **Check for updates** in *About PDFee*: the app asks
  GitHub for the latest version number. The app's Content Security Policy (CSP) blocks all other
  outgoing connections.
- Your original file is never modified; edits are always saved as a new file.
- Drafts are stored only on your computer (in the app's data folder, readable only by your user account).
  Password-protected PDFs are never drafted.
- **Share** doesn't send anything by itself: the PDF is handed to the app you choose (WhatsApp, Telegram,
  email…). Its temporary copy is deleted automatically after 24 hours. On Linux it is kept in
  `~/Downloads/PDFee Desktop/.cache` so Snap/Flatpak apps such as Telegram can read it; on Windows/macOS
  it is in PDFee's cache folder.

## Build from source

Requires [Node.js 20+](https://nodejs.org), [Rust](https://rustup.rs) and the
[Tauri system dependencies](https://v2.tauri.app/start/prerequisites/).

```sh
npm ci
npm run tauri dev      # run the development version
npm run tauri build    # build the installers in src-tauri/target/release/bundle/
npm run test:smoke     # core tests (export, redaction, compression, passwords)
```

## License

PDFee is free software licensed under [GPL-3.0-or-later](LICENSE).
Built with pdf.js (Apache-2.0), pdf-lib and fontkit (MIT), lopdf (MIT), image (MIT/Apache-2.0),
Tauri (MIT/Apache-2.0), drag (MIT/Apache-2.0), tauri-plugin-sharekit (MIT), clipboard-rs (MIT),
ONNX Runtime (MIT), MODNet (Apache-2.0) and YuNet (MIT) for ID photos, DejaVu fonts
(Bitstream Vera / public domain), and the Open Sans, Crimson Text and Kalam fonts (SIL OFL 1.1).
