//! Share (Bagikan): hand the edited PDF straight to another app (WhatsApp, Telegram, email, …)
//! without the user saving it somewhere first.
//!
//! The other app reads from a file, so the PDF is written to `<folder>/<random>/<name>.pdf`
//! (readable only by this user) and removed after 24 hours — long enough for a chat app to
//! finish sending, short enough not to fill the disk. The folder is PDFee's cache folder on
//! Windows/macOS; on Linux it is `~/Downloads/PDFee Desktop/.cache`, because apps installed as
//! Snap or Flatpak (e.g. Telegram) may not read hidden folders right in the home folder like
//! ~/.cache, while every one of them may read the Downloads folder, hidden subfolders included.
//! Both folders disappear again once they are empty.
//! PDFee itself still never talks to the network: the app the user picks does the sending.
//!
//! Ways to share, each only offered where it works (see `caps`):
//!   - the system share window (Windows, macOS)           → tauri-plugin-sharekit
//!   - copy the file, paste it in a chat/email (all)       → GTK clipboard / clipboard-rs
//!   - copy pages as pictures: one as image data, several as image files (all)
//!   - drag the file into another app (all)                → vendor/drag
//!   - open the email app with the PDF attached (Linux)    → xdg-email

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tauri::Manager;

const KEEP_FOR: Duration = Duration::from_secs(24 * 60 * 60);

fn cache_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(|e| e.to_string())?.join("share"))
}

#[cfg(target_os = "linux")]
fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    match app.path().download_dir() {
        Ok(d) if d.is_dir() => Ok(d.join("PDFee Desktop").join(".cache")),
        _ => cache_root(app),
    }
}

#[cfg(not(target_os = "linux"))]
fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    cache_root(app)
}

fn private_dir(d: &Path) -> Result<(), String> {
    fs::create_dir_all(d).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(d, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// A file name that is safe on every system and still recognizable for the receiver.
fn clean_name(name: &str) -> String {
    let base = Path::new(name).file_name().and_then(|n| n.to_str()).unwrap_or("");
    let base = base.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let stem = base.strip_suffix(".pdf").or_else(|| base.strip_suffix(".PDF")).unwrap_or(base);
    format!("{}.pdf", safe_stem(stem))
}

/// The part of a file name before the extension, made safe on every system.
fn safe_stem(stem: &str) -> String {
    let stem = Path::new(stem).file_name().and_then(|n| n.to_str()).unwrap_or("");
    let mut s: String = stem
        .chars()
        .map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    s = s.trim().trim_start_matches('.').trim_end_matches('.').to_string();
    if s.chars().count() > 120 {
        s = s.chars().take(120).collect();
    }
    if s.is_empty() {
        s = "dokumen".into();
    }
    s
}

/// Remove shared copies older than 24 hours, and the folder itself once it is empty.
pub fn cleanup(app: &tauri::AppHandle) {
    let mut roots = vec![];
    if let Ok(r) = root(app) {
        roots.push(r);
    }
    // Linux before this version kept them in the cache folder too.
    if let Ok(r) = cache_root(app) {
        if !roots.contains(&r) {
            roots.push(r);
        }
    }
    for r in roots {
        clean_root(&r);
    }
}

fn clean_root(r: &Path) {
    let Ok(entries) = fs::read_dir(r) else { return };
    let now = SystemTime::now();
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .map(|t| now.duration_since(t).unwrap_or_default() > KEEP_FOR)
            .unwrap_or(true);
        // Only our own folders (16 hex characters); never touch anything the user put there.
        let ours = e.file_name().to_str().is_some_and(|n| n.len() == 16 && n.bytes().all(|b| b.is_ascii_hexdigit()));
        if old && ours && e.path().is_dir() {
            let _ = fs::remove_dir_all(e.path());
        }
    }
    let _ = fs::remove_dir(r); // only succeeds when empty
    // ~/Downloads/PDFee Desktop goes too once nothing else is in it.
    if let Some(parent) = r.parent().filter(|p| p.ends_with("PDFee Desktop")) {
        let _ = fs::remove_dir(parent);
    }
}

/// A new folder of our own for one share (16 random hex characters, see `clean_root`).
fn new_share_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    cleanup(app);
    let r = root(app)?;
    private_dir(&r)?;
    let mut id = [0u8; 8];
    getrandom::fill(&mut id).map_err(|e| e.to_string())?;
    let dir = r.join(id.iter().map(|b| format!("{b:02x}")).collect::<String>());
    private_dir(&dir)?;
    Ok(dir)
}

