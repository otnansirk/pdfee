pub mod compress;
pub mod drafts;
pub mod redact;
pub mod share;
pub mod stamps;

use std::fs;
use std::path::{Path, PathBuf};
use tauri::ipc::{InvokeBody, Request, Response};

fn is_pdf(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false)
}

/// Decode a percent-encoded (encodeURIComponent) header value.
fn percent_decode(s: &str) -> Result<String, String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).map_err(|e| e.to_string())?;
            out.push(u8::from_str_radix(hex, 16).map_err(|e| e.to_string())?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|e| e.to_string())
}

fn header(request: &Request<'_>, name: &str) -> Result<String, String> {
    let raw = request
        .headers()
        .get(name)
        .ok_or(format!("header {name} tidak ada"))?
        .to_str()
        .map_err(|e| e.to_string())?;
    percent_decode(raw)
}

fn body<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
    match request.body() {
        InvokeBody::Raw(data) => Ok(data),
        _ => Err("data PDF tidak valid".into()),
    }
}

/// Read a local PDF the user picked or dropped. Local paths only; this app has no network access.
#[tauri::command]
fn read_file(path: String) -> Result<Response, String> {
    let p = PathBuf::from(&path);
    if !is_pdf(&p) {
        return Err("Hanya file .pdf yang bisa dibuka".into());
    }
    if !p.is_file() {
        return Err(format!("File tidak ditemukan: {path}"));
    }
    fs::read(&p).map(Response::new).map_err(|e| e.to_string())
}

/// Make a PDF editable: decrypt it if it is password protected.
/// Body: PDF bytes. Header `x-password` (optional).
/// Response: [1 byte: 0 = unchanged, 1 = decrypted][PDF bytes].
/// Errors: "NEED_PASSWORD", "WRONG_PASSWORD".
#[tauri::command]
fn prepare_pdf(request: Request<'_>) -> Result<Response, String> {
    let pdf = body(&request)?;
    let password = header(&request, "x-password").unwrap_or_default();
    let mut out = Vec::with_capacity(pdf.len() + 1);
    match redact::decrypt(pdf, &password)? {
        None => {
            out.push(0);
            out.extend_from_slice(pdf);
        }
        Some(bytes) => {
            out.push(1);
            out.extend_from_slice(&bytes);
        }
    }
    Ok(Response::new(out))
}

/// Permanently remove text/image content under rectangles (see redact.rs).
/// Body: PDF bytes. Header `x-targets`: JSON list of targets.
/// Response: [u32 LE length][JSON report][new PDF bytes].
#[tauri::command]
fn redact_pdf(request: Request<'_>) -> Result<Response, String> {
    let targets: Vec<redact::Target> =
        serde_json::from_str(&header(&request, "x-targets")?).map_err(|e| e.to_string())?;
    let (bytes, report) = redact::redact(body(&request)?, &targets)?;
    let json = serde_json::to_vec(&report).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(4 + json.len() + bytes.len());
    out.extend_from_slice(&(json.len() as u32).to_le_bytes());
    out.extend_from_slice(&json);
    out.extend_from_slice(&bytes);
    Ok(Response::new(out))
}

/// Make the PDF smaller (see compress.rs). Runs off the UI thread: big files take a moment.
/// Body: PDF bytes. Header `x-level`: 0 ringan, 1 sedang, 2 kuat.
/// Response: [u32 LE length][JSON report][new PDF bytes].
#[tauri::command]
async fn compress_pdf(request: Request<'_>) -> Result<Response, String> {
    let level: u8 = header(&request, "x-level")?.parse().map_err(|_| "level tidak valid".to_string())?;
    let pdf = body(&request)?.to_vec();
    let (bytes, report) = tauri::async_runtime::spawn_blocking(move || compress::compress(&pdf, level))
        .await
        .map_err(|e| e.to_string())??;
    let json = serde_json::to_vec(&report).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(4 + json.len() + bytes.len());
    out.extend_from_slice(&(json.len() as u32).to_le_bytes());
    out.extend_from_slice(&json);
    out.extend_from_slice(&bytes);
    Ok(Response::new(out))
}

