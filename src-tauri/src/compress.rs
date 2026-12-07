//! Make a PDF smaller, fully offline.
//!
//! 1. Images are scaled down to what is actually needed for the size they are drawn at on
//!    the page (e.g. a 4000 px phone photo shown 10 cm wide needs ~600 px at 150 dpi) and
//!    re-encoded as JPEG. Graphics with few colours (logos, scans of text, screenshots) stay
//!    lossless so they don't get JPEG smudges.
//! 2. Deleted pages, unused objects, page thumbnails and editor leftovers are dropped.
//! 3. All streams are Flate-compressed and small objects are packed into object streams.
//!
//! A recompressed image is only kept when it is clearly smaller than the original.

use crate::redact::{drop_dead_pages, mul, nums, page_resources, resolve, sub_dict, IDENTITY, M};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GrayImage, ImageFormat, RgbImage};
use lopdf::content::Content;
use lopdf::{Dictionary, Document, Object, ObjectId, SaveOptions, Stream};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy)]
struct Level {
    /// resolution images are scaled down to (at the size they are drawn)
    dpi: f64,
    /// JPEG quality 1–100
    quality: u8,
}

fn level(n: u8) -> Level {
    match n {
        0 => Level { dpi: 220.0, quality: 85 }, // ringan: barely visible
        1 => Level { dpi: 150.0, quality: 72 }, // sedang: fine on screen and for normal printing
        _ => Level { dpi: 100.0, quality: 55 }, // kuat: smallest, for sending by chat/e-mail
    }
}

#[derive(Serialize, Default)]
pub struct Report {
    pub before: usize,
    pub after: usize,
    pub images: usize,
    pub images_compressed: usize,
}

// ---------------------------------------------------------------------------
// Where are images drawn, and how big?
// ---------------------------------------------------------------------------
/// Largest drawn size (width, height in points) of every image XObject.
fn image_placements(doc: &Document) -> HashMap<ObjectId, (f64, f64)> {
    let mut sizes = HashMap::new();
    for page_id in doc.get_pages().values() {
        let res = page_resources(doc, *page_id);
        let Ok(content) = Content::decode(&doc.get_page_content(*page_id)) else { continue };
        let mut seen = HashSet::new();
        walk(doc, &content, &res, IDENTITY, &mut sizes, &mut seen, 0);
    }
    sizes
}