/// Write the PDF for sharing and return its path. Each share gets its own folder, so the
/// file keeps the document's own name (that is what the receiver sees).
pub fn prepare(app: &tauri::AppHandle, name: &str, pdf: &[u8]) -> Result<String, String> {
    let path = new_share_dir(app)?.join(clean_name(name));
    crate::drafts::write(&path, pdf)?;
    Ok(path.to_string_lossy().to_string())
}

/// Write one page picture (PNG/JPEG) for "Salin sebagai gambar" and return its path.
/// The first picture of a copy gets a new folder; the next ones pass `dir` (that folder,
/// which must be one `new_share_dir` made) so all pages of one copy sit together.
pub fn prepare_image(app: &tauri::AppHandle, dir: Option<&str>, stem: &str, data: &[u8]) -> Result<String, String> {
    let ext = if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "jpg"
    } else {
        return Err("data gambar tidak valid".into());
    };
    let dir = match dir {
        None => new_share_dir(app)?,
        Some(d) => {
            let d = fs::canonicalize(d).map_err(|_| "folder bagikan tidak ditemukan".to_string())?;
            let r = fs::canonicalize(root(app)?).map_err(|e| e.to_string())?;
            let ours = d.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.len() == 16 && n.bytes().all(|b| b.is_ascii_hexdigit()));
            if d.parent() != Some(r.as_path()) || !ours || !d.is_dir() {
                return Err("folder bagikan tidak valid".into());
            }
            d
        }
    };
    let path = dir.join(format!("{}.{ext}", safe_stem(stem)));
    crate::drafts::write(&path, data)?;
    Ok(path.to_string_lossy().to_string())
}

/// Only paths that `prepare` made may be shared, copied or dragged.
pub fn check(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    let p = fs::canonicalize(path).map_err(|_| "file bagikan tidak ditemukan, coba lagi".to_string())?;
    let r = fs::canonicalize(root(app)?).map_err(|e| e.to_string())?;
    if !p.starts_with(&r) || !p.is_file() {
        return Err("file bagikan tidak valid".into());
    }
    Ok(p)
}

// ---------------------------------------------------------------------------
// What this computer supports
// ---------------------------------------------------------------------------
#[derive(serde::Serialize)]
pub struct Caps {
    /// System share window (Windows 10+/macOS).
    pub native: bool,
    /// An email app that can take an attachment (Linux; elsewhere the share window has Mail).
    pub email: bool,
}

pub fn caps() -> Caps {
    Caps { native: cfg!(any(target_os = "windows", target_os = "macos")), email: email_app().is_some() }
}

/// The default mail app, if it is one that `xdg-email --attach` really attaches files to.
/// (A browser/webmail handler would silently drop the attachment, so it is not offered.)
#[cfg(target_os = "linux")]
fn email_app() -> Option<String> {
    let out = std::process::Command::new("xdg-mime")
        .args(["query", "default", "x-scheme-handler/mailto"])
        .output()
        .ok()?;
    let desktop = String::from_utf8_lossy(&out.stdout).trim().to_lowercase();
    let known = ["thunderbird", "evolution", "kmail", "kontact", "icedove"];
    if known.iter().any(|k| desktop.contains(k)) && which("xdg-email") {
        Some(desktop)
    } else {
        None
    }
}

#[cfg(not(target_os = "linux"))]
fn email_app() -> Option<String> {
    None
}

#[cfg(target_os = "linux")]
fn which(cmd: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|d| d.join(cmd).is_file()))
        .unwrap_or(false)
}

/// Open the email app with a new message that already has the PDF attached.
#[cfg(target_os = "linux")]
pub fn email(path: &Path) -> Result<(), String> {
    email_app().ok_or("aplikasi email tidak ditemukan")?;
    let subject = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    std::process::Command::new("xdg-email")
        .arg("--subject")
        .arg(subject)
        .arg("--attach")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "linux"))]
pub fn email(_path: &Path) -> Result<(), String> {
    Err("tidak didukung".into())
}