/// Clean up and write the edited PDF to the path in the `x-path` header.
/// Deleted pages and anything only they used are dropped first, so they can't be recovered.
/// Writes a temp file, then renames, so a crash never leaves a half-written PDF.
#[tauri::command]
fn write_file(request: Request<'_>) -> Result<(), String> {
    let target = PathBuf::from(header(&request, "x-path")?);
    if !is_pdf(&target) {
        return Err("Hanya bisa menyimpan file .pdf".into());
    }
    let data = body(&request)?;
    if !data.starts_with(b"%PDF-") {
        return Err("data bukan PDF".into());
    }
    // Output of compress_pdf is already cleaned and packed; finalizing again would unpack it.
    let packed = header(&request, "x-packed").map(|v| v == "1").unwrap_or(false);
    let clean = if packed { data.to_vec() } else { redact::finalize(data)? };
    let tmp = target.with_extension("pdf.part");
    fs::write(&tmp, clean).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Write one page exported as a picture ("Simpan sebagai gambar") to the `x-path` header.
/// Only .png/.jpg files whose bytes really are PNG/JPEG; temp file + rename like `write_file`.
#[tauri::command]
fn write_image(request: Request<'_>) -> Result<(), String> {
    let target = PathBuf::from(header(&request, "x-path")?);
    let ext = target.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let data = body(&request)?;
    let ok = match ext.as_str() {
        "png" => data.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => data.starts_with(&[0xFF, 0xD8, 0xFF]),
        _ => return Err("Hanya bisa menyimpan gambar .png atau .jpg".into()),
    };
    if !ok {
        return Err("data gambar tidak valid".into());
    }
    let tmp = target.with_extension(format!("{ext}.part"));
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Save one part of a draft. Headers `x-id` and `x-kind` (meta | state | pdf); body = data.
#[tauri::command]
async fn draft_write(app: tauri::AppHandle, request: Request<'_>) -> Result<(), String> {
    let path = drafts::file(&app, &header(&request, "x-id")?, &header(&request, "x-kind")?)?;
    let data = body(&request)?.to_vec();
    tauri::async_runtime::spawn_blocking(move || drafts::write(&path, &data))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn draft_read(app: tauri::AppHandle, id: String, kind: String) -> Result<Response, String> {
    let path = drafts::file(&app, &id, &kind)?;
    let data = tauri::async_runtime::spawn_blocking(move || fs::read(path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "draft tidak ditemukan".to_string())?;
    Ok(Response::new(data))
}

#[tauri::command]
fn draft_list(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    drafts::list(&app)
}

#[tauri::command]
fn draft_delete(app: tauri::AppHandle, id: String) -> Result<(), String> {
    drafts::remove(&app, &id)
}

/// Lock with a password (see redact::protect). Body: PDF. Headers `x-password`, `x-perms`
/// ("print,copy" or a subset). Response: the encrypted PDF (write it with `x-packed: 1`).
#[tauri::command]
async fn protect_pdf(request: Request<'_>) -> Result<Response, String> {
    let password = header(&request, "x-password")?;
    let perms = header(&request, "x-perms").unwrap_or_default();
    let pdf = body(&request)?.to_vec();
    let out = tauri::async_runtime::spawn_blocking(move || {
        redact::protect(&pdf, &password, perms.contains("print"), perms.contains("copy"))
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(Response::new(out))
}

const IMAGE_EXT: [&str; 3] = ["jpg", "jpeg", "png"];

/// Read a JPG/PNG the user picked (for "Gambar ke PDF").
#[tauri::command]
fn read_image(path: String) -> Result<Response, String> {
    let p = PathBuf::from(&path);
    let ok = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| IMAGE_EXT.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false);
    if !ok {
        return Err("Hanya gambar JPG atau PNG".into());
    }
    if fs::metadata(&p).map(|m| m.len()).unwrap_or(0) > 80 * 1024 * 1024 {
        return Err("Gambar terlalu besar (maks. 80 MB)".into());
    }
    fs::read(&p).map(Response::new).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Custom stamps (Stempel saya), see stamps.rs
// ---------------------------------------------------------------------------
/// Headers `x-id` and `x-meta` (percent-encoded JSON); body = the stamp as PNG.
#[tauri::command]
fn stamp_save(app: tauri::AppHandle, request: Request<'_>) -> Result<(), String> {
    stamps::save(&app, &header(&request, "x-id")?, &header(&request, "x-meta")?, body(&request)?)
}

#[tauri::command]
fn stamp_list(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    stamps::list(&app)
}

#[tauri::command]
fn stamp_read(app: tauri::AppHandle, id: String) -> Result<Response, String> {
    stamps::read(&app, &id).map(Response::new)
}

#[tauri::command]
fn stamp_delete(app: tauri::AppHandle, id: String) -> Result<(), String> {
    stamps::remove(&app, &id)
}

// ---------------------------------------------------------------------------
// Share (Bagikan), see share.rs
// ---------------------------------------------------------------------------
/// Write the edited PDF for sharing (header `x-name`: document name; body: PDF).
/// Returns the path of the copy in PDFee's cache folder.
#[tauri::command]
async fn share_prepare(app: tauri::AppHandle, request: Request<'_>) -> Result<String, String> {
    let name = header(&request, "x-name")?;
    let data = body(&request)?;
    if !data.starts_with(b"%PDF-") {
        return Err("data bukan PDF".into());
    }
    let data = data.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let clean = redact::finalize(&data)?;
        share::prepare(&app, &name, &clean)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn share_caps() -> share::Caps {
    share::caps()
}

#[tauri::command]
async fn share_copy(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let p = share::check(&app, &path)?;
    tauri::async_runtime::spawn_blocking(move || share::copy_files(&app, vec![p])).await.map_err(|e| e.to_string())?
}

/// "Salin sebagai gambar", several pages: write one page picture for sharing.
/// Body: PNG/JPEG bytes. Headers `x-name` (file name without extension), `x-dir` (optional:
/// the folder the first picture of this copy went to). Returns the picture's path.
#[tauri::command]
async fn share_prepare_image(app: tauri::AppHandle, request: Request<'_>) -> Result<String, String> {
    let name = header(&request, "x-name")?;
    let dir = header(&request, "x-dir").ok();
    let data = body(&request)?.to_vec();
    tauri::async_runtime::spawn_blocking(move || share::prepare_image(&app, dir.as_deref(), &name, &data))
        .await
        .map_err(|e| e.to_string())?
}

/// Copy several shared files (the page pictures) to the clipboard at once.
#[tauri::command]
async fn share_copy_files(app: tauri::AppHandle, paths: Vec<String>) -> Result<(), String> {
    let ps = paths.iter().map(|p| share::check(&app, p)).collect::<Result<Vec<_>, _>>()?;
    tauri::async_runtime::spawn_blocking(move || share::copy_files(&app, ps)).await.map_err(|e| e.to_string())?
}

/// "Salin sebagai gambar", one page: put the picture on the clipboard as image data.
/// Body: PNG bytes.
#[tauri::command]
async fn copy_image(app: tauri::AppHandle, request: Request<'_>) -> Result<(), String> {
    let png = body(&request)?.to_vec();
    if !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("data gambar tidak valid".into());
    }
    tauri::async_runtime::spawn_blocking(move || share::copy_image(&app, png)).await.map_err(|e| e.to_string())?
}

/// Paste into PDFee: what is on the clipboard (see share::read_clipboard for the format).
#[tauri::command]
async fn read_clipboard(app: tauri::AppHandle) -> Result<Response, String> {
    let out = tauri::async_runtime::spawn_blocking(move || share::read_clipboard(&app)).await.map_err(|e| e.to_string())??;
    Ok(Response::new(out))
}

#[tauri::command]
async fn share_drag(app: tauri::AppHandle, window: tauri::Window, path: String) -> Result<(), String> {
    let p = share::check(&app, &path)?;
    tauri::async_runtime::spawn_blocking(move || share::drag(window, p)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn share_email(app: tauri::AppHandle, path: String) -> Result<(), String> {
    share::email(&share::check(&app, &path)?)
}

/// Where saving starts on every system: Downloads/PDFee Desktop (made if missing).
#[tauri::command]
fn save_dir(app: tauri::AppHandle) -> Result<String, String> {
    use tauri::Manager;
    let d = app.path().download_dir().map_err(|e| e.to_string())?.join("PDFee Desktop");
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d.to_string_lossy().to_string())
}

/// Make a new folder `name` inside the save folder (Downloads/PDFee Desktop) for pages saved as
/// pictures. Never reuses one: if the name is taken it becomes "name (2)", "name (3)"…,
/// so nothing already there is overwritten. Returns the folder's path.
#[tauri::command]
fn new_save_folder(app: tauri::AppHandle, name: String) -> Result<String, String> {
    let parent = PathBuf::from(save_dir(app)?);
    let clean: String = name
        .chars()
        .map(|c| if c.is_control() || r#"/\:*?"<>|"#.contains(c) { '_' } else { c })
        .collect();
    let clean = clean.trim().trim_end_matches('.').to_string();
    let base = if clean.is_empty() { "gambar".to_string() } else { clean };
    for i in 1..1000 {
        let dir = parent.join(if i == 1 { base.clone() } else { format!("{base} ({i})") });
        match fs::create_dir(&dir) {
            Ok(()) => return Ok(dir.to_string_lossy().to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("Tidak bisa membuat folder baru".into())
}

/// Which of these paths already exist (to ask before overwriting split files).
#[tauri::command]
fn existing_paths(paths: Vec<String>) -> Vec<String> {
    paths.into_iter().filter(|p| Path::new(p).exists()).collect()
}

/// PDF paths passed on the command line ("Open with PDFee" from the file manager).
/// Linux and Windows pass them as program arguments; macOS sends them as an "open files"
/// event instead (see `run`), which may arrive before the page is ready, so those wait here.
#[tauri::command]
fn initial_files(opened: tauri::State<'_, OpenedFiles>) -> Vec<String> {
    let mut files: Vec<String> = std::env::args()
        .skip(1)
        .map(|a| a.strip_prefix("file://").map(|p| percent_decode(p).unwrap_or(p.to_string())).unwrap_or(a))
        .filter(|a| {
            let p = Path::new(a);
            is_pdf(p) && p.is_file()
        })
        .collect();
    files.extend(opened_files(opened));
    files
}

/// Files macOS asked us to open while the app was already running (Finder: Open With).
#[derive(Default)]
struct OpenedFiles(std::sync::Mutex<Vec<String>>);

#[tauri::command]
fn opened_files(opened: tauri::State<'_, OpenedFiles>) -> Vec<String> {
    opened.0.lock().map(|mut v| std::mem::take(&mut *v)).unwrap_or_default()
}

/// The app used to be called DocsEditor: move its data folder (saved signatures live in the
/// webview's local storage there) to the new name, once.
#[cfg(target_os = "linux")]
fn migrate_old_data() {
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")));
    if let Some(base) = base {
        let (old, new) = (base.join("id.local.docseditor"), base.join("id.local.pdfee"));
        if old.is_dir() && !new.exists() {
            let _ = fs::rename(old, new);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    migrate_old_data();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_sharekit::init())
        .setup(|app| {
            // Shared copies older than 24 hours are removed (see share.rs).
            let handle = app.handle().clone();
            std::thread::spawn(move || share::cleanup(&handle));
            Ok(())
        })
        .manage(OpenedFiles::default())
        .invoke_handler(tauri::generate_handler![
            read_file, read_clipboard, prepare_pdf, redact_pdf, compress_pdf, write_file, write_image, initial_files, opened_files,
            draft_write, draft_read, draft_list, draft_delete, protect_pdf, read_image, existing_paths,
            share_prepare, share_caps, share_copy, share_prepare_image, share_copy_files, copy_image, share_drag, share_email,
            stamp_save, stamp_list, stamp_read, stamp_delete, save_dir, new_save_folder
        ])
        .build(tauri::generate_context!())
        .expect("error while running PDFee");
    app.run(|_app, _event| {
        // macOS: Finder "Open With" / double-click delivers the files as an event.
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = _event {
            use tauri::{Emitter, Manager};
            let paths: Vec<String> = urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .filter(|p| is_pdf(p))
                .map(|p| p.to_string_lossy().to_string())
                .collect();
            if !paths.is_empty() {
                if let Ok(mut v) = _app.state::<OpenedFiles>().0.lock() {
                    v.extend(paths);
                }
                let _ = _app.emit("files-opened", ());
            }
        }
    });
}
