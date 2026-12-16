# PDFee — PDF Easy Editor

**Edit PDF di komputer sendiri. Tidak ada dokumen yang di-upload ke server mana pun.**
*Edit PDFs on your own computer. Nothing is ever uploaded.* — [English below](#english)

PDFee adalah editor PDF gratis dan open source untuk Windows, macOS, dan Linux. Semua proses berjalan
di komputer Anda, tanpa koneksi internet, jadi dokumen yang rahasia tetap aman.

## Fitur

- Tambah dan edit teks, coret bebas, stabilo, stempel, dan tanda tangan
- **Tutup area / sensor permanen**: teks dan gambar di bawah kotak benar-benar dihapus dari file, bukan sekadar ditutupi
- Isi formulir PDF
- Atur halaman: putar, urutkan, hapus, gabung beberapa PDF, ambil sebagian halaman
- Kompres PDF (3 tingkat)
- Watermark (teks atau logo) dan nomor halaman
- Pisah PDF jadi beberapa file
- Simpan dengan password (enkripsi AES-256)
- Gambar (JPG/PNG) ke PDF
- Cari teks (Ctrl+F / ⌘F)
- **Bagikan** langsung ke WhatsApp, Telegram, email, dll. tanpa menyimpan file dulu
- Draft otomatis: pekerjaan yang belum disimpan bisa dilanjutkan nanti
- Mode gelap

## Unduh

Unduh di website **[pdfee.pages.dev](https://pdfee.pages.dev/)**, atau di halaman
**[Releases](https://github.com/otnansirk/pdfee/releases/latest)**.

| Sistem | File yang diunduh |
|---|---|
| Windows 10 / 11 | `PDFee_…_x64-setup.exe` (disarankan) atau `PDFee_…_x64_en-US.msi` |
| macOS 10.15 ke atas (Apple Silicon & Intel) — **beta** | `PDFee_…_universal.dmg` |
| Ubuntu 22.04+, Debian 12+, Linux Mint | `pdfee_…_amd64.deb` |
| Fedora, openSUSE | `pdfee-….x86_64.rpm` |
| Linux lain | `pdfee_…_amd64.AppImage` |

### Peringatan saat pertama kali dibuka

Installer PDFee **belum ditandatangani secara digital** (code signing berbayar). Karena itu Windows dan
macOS menampilkan peringatan saat pertama kali dibuka. Ini normal untuk aplikasi open source kecil;
kode lengkapnya bisa Anda periksa di repo ini, dan installer dibuat otomatis oleh GitHub Actions dari kode tersebut.

**Windows (SmartScreen)** — muncul "Windows protected your PC":
1. Klik **More info** (Info selengkapnya).
2. Klik **Run anyway** (Tetap jalankan).

**macOS (Gatekeeper)** — muncul "PDFee can't be opened" / "Apple could not verify…":
1. Buka DMG, seret **PDFee** ke folder **Applications**.
2. Buka PDFee sekali (akan ditolak), lalu tutup pesannya.
3. Buka **System Settings → Privacy & Security**, gulir ke bawah, klik **Open Anyway**, lalu masukkan password Mac.
4. Mulai sekarang PDFee terbuka seperti biasa.

Jika tombol itu tidak muncul, jalankan di Terminal:
```sh
xattr -dr com.apple.quarantine /Applications/PDFee.app
```

> Versi macOS masih **beta** karena belum diuji di banyak Mac. Laporkan masalah di [Issues](https://github.com/otnansirk/pdfee/issues).

**Linux** — `.deb`: klik dua kali atau `sudo apt install ./pdfee_…_amd64.deb`.
`.AppImage`: klik kanan → Properties → izinkan dijalankan, atau `chmod +x pdfee_…AppImage`.

## Privasi

- PDFee tidak mengirim dokumen ke mana pun: tidak ada analitik, tidak ada pembaruan otomatis, tidak ada upload.
  Satu-satunya koneksi internet adalah saat Anda menekan **Cek update** di *Tentang PDFee*: aplikasi
  menanyakan nomor versi terbaru ke GitHub. Kebijakan keamanan aplikasi (CSP) memblokir koneksi keluar lainnya.
- File asli tidak pernah diubah; hasil edit selalu disimpan sebagai file baru.
- Draft otomatis disimpan hanya di komputer Anda (folder data aplikasi, hanya bisa dibaca akun Anda).
  PDF yang dikunci password tidak pernah dibuat draft-nya.
- **Bagikan** tidak mengirim apa pun sendiri: PDF diserahkan ke aplikasi yang Anda pilih (WhatsApp, Telegram,
  email…). Salinan sementaranya dihapus otomatis setelah 24 jam. Di Linux letaknya di
  `~/Downloads/PDFee Desktop/.cache` supaya bisa dibaca aplikasi Snap/Flatpak seperti Telegram; di Windows/Mac
  di folder cache PDFee.

## Build dari kode sumber

Butuh [Node.js 20+](https://nodejs.org), [Rust](https://rustup.rs), dan
[dependensi sistem Tauri](https://v2.tauri.app/start/prerequisites/).

```sh
npm ci
npm run tauri dev      # jalankan versi pengembangan
npm run tauri build    # buat installer di src-tauri/target/release/bundle/
npm run test:smoke     # tes inti (export, sensor, kompres, password)
```

## Lisensi

PDFee adalah perangkat lunak bebas berlisensi [GPL-3.0-or-later](LICENSE).
Dibangun dengan pdf.js (Apache-2.0), pdf-lib dan fontkit (MIT), lopdf (MIT), image (MIT/Apache-2.0),
Tauri (MIT/Apache-2.0), drag (MIT/Apache-2.0), tauri-plugin-sharekit (MIT), clipboard-rs (MIT), dan font DejaVu (lisensi Bitstream Vera / public domain).

---

<a id="english"></a>
## English

PDFee is a free, open-source PDF editor for Windows, macOS and Linux. Everything runs on your own
computer with no internet connection, so confidential documents stay private.

**Features:** add and edit text, freehand drawing, highlighter, stamps and signatures; **true redaction**
(content under the box is removed from the file, not just covered); fill PDF forms; rotate, reorder,
delete, merge and extract pages; compress (3 levels); watermark and page numbers; split; save with a
password (AES-256); images to PDF; text search; **share** straight to WhatsApp, Telegram, email… without
saving a file first; automatic drafts; dark mode.

### Download

Get it from the website **[pdfee.pages.dev](https://pdfee.pages.dev/)** or from
**[Releases](https://github.com/otnansirk/pdfee/releases/latest)**
(see the table above for which file to pick). The macOS build is **beta**.

### Opening it the first time

The installers are **not code-signed yet**, so Windows and macOS warn you the first time.

- **Windows SmartScreen** ("Windows protected your PC"): click **More info → Run anyway**.
- **macOS Gatekeeper** ("PDFee can't be opened"): drag PDFee to Applications, try to open it once,
  then go to **System Settings → Privacy & Security** and click **Open Anyway**.
  Or run `xattr -dr com.apple.quarantine /Applications/PDFee.app` in Terminal.

### Privacy

Your documents are never sent anywhere: no analytics, no auto-update, no uploads. The only internet
connection is when you click **Check for updates** in *About PDFee*: the app asks GitHub for the latest
version number. All other outgoing connections are blocked by the app's Content Security Policy. Your original file is never modified. Drafts stay in your local app
data folder, readable only by your user account; password-protected PDFs are never drafted.

### Build from source

Requires Node.js 20+, Rust and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).
Run `npm ci`, then `npm run tauri dev` or `npm run tauri build`. `npm run test:smoke` runs the core tests.

### License

[GPL-3.0-or-later](LICENSE). Third-party components: pdf.js (Apache-2.0), pdf-lib and fontkit (MIT),
lopdf (MIT), image (MIT/Apache-2.0), Tauri (MIT/Apache-2.0), drag (MIT/Apache-2.0), tauri-plugin-sharekit (MIT),
clipboard-rs (MIT), DejaVu fonts (Bitstream Vera / public domain).