// ---------------------------------------------------------------------------
// Copy the file to the clipboard
// ---------------------------------------------------------------------------
/// Linux: through GTK, like a file manager does, so pasting works on Wayland and X11 in
/// Telegram, file managers, browsers (Gmail, WhatsApp Web), …
#[cfg(target_os = "linux")]
pub fn copy_files(app: &tauri::AppHandle, paths: Vec<PathBuf>) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(gtk_copy_files(&paths));
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}

/// Put a picture (PNG bytes) on the clipboard as image data, like a screenshot, so it can be
/// pasted into chats, Word, Google Docs, image editors… Linux: GTK, on the main thread.
#[cfg(target_os = "linux")]
pub fn copy_image(app: &tauri::AppHandle, png: Vec<u8>) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let r = (|| {
            use gtk::gdk_pixbuf::prelude::*;
            let loader = gtk::gdk_pixbuf::PixbufLoader::new();
            loader.write(&png).map_err(|e| e.to_string())?;
            loader.close().map_err(|e| e.to_string())?;
            let pixbuf = loader.pixbuf().ok_or("gambar tidak bisa dibaca")?;
            let clip = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
            clip.set_image(&pixbuf);
            // Let a clipboard manager keep it after PDFee is closed.
            use gtk::glib::translate::ToGlibPtr;
            unsafe { gtk::ffi::gtk_clipboard_set_can_store(clip.to_glib_none().0, std::ptr::null(), 0) };
            Ok::<(), String>(())
        })();
        let _ = tx.send(r);
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}

