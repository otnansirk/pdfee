//! Custom stamps ("Stempel saya"): the office's own stamp, uploaded once and reused.
//! Kept as files in PDFee's data folder on this computer (`<data>/stamps`), readable only
//! by the current user: `<id>.png` (the cleaned-up stamp) and `<id>.json` (name, opacity).

use std::fs;
use std::path::PathBuf;
use tauri::Manager;

/// More than enough for one office; keeps the stamp menu tidy.
pub const MAX_STAMPS: usize = 20;

fn dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let d = app.path().app_data_dir().map_err(|e| e.to_string())?.join("stamps");
    if !d.is_dir() {
        fs::create_dir_all(&d).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&d, fs::Permissions::from_mode(0o700));
        }
    }
    Ok(d)
}

/// Ids are made by the app; reject anything else so a value can't point outside the folder.
fn file(app: &tauri::AppHandle, id: &str, ext: &str) -> Result<PathBuf, String> {
    if id.is_empty() || id.len() > 40 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("id stempel tidak valid".into());
    }
    Ok(dir(app)?.join(format!("{id}.{ext}")))
}

pub fn save(app: &tauri::AppHandle, id: &str, meta: &str, png: &[u8]) -> Result<(), String> {
    if !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("gambar stempel harus PNG".into());
    }
    serde_json::from_str::<serde_json::Value>(meta).map_err(|_| "data stempel tidak valid".to_string())?;
    let png_path = file(app, id, "png")?;
    if !png_path.exists() && list(app)?.len() >= MAX_STAMPS {
        return Err(format!("maksimal {MAX_STAMPS} stempel, hapus salah satu dulu"));
    }
    crate::drafts::write(&png_path, png)?;
    crate::drafts::write(&file(app, id, "json")?, meta.as_bytes())
}

pub fn read(app: &tauri::AppHandle, id: &str) -> Result<Vec<u8>, String> {
    fs::read(file(app, id, "png")?).map_err(|_| "stempel tidak ditemukan".into())
}

pub fn remove(app: &tauri::AppHandle, id: &str) -> Result<(), String> {
    for ext in ["png", "json"] {
        let p = file(app, id, ext)?;
        if p.exists() {
            fs::remove_file(p).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Every stamp's meta JSON (with its id), oldest first so new ones appear at the end.
pub fn list(app: &tauri::AppHandle) -> Result<Vec<String>, String> {
    let d = dir(app)?;
    let mut out: Vec<(std::time::SystemTime, String)> = fs::read_dir(&d)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let id = name.strip_suffix(".json")?.to_string();
            if !d.join(format!("{id}.png")).is_file() {
                return None;
            }
            let mut meta: serde_json::Value = serde_json::from_slice(&fs::read(e.path()).ok()?).ok()?;
            meta.as_object_mut()?.insert("id".into(), id.into());
            let created = e.metadata().and_then(|m| m.created().or(m.modified())).ok()?;
            Some((created, meta.to_string()))
        })
        .collect();
    out.sort_by_key(|(t, _)| *t);
    Ok(out.into_iter().map(|(_, m)| m).collect())
}