fn walk(
    doc: &Document,
    content: &Content,
    res: &Dictionary,
    base: M,
    sizes: &mut HashMap<ObjectId, (f64, f64)>,
    seen: &mut HashSet<(ObjectId, [i64; 4])>,
    depth: u8,
) {
    if depth > 8 {
        return;
    }
    let xobjects = sub_dict(doc, res, b"XObject");
    let mut stack: Vec<M> = Vec::new();
    let mut ctm = base;
    for op in &content.operations {
        match op.operator.as_str() {
            "q" => stack.push(ctm),
            "Q" => ctm = stack.pop().unwrap_or(base),
            "cm" => {
                let n = nums(op);
                if n.len() == 6 {
                    ctm = mul(&[n[0], n[1], n[2], n[3], n[4], n[5]], &ctm);
                }
            }
            "Do" => {
                let Some(name) = op.operands.first().and_then(|o| o.as_name().ok()) else { continue };
                let Ok(Object::Reference(id)) = xobjects.get(name) else { continue };
                let Ok(stream) = doc.get_object(*id).and_then(|o| o.as_stream()) else { continue };
                match stream.dict.get(b"Subtype").and_then(|o| o.as_name()) {
                    Ok(b"Image") => {
                        let w = ctm[0].hypot(ctm[1]);
                        let h = ctm[2].hypot(ctm[3]);
                        let e = sizes.entry(*id).or_insert((0.0, 0.0));
                        e.0 = e.0.max(w);
                        e.1 = e.1.max(h);
                    }
                    Ok(b"Form") => {
                        // the same form drawn at the same scale only needs one visit
                        let key = (*id, [ctm[0], ctm[1], ctm[2], ctm[3]].map(|v| (v * 100.0) as i64));
                        if !seen.insert(key) {
                            continue;
                        }
                        let matrix = stream
                            .dict
                            .get(b"Matrix")
                            .ok()
                            .and_then(|o| o.as_array().ok())
                            .map(|a| a.iter().filter_map(|o| o.as_float_f64().ok()).collect::<Vec<_>>())
                            .filter(|v| v.len() == 6)
                            .map(|v| [v[0], v[1], v[2], v[3], v[4], v[5]])
                            .unwrap_or(IDENTITY);
                        let form_res = stream
                            .dict
                            .get(b"Resources")
                            .ok()
                            .and_then(|o| resolve(doc, o).as_dict().ok())
                            .cloned()
                            .unwrap_or_else(|| res.clone());
                        let data = if stream.dict.has(b"Filter") {
                            stream.decompressed_content().unwrap_or_default()
                        } else {
                            stream.content.clone()
                        };
                        if let Ok(inner) = Content::decode(&data) {
                            walk(doc, &inner, &form_res, mul(&matrix, &ctm), sizes, seen, depth + 1);
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Image recompression
// ---------------------------------------------------------------------------
fn filters(dict: &Dictionary) -> Vec<Vec<u8>> {
    match dict.get(b"Filter") {
        Ok(Object::Name(n)) => vec![n.clone()],
        Ok(Object::Array(a)) => a.iter().filter_map(|o| o.as_name().ok().map(|n| n.to_vec())).collect(),
        _ => vec![],
    }
}

/// Number of colour components when the colour space is one we can safely re-encode
/// (gray or RGB, including ICC-based); None for CMYK, Indexed, Lab, spot colours, …
fn components(doc: &Document, dict: &Dictionary) -> Option<usize> {
    match resolve(doc, dict.get(b"ColorSpace").ok()?) {
        Object::Name(n) if n == b"DeviceGray" => Some(1),
        Object::Name(n) if n == b"DeviceRGB" => Some(3),
        Object::Array(a) => match a.first().and_then(|o| o.as_name().ok())? {
            b"CalGray" => Some(1),
            b"CalRGB" => Some(3),
            b"ICCBased" => {
                let icc = resolve(doc, a.get(1)?).as_stream().ok()?;
                match icc.dict.get(b"N").and_then(|o| o.as_i64()).ok()? {
                    1 => Some(1),
                    3 => Some(3),
                    _ => None,
                }
            }
            _ => None,
        },
        _ => None,
    }
}

/// Few distinct colours → line art / text scan / screenshot: keep it lossless.
fn looks_like_graphics(img: &DynamicImage) -> bool {
    let (w, h) = (img.width() as usize, img.height() as usize);
    let step = ((w * h) / 20_000).max(1);
    let mut colors = HashSet::new();
    let bytes = img.as_bytes();
    let n = img.color().channel_count() as usize;
    let mut i = 0;
    while i < w * h {
        let px = &bytes[i * n..i * n + n];
        colors.insert(px.iter().fold(0u32, |a, &b| (a << 8) | (b as u32 & 0xF8)));
        if colors.len() > 48 {
            return false;
        }
        i += step;
    }
    true
}

/// Try to make one image smaller. Returns the new stream when it is worth it.
fn recompress(doc: &Document, stream: &Stream, drawn: Option<(f64, f64)>, lv: Level) -> Option<Stream> {
    let d = &stream.dict;
    let w = d.get(b"Width").and_then(|o| o.as_i64()).ok()? as u32;
    let h = d.get(b"Height").and_then(|o| o.as_i64()).ok()? as u32;
    let original = stream.content.len();
    if w < 32 || h < 32 || original < 8 * 1024 {
        return None;
    }
    // Masks, colour-key masks and decode arrays change how samples are read: leave those alone.
    if d.get(b"ImageMask").and_then(|o| o.as_bool()).unwrap_or(false)
        || d.has(b"Decode")
        || matches!(d.get(b"Mask"), Ok(Object::Array(_)))
        || d.get(b"BitsPerComponent").and_then(|o| o.as_i64()).unwrap_or(8) != 8
    {
        return None;
    }
    let ncomp = components(doc, d)?;
    let f = filters(d);

    let (img, was_jpeg): (DynamicImage, bool) = if f.len() == 1 && f[0] == b"DCTDecode" {
        let img = image::load_from_memory_with_format(&stream.content, ImageFormat::Jpeg).ok()?;
        if img.color().channel_count() as usize != ncomp || (img.width(), img.height()) != (w, h) {
            return None; // CMYK / odd JPEGs
        }
        (img, true)
    } else if f.iter().all(|x| x == b"FlateDecode") {
        let data = if f.is_empty() { stream.content.clone() } else { stream.decompressed_content().ok()? };
        let need = (w * h) as usize * ncomp;
        if data.len() < need {
            return None;
        }
        let data = data[..need].to_vec();
        let img = if ncomp == 1 {
            DynamicImage::ImageLuma8(GrayImage::from_raw(w, h, data)?)
        } else {
            DynamicImage::ImageRgb8(RgbImage::from_raw(w, h, data)?)
        };
        (img, false)
    } else {
        return None; // JBIG2, CCITT, JPEG 2000, …: leave untouched
    };

    // Decide before scaling: resampling adds in-between colours to sharp edges.
    let graphics = !was_jpeg && looks_like_graphics(&img);

    // Scale down to the target resolution at the size it is drawn on the page.
    let mut img = img;
    if let Some((dw, dh)) = drawn {
        let need_w = (dw / 72.0 * lv.dpi).ceil();
        let need_h = (dh / 72.0 * lv.dpi).ceil();
        let scale = (need_w / w as f64).max(need_h / h as f64);
        if scale < 0.85 {
            let nw = ((w as f64 * scale).round() as u32).max(16);
            let nh = ((h as f64 * scale).round() as u32).max(16);
            img = img.resize_exact(nw, nh, FilterType::CatmullRom);
        }
    }
    let resized = (img.width(), img.height()) != (w, h);

    let mut out = Stream::new(d.clone(), vec![]);
    out.dict.set("Width", img.width() as i64);
    out.dict.set("Height", img.height() as i64);
    out.dict.remove(b"DecodeParms");
    out.dict.remove(b"Length");
    if graphics {
        if !resized {
            return None; // already lossless; Flate is applied to every stream anyway
        }
        out.dict.remove(b"Filter");
        out.set_content(img.as_bytes().to_vec());
        out.compress().ok()?;
    } else {
        let mut buf = Vec::new();
        JpegEncoder::new_with_quality(&mut buf, lv.quality).encode_image(&img).ok()?;
        out.dict.set("Filter", Object::Name(b"DCTDecode".to_vec()));
        out.set_content(buf);
    }
    (out.content.len() < original * 9 / 10).then_some(out)
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
/// `level`: 0 = ringan, 1 = sedang, 2 = kuat.
pub fn compress(pdf: &[u8], level_n: u8) -> Result<(Vec<u8>, Report), String> {
    let lv = level(level_n);
    let mut doc = Document::load_mem(pdf).map_err(|e| format!("PDF tidak bisa dibaca: {e}"))?;
    drop_dead_pages(&mut doc);
    let mut report = Report { before: pdf.len(), ..Default::default() };

    // Soft masks belong to another image; they are scaled with nothing, so leave them.
    let mut masks = HashSet::new();
    for o in doc.objects.values() {
        if let Ok(s) = o.as_stream() {
            if let Ok(Object::Reference(id)) = s.dict.get(b"SMask") {
                masks.insert(*id);
            }
        }
    }

    let placed = image_placements(&doc);
    let ids: Vec<ObjectId> = doc
        .objects
        .iter()
        .filter(|(id, o)| {
            !masks.contains(id)
                && o.as_stream().ok().and_then(|s| s.dict.get(b"Subtype").ok()).and_then(|t| t.as_name().ok())
                    == Some(b"Image")
        })
        .map(|(id, _)| *id)
        .collect();
    report.images = ids.len();

    // Decoding/encoding images is the slow part: spread it over the CPU cores.
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).min(8);
    let results: Vec<(ObjectId, Stream)> = {
        let doc = &doc;
        let placed = &placed;
        let chunks: Vec<&[ObjectId]> = ids.chunks(ids.len().div_ceil(threads).max(1)).collect();
        std::thread::scope(|scope| {
            let handles: Vec<_> = chunks
                .into_iter()
                .map(|chunk| {
                    scope.spawn(move || {
                        chunk
                            .iter()
                            .filter_map(|id| {
                                let s = doc.get_object(*id).ok()?.as_stream().ok()?;
                                recompress(doc, s, placed.get(id).copied(), lv).map(|n| (*id, n))
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
        })
    };
    report.images_compressed = results.len();
    for (id, stream) in results {
        doc.objects.insert(id, Object::Stream(stream));
    }

    // Leftovers nobody needs in a shared file.
    let page_ids: Vec<ObjectId> = doc.get_pages().values().copied().collect();
    for id in page_ids {
        if let Ok(page) = doc.get_dictionary_mut(id) {
            page.remove(b"Thumb");
            page.remove(b"PieceInfo");
        }
    }
    if let Ok(cat) = doc.catalog_mut() {
        cat.remove(b"PieceInfo");
    }
    doc.prune_objects();
    doc.compress();

    let mut out = Vec::new();
    let opts = SaveOptions::builder().use_object_streams(true).use_xref_streams(true).build();
    doc.save_with_options(&mut out, opts).map_err(|e| e.to_string())?;
    // Already optimal files can come out a little bigger: then just clean up instead.
    let plain = crate::redact::finalize(pdf)?;
    if plain.len() <= out.len() {
        out = plain;
    }
    report.after = out.len();
    Ok((out, report))
}