/// Put files on the GTK clipboard. Must run on the GTK main thread.
#[cfg(target_os = "linux")]
pub fn gtk_copy_files(paths: &[PathBuf]) -> Result<(), String> {
    use gtk::{TargetEntry, TargetFlags};
    let uris = paths
        .iter()
        .map(|p| gtk::glib::filename_to_uri(p, None).map(|u| u.to_string()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let clip = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
    let targets = [
        TargetEntry::new("x-special/gnome-copied-files", TargetFlags::empty(), 0),
        TargetEntry::new("text/uri-list", TargetFlags::empty(), 1),
    ];
    let ok = clip.set_with_data(&targets, move |_, sel, info| {
        let data = if info == 0 {
            format!("copy\n{}", uris.join("\n"))
        } else {
            uris.iter().map(|u| format!("{u}\r\n")).collect()
        };
        sel.set(&sel.target(), 8, data.as_bytes());
    });
    if !ok {
        return Err("clipboard tidak bisa dipakai".into());
    }
    // Let a clipboard manager keep it after PDFee is closed (not wrapped by gtk-rs).
    use gtk::glib::translate::ToGlibPtr;
    unsafe { gtk::ffi::gtk_clipboard_set_can_store(clip.to_glib_none().0, std::ptr::null(), 0) };
    Ok(())
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub fn copy_files(_app: &tauri::AppHandle, paths: Vec<PathBuf>) -> Result<(), String> {
    use clipboard_rs::{Clipboard, ClipboardContext};
    let ctx = ClipboardContext::new().map_err(|e| e.to_string())?;
    ctx.set_files(paths.iter().map(|p| p.to_string_lossy().to_string()).collect()).map_err(|e| e.to_string())
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub fn copy_image(_app: &tauri::AppHandle, png: Vec<u8>) -> Result<(), String> {
    use clipboard_rs::common::RustImage;
    use clipboard_rs::{Clipboard, ClipboardContext, RustImageData};
    let ctx = ClipboardContext::new().map_err(|e| e.to_string())?;
    let img = RustImageData::from_bytes(&png).map_err(|e| e.to_string())?;
    ctx.set_image(img).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Read the clipboard (paste into PDFee)
// ---------------------------------------------------------------------------
/// What was copied, as [kind][data]: 0 nothing, 1 text (UTF-8), 2 picture (PNG),
/// 3 files (paths, one per line). Copied files win, then text, then a picture: copying text in
/// Word/LibreOffice also puts a picture of it on the clipboard, and that text is what was meant.
/// A picture still wins over text that is only a link (browsers' "Copy image").
fn clip_result(files: Vec<String>, text: Option<String>, image: impl FnOnce() -> Option<Vec<u8>>) -> Vec<u8> {
    let mut out = Vec::new();
    if !files.is_empty() {
        out.push(3);
        out.extend_from_slice(files.join("\n").as_bytes());
        return out;
    }
    let text = text.filter(|t| !t.trim().is_empty());
    let is_link = text.as_deref().is_some_and(|t| {
        let t = t.trim();
        !t.contains(char::is_whitespace) && (t.starts_with("http://") || t.starts_with("https://") || t.starts_with("data:"))
    });
    if let Some(t) = &text {
        if !is_link {
            out.push(1);
            out.extend_from_slice(t.as_bytes());
            return out;
        }
    }
    if let Some(png) = image() {
        out.push(2);
        out.extend_from_slice(&png);
        return out;
    }
    if let Some(t) = text {
        out.push(1);
        out.extend_from_slice(t.as_bytes());
        return out;
    }
    vec![0]
}

/// Linux: GTK clipboard (Wayland and X11), on the main thread.
#[cfg(target_os = "linux")]
pub fn read_clipboard(app: &tauri::AppHandle) -> Result<Vec<u8>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let clip = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        let files = clip
            .wait_for_uris()
            .iter()
            .filter_map(|u| gtk::glib::filename_from_uri(u).ok())
            .map(|(p, _)| p.to_string_lossy().to_string())
            .collect();
        let text = clip.wait_for_text().map(|t| t.to_string());
        let out = clip_result(files, text, || {
            clip.wait_for_image().and_then(|pb| pb.save_to_bufferv("png", &[]).ok())
        });
        let _ = tx.send(out);
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub fn read_clipboard(_app: &tauri::AppHandle) -> Result<Vec<u8>, String> {
    use clipboard_rs::common::RustImage;
    use clipboard_rs::{Clipboard, ClipboardContext, ContentFormat};
    let ctx = ClipboardContext::new().map_err(|e| e.to_string())?;
    let files = if ctx.has(ContentFormat::Files) { ctx.get_files().unwrap_or_default() } else { Vec::new() };
    let text = if ctx.has(ContentFormat::Text) { ctx.get_text().ok() } else { None };
    Ok(clip_result(files, text, || {
        if !ctx.has(ContentFormat::Image) {
            return None;
        }
        let img = ctx.get_image().ok()?;
        img.to_png().ok().map(|b| b.get_bytes().to_vec())
    }))
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
pub fn read_clipboard(_app: &tauri::AppHandle) -> Result<Vec<u8>, String> {
    Ok(vec![0])
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
pub fn copy_files(_app: &tauri::AppHandle, _paths: Vec<PathBuf>) -> Result<(), String> {
    Err("tidak didukung".into())
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
pub fn copy_image(_app: &tauri::AppHandle, _png: Vec<u8>) -> Result<(), String> {
    Err("tidak didukung".into())
}

// ---------------------------------------------------------------------------
// Drag the file out of PDFee
// ---------------------------------------------------------------------------
/// Start an OS drag of the file. Called while the mouse button is held down on the
/// "Seret" item; the user then drops it on Telegram, a Gmail window, the desktop, …
pub fn drag(window: tauri::Window, path: PathBuf) -> Result<(), String> {
    const ICON: &[u8] = include_bytes!("../icons/64x64.png");
    let app = window.app_handle().clone();
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        #[cfg(target_os = "linux")]
        let target = window.gtk_window();
        #[cfg(not(target_os = "linux"))]
        let target = tauri::Result::Ok(window.clone());
        let r = match target {
            Ok(w) => drag::start_drag(
                &w,
                drag::DragItem::Files(vec![path]),
                drag::Image::Raw(ICON.to_vec()),
                |_, _| {},
                drag::Options::default(),
            )
            .map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };
        let _ = tx.send(r);
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::clean_name;

    #[test]
    fn names_are_safe_and_keep_the_document_name() {
        assert_eq!(clean_name("Surat Kontrak.pdf"), "Surat Kontrak.pdf");
        assert_eq!(clean_name("laporan"), "laporan.pdf");
        assert_eq!(clean_name("SCAN.PDF"), "SCAN.pdf");
        assert_eq!(clean_name("../../etc/passwd"), "passwd.pdf");
        assert_eq!(clean_name("a:b*c?.pdf"), "a_b_c_.pdf");
        assert_eq!(clean_name(".hidden.pdf"), "hidden.pdf");
        assert_eq!(clean_name(""), "dokumen.pdf");
        assert_eq!(clean_name("..."), "dokumen.pdf");
        assert_eq!(clean_name(&"x".repeat(300)).chars().count(), 124);
    }
}
