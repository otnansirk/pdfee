//! Permanent redaction: remove the glyphs (and image pixels) that lie inside given rectangles.
//!
//! Every text-showing operator (`Tj`, `TJ`, `'`, `"`) is walked glyph by glyph using the font
//! widths, the text state and the transformation matrices. Glyphs whose centre falls inside a
//! target rectangle are taken out of the string and replaced by an equal `TJ` spacing, so the
//! remaining text keeps its exact position. The character codes are gone from the file.
//!
//! Images drawn with `Do` that overlap a rectangle (when the target asks for images) get the
//! covered pixels painted over and re-encoded: JPEG (DCTDecode) and raw/Flate 8- or 1-bit images.
//! Other image codecs and text inside Form XObjects can't be changed; they are reported back so
//! the user is told the area is only covered visually there.

use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, GenericImageView, ImageFormat};
use lopdf::content::{Content, Operation};
use lopdf::{Dictionary, Document, Object, ObjectId, Stream, StringFormat};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

#[derive(Debug, Clone, Deserialize)]
pub struct Target {
    /// 0-based page index
    pub page: u32,
    /// rectangle in PDF user space
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
    /// also paint over image pixels under the rectangle
    #[serde(default)]
    pub images: bool,
    /// fill colour for image pixels, 0..255 RGB
    #[serde(default = "white")]
    pub color: [u8; 3],
}
fn white() -> [u8; 3] {
    [255, 255, 255]
}

#[derive(Debug, Default, Serialize)]
pub struct Report {
    /// glyphs removed per target
    pub glyphs: Vec<u32>,
    /// images whose pixels were painted over
    pub images_redacted: u32,
    /// images under a rectangle in a format we can't edit (only covered visually)
    pub images_unsupported: u32,
    /// form XObjects under a rectangle (their content is not redacted)
    pub forms_skipped: u32,
}

// ---------------------------------------------------------------------------
// Matrices (PDF row-vector convention: p' = p × M)
// ---------------------------------------------------------------------------
pub(crate) type M = [f64; 6];
pub(crate) const IDENTITY: M = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

pub(crate) fn mul(a: &M, b: &M) -> M {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}
fn apply(m: &M, x: f64, y: f64) -> (f64, f64) {
    (x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5])
}
fn invert(m: &M) -> Option<M> {
    let det = m[0] * m[3] - m[1] * m[2];
    if det.abs() < 1e-12 {
        return None;
    }
    let (a, b, c, d) = (m[3] / det, -m[1] / det, -m[2] / det, m[0] / det);
    Some([a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)])
}

pub(crate) fn nums(op: &Operation) -> Vec<f64> {
    op.operands.iter().filter_map(|o| o.as_float_f64().ok()).collect()
}

// ---------------------------------------------------------------------------
// Font metrics
// ---------------------------------------------------------------------------
struct FontInfo {
    two_byte: bool,
    widths: HashMap<u32, f64>,
    default_width: f64,
}

impl FontInfo {
    fn width(&self, code: u32) -> f64 {
        *self.widths.get(&code).unwrap_or(&self.default_width)
    }
}

// Standard-14 widths for codes 32..=126 (fonts written without a /Widths array).
const HELVETICA: [u16; 95] = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556,
    556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667,
    556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556,
    556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722,
    500, 500, 500, 334, 260, 334, 584,
];
const TIMES: [u16; 95] = [
    250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500,
    500, 500, 500, 500, 278, 278, 564, 564, 564, 444, 921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722,
    611, 889, 722, 722, 556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500, 333, 444,
    500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500, 500, 500, 333, 389, 278, 500, 500, 722,
    500, 500, 444, 480, 200, 480, 541,
];

pub(crate) fn resolve<'a>(doc: &'a Document, o: &'a Object) -> &'a Object {
    doc.dereference(o).map(|(_, o)| o).unwrap_or(o)
}

fn font_info(doc: &Document, font: &Dictionary) -> FontInfo {
    let subtype = font.get(b"Subtype").and_then(|o| o.as_name()).unwrap_or(b"");
    let mut widths = HashMap::new();
    if subtype == b"Type0" {
        let mut dw = 1000.0;
        if let Ok(desc) = font.get(b"DescendantFonts") {
            if let Ok(arr) = resolve(doc, desc).as_array() {
                if let Some(Ok(d)) = arr.first().map(|o| resolve(doc, o).as_dict()) {
                    if let Ok(v) = d.get(b"DW").and_then(|o| o.as_float_f64()) {
                        dw = v;
                    }
                    if let Ok(w) = d.get(b"W") {
                        if let Ok(w) = resolve(doc, w).as_array() {
                            let mut i = 0;
                            while i < w.len() {
                                let first = resolve(doc, &w[i]).as_float_f64().unwrap_or(0.0) as u32;
                                match w.get(i + 1).map(|o| resolve(doc, o)) {
                                    Some(Object::Array(list)) => {
                                        for (k, v) in list.iter().enumerate() {
                                            if let Ok(v) = resolve(doc, v).as_float_f64() {
                                                widths.insert(first + k as u32, v);
                                            }
                                        }
                                        i += 2;
                                    }
                                    Some(last) => {
                                        let last = last.as_float_f64().unwrap_or(0.0) as u32;
                                        let v = w.get(i + 2).map(|o| resolve(doc, o).as_float_f64().unwrap_or(dw)).unwrap_or(dw);
                                        for c in first..=last.min(first + 65535) {
                                            widths.insert(c, v);
                                        }
                                        i += 3;
                                    }
                                    None => break,
                                }
                            }
                        }
                    }
                }
            }
        }
        return FontInfo { two_byte: true, widths, default_width: dw };
    }

    let first = font.get(b"FirstChar").and_then(|o| o.as_float_f64()).unwrap_or(0.0) as u32;
    let mut default_width = 0.0;
    if let Ok(fd) = font.get(b"FontDescriptor") {
        if let Ok(fd) = resolve(doc, fd).as_dict() {
            default_width = fd.get(b"MissingWidth").and_then(|o| o.as_float_f64()).unwrap_or(0.0);
        }
    }
    let mut has_widths = false;
    if let Ok(w) = font.get(b"Widths") {
        if let Ok(w) = resolve(doc, w).as_array() {
            has_widths = true;
            for (k, v) in w.iter().enumerate() {
                if let Ok(v) = resolve(doc, v).as_float_f64() {
                    widths.insert(first + k as u32, v);
                }
            }
        }
    }
    if !has_widths {
        let base = font.get(b"BaseFont").and_then(|o| o.as_name()).unwrap_or(b"");
        let base = String::from_utf8_lossy(base).to_lowercase();
        if base.contains("courier") {
            default_width = 600.0;
        } else {
            let table = if base.contains("times") { &TIMES } else { &HELVETICA };
            for (k, v) in table.iter().enumerate() {
                widths.insert(32 + k as u32, *v as f64);
            }
            default_width = 500.0;
        }
    }
    if default_width == 0.0 && widths.is_empty() {
        default_width = 500.0;
    }
    FontInfo { two_byte: false, widths, default_width }
}

// ---------------------------------------------------------------------------
// Content stream walk
// ---------------------------------------------------------------------------
#[derive(Clone)]
struct GState {
    ctm: M,
    tc: f64,
    tw: f64,
    th: f64,
    tl: f64,
    tfs: f64,
    trise: f64,
    font: Vec<u8>,
}

struct Rect {
    idx: usize,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    images: bool,
    color: [u8; 3],
}
impl Rect {
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x0 && x <= self.x1 && y >= self.y0 && y <= self.y1
    }
    fn intersects(&self, b: (f64, f64, f64, f64)) -> bool {
        b.0 < self.x1 && b.2 > self.x0 && b.1 < self.y1 && b.3 > self.y0
    }
}

/// A piece of a rewritten TJ array.
enum Piece {
    Text(Vec<u8>),
    Shift(f64),
}

struct ImageHit {
    name: Vec<u8>,
    ctm: M,
    rects: Vec<usize>,
}

struct PageWalk<'a> {
    rects: &'a [Rect],
    fonts: &'a HashMap<Vec<u8>, FontInfo>,
    xobjects: &'a HashMap<Vec<u8>, XKind>,
    glyphs: &'a mut [u32],
    image_hits: Vec<ImageHit>,
    forms_hit: u32,
}

#[derive(Clone, Copy, PartialEq)]
enum XKind {
    Image,
    Form,
}

impl PageWalk<'_> {
    /// Splits one string into kept/removed glyphs, advancing `tm`. Returns None if nothing removed.
    fn process_string(&mut self, bytes: &[u8], st: &GState, tm: &mut M, out: &mut Vec<Piece>) -> bool {
        let font = self.fonts.get(&st.font);
        let two = font.map(|f| f.two_byte).unwrap_or(false);
        let step = if two { 2 } else { 1 };
        let mut removed_any = false;
        let mut kept: Vec<u8> = Vec::new();
        let mut i = 0;
        while i < bytes.len() {
            let chunk = &bytes[i..(i + step).min(bytes.len())];
            let code = chunk.iter().fold(0u32, |acc, b| (acc << 8) | *b as u32);
            let w0 = font.map(|f| f.width(code)).unwrap_or(500.0) / 1000.0;
            let space = if !two && code == 32 { st.tw } else { 0.0 };
            let adv = (w0 * st.tfs + st.tc + space) * st.th;
            // glyph centre in text space → user space
            let trm = mul(tm, &st.ctm);
            let (cx, cy) = apply(&trm, (w0 * st.tfs * st.th) / 2.0, st.trise + st.tfs * 0.35);
            let hit = self.rects.iter().find(|r| r.contains(cx, cy)).map(|r| r.idx);
            if let Some(idx) = hit {
                self.glyphs[idx] += 1;
                removed_any = true;
                if !kept.is_empty() {
                    out.push(Piece::Text(std::mem::take(&mut kept)));
                }
                if st.tfs.abs() > 1e-9 && st.th.abs() > 1e-9 {
                    out.push(Piece::Shift(-adv / (st.tfs * st.th) * 1000.0));
                }
            } else {
                kept.extend_from_slice(chunk);
            }
            *tm = mul(&[1.0, 0.0, 0.0, 1.0, adv, 0.0], tm);
            i += step;
        }
        if !kept.is_empty() {
            out.push(Piece::Text(kept));
        }
        removed_any
    }

    fn walk(&mut self, ops: Vec<Operation>) -> (Vec<Operation>, bool) {
        let mut out = Vec::with_capacity(ops.len());
        let mut st = GState { ctm: IDENTITY, tc: 0.0, tw: 0.0, th: 1.0, tl: 0.0, tfs: 0.0, trise: 0.0, font: vec![] };
        let mut stack: Vec<GState> = Vec::new();
        let mut tm = IDENTITY;
        let mut tlm = IDENTITY;
        let mut changed = false;

        for op in ops {
            let n = nums(&op);
            let newline = |tlm: &mut M, tm: &mut M, tx: f64, ty: f64| {
                *tlm = mul(&[1.0, 0.0, 0.0, 1.0, tx, ty], tlm);
                *tm = *tlm;
            };
            match op.operator.as_str() {
                "q" => stack.push(st.clone()),
                "Q" => {
                    if let Some(s) = stack.pop() {
                        st = s;
                    }
                }
                "cm" if n.len() == 6 => st.ctm = mul(&[n[0], n[1], n[2], n[3], n[4], n[5]], &st.ctm),
                "BT" => {
                    tm = IDENTITY;
                    tlm = IDENTITY;
                }
                "Tc" if n.len() == 1 => st.tc = n[0],
                "Tw" if n.len() == 1 => st.tw = n[0],
                "Tz" if n.len() == 1 => st.th = n[0] / 100.0,
                "TL" if n.len() == 1 => st.tl = n[0],
                "Ts" if n.len() == 1 => st.trise = n[0],
                "Tf" if op.operands.len() == 2 => {
                    st.font = op.operands[0].as_name().map(|v| v.to_vec()).unwrap_or_default();
                    st.tfs = op.operands[1].as_float_f64().unwrap_or(0.0);
                }
                "Td" if n.len() == 2 => newline(&mut tlm, &mut tm, n[0], n[1]),
                "TD" if n.len() == 2 => {
                    st.tl = -n[1];
                    newline(&mut tlm, &mut tm, n[0], n[1]);
                }
                "Tm" if n.len() == 6 => {
                    tlm = [n[0], n[1], n[2], n[3], n[4], n[5]];
                    tm = tlm;
                }
                "T*" => newline(&mut tlm, &mut tm, 0.0, -st.tl),
                "Do" => {
                    if let Some(name) = op.operands.first().and_then(|o| o.as_name().ok()) {
                        let bbox = unit_bbox(&st.ctm);
                        match self.xobjects.get(name) {
                            Some(XKind::Image) => {
                                let rects: Vec<usize> = self
                                    .rects
                                    .iter()
                                    .filter(|r| r.images && r.intersects(bbox))
                                    .map(|r| r.idx)
                                    .collect();
                                if !rects.is_empty() {
                                    self.image_hits.push(ImageHit { name: name.to_vec(), ctm: st.ctm, rects });
                                }
                            }
                            Some(XKind::Form) => {
                                if self.rects.iter().any(|r| r.images) {
                                    self.forms_hit += 1;
                                }
                            }
                            None => {}
                        }
                    }
                }
                "Tj" | "TJ" | "'" | "\"" => {
                    let mut ops_before = Vec::new();
                    if op.operator == "\"" && op.operands.len() == 3 {
                        st.tw = op.operands[0].as_float_f64().unwrap_or(st.tw);
                        st.tc = op.operands[1].as_float_f64().unwrap_or(st.tc);
                        ops_before.push(Operation::new("Tw", vec![op.operands[0].clone()]));
                        ops_before.push(Operation::new("Tc", vec![op.operands[1].clone()]));
                    }
                    if op.operator == "'" || op.operator == "\"" {
                        newline(&mut tlm, &mut tm, 0.0, -st.tl);
                        ops_before.push(Operation::new("T*", vec![]));
                    }
                    let elements: Vec<Object> = match op.operator.as_str() {
                        "TJ" => op.operands.first().and_then(|o| o.as_array().ok()).cloned().unwrap_or_default(),
                        _ => op.operands.last().cloned().into_iter().collect(),
                    };
                    let mut pieces = Vec::new();
                    let mut removed = false;
                    let mut fmt = StringFormat::Literal;
                    for el in &elements {
                        match el {
                            Object::String(bytes, f) => {
                                fmt = *f;
                                removed |= self.process_string(bytes, &st, &mut tm, &mut pieces);
                            }
                            other => {
                                if let Ok(v) = other.as_float_f64() {
                                    pieces.push(Piece::Shift(v));
                                    tm = mul(&[1.0, 0.0, 0.0, 1.0, -v / 1000.0 * st.tfs * st.th, 0.0], &tm);
                                }
                            }
                        }
                    }
                    if !removed {
                        out.push(op);
                        continue;
                    }
                    changed = true;
                    out.extend(ops_before);
                    // merge consecutive shifts
                    let mut arr: Vec<Object> = Vec::new();
                    for p in pieces {
                        match p {
                            Piece::Text(t) => arr.push(Object::String(t, fmt)),
                            Piece::Shift(v) => {
                                if let Some(Object::Real(prev)) = arr.last_mut() {
                                    *prev += v;
                                } else {
                                    arr.push(Object::Real(v));
                                }
                            }
                        }
                    }
                    out.push(Operation::new("TJ", vec![Object::Array(arr)]));
                    continue;
                }
                _ => {}
            }
            out.push(op);
        }
        (out, changed)
    }
}

fn unit_bbox(ctm: &M) -> (f64, f64, f64, f64) {
    let pts = [apply(ctm, 0.0, 0.0), apply(ctm, 1.0, 0.0), apply(ctm, 0.0, 1.0), apply(ctm, 1.0, 1.0)];
    let xs = pts.iter().map(|p| p.0);
    let ys = pts.iter().map(|p| p.1);
    (
        xs.clone().fold(f64::MAX, f64::min),
        ys.clone().fold(f64::MAX, f64::min),
        xs.fold(f64::MIN, f64::max),
        ys.fold(f64::MIN, f64::max),
    )
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------
/// The page's effective /Resources dictionary (resolved, cloned).
pub(crate) fn page_resources(doc: &Document, page_id: ObjectId) -> Dictionary {
    if let Ok((direct, ids)) = doc.get_page_resources(page_id) {
        if let Some(d) = direct {
            return d.clone();
        }
        if let Some(id) = ids.first() {
            if let Ok(d) = doc.get_dictionary(*id) {
                return d.clone();
            }
        }
    }
    Dictionary::new()
}

pub(crate) fn sub_dict(doc: &Document, res: &Dictionary, key: &[u8]) -> Dictionary {
    res.get(key)
        .ok()
        .and_then(|o| resolve(doc, o).as_dict().ok())
        .cloned()
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Image pixel redaction
// ---------------------------------------------------------------------------
enum ImgResult {
    Done,
    Unsupported,
}

fn paint_image(stream: &mut Stream, ctm: &M, rects: &[&Rect]) -> ImgResult {
    let dict = &stream.dict;
    let w = dict.get(b"Width").and_then(|o| o.as_i64()).unwrap_or(0) as usize;
    let h = dict.get(b"Height").and_then(|o| o.as_i64()).unwrap_or(0) as usize;
    if w == 0 || h == 0 || dict.get(b"ImageMask").and_then(|o| o.as_bool()).unwrap_or(false) {
        return ImgResult::Unsupported;
    }
    let Some(inv) = invert(ctm) else { return ImgResult::Unsupported };

    // pixel rectangles (x0, y0, x1, y1) to paint, with their colour
    let boxes: Vec<(usize, usize, usize, usize, [u8; 3])> = rects
        .iter()
        .filter_map(|r| {
            let corners = [(r.x0, r.y0), (r.x1, r.y0), (r.x0, r.y1), (r.x1, r.y1)];
            let uv: Vec<(f64, f64)> = corners.iter().map(|(x, y)| apply(&inv, *x, *y)).collect();
            let px = |u: f64| (u * w as f64).clamp(0.0, w as f64);
            let py = |v: f64| ((1.0 - v) * h as f64).clamp(0.0, h as f64);
            let xs: Vec<f64> = uv.iter().map(|p| px(p.0)).collect();
            let ys: Vec<f64> = uv.iter().map(|p| py(p.1)).collect();
            let x0 = xs.iter().cloned().fold(f64::MAX, f64::min).floor() as usize;
            let x1 = xs.iter().cloned().fold(f64::MIN, f64::max).ceil() as usize;
            let y0 = ys.iter().cloned().fold(f64::MAX, f64::min).floor() as usize;
            let y1 = ys.iter().cloned().fold(f64::MIN, f64::max).ceil() as usize;
            (x1 > x0 && y1 > y0).then_some((x0, y0, x1.min(w), y1.min(h), r.color))
        })
        .collect();
    if boxes.is_empty() {
        return ImgResult::Done;
    }

    let filters: Vec<Vec<u8>> = match dict.get(b"Filter") {
        Ok(Object::Name(n)) => vec![n.clone()],
        Ok(Object::Array(a)) => a.iter().filter_map(|o| o.as_name().ok().map(|n| n.to_vec())).collect(),
        _ => vec![],
    };

    // JPEG: decode, paint, re-encode.
    if filters.len() == 1 && filters[0] == b"DCTDecode" {
        let Ok(img) = image::load_from_memory_with_format(&stream.content, ImageFormat::Jpeg) else {
            return ImgResult::Unsupported;
        };
        let gray = img.color().channel_count() == 1;
        let mut out: DynamicImage = if gray { DynamicImage::ImageLuma8(img.to_luma8()) } else { DynamicImage::ImageRgb8(img.to_rgb8()) };
        if out.dimensions() != (w as u32, h as u32) {
            return ImgResult::Unsupported;
        }
        for &(x0, y0, x1, y1, c) in &boxes {
            for y in y0..y1 {
                for x in x0..x1 {
                    match &mut out {
                        DynamicImage::ImageLuma8(b) => {
                            let l = (0.299 * c[0] as f64 + 0.587 * c[1] as f64 + 0.114 * c[2] as f64) as u8;
                            b.put_pixel(x as u32, y as u32, image::Luma([l]));
                        }
                        DynamicImage::ImageRgb8(b) => b.put_pixel(x as u32, y as u32, image::Rgb(c)),
                        _ => {}
                    }
                }
            }
        }
        let mut buf = Vec::new();
        if JpegEncoder::new_with_quality(&mut buf, 92).encode_image(&out).is_err() {
            return ImgResult::Unsupported;
        }
        stream.dict.set("ColorSpace", Object::Name(if gray { b"DeviceGray".to_vec() } else { b"DeviceRGB".to_vec() }));
        stream.dict.set("BitsPerComponent", 8);
        stream.dict.remove(b"Decode");
        stream.dict.remove(b"DecodeParms");
        stream.set_content(buf);
        return ImgResult::Done;
    }

    // Raw or Flate-compressed samples.
    if !filters.iter().all(|f| f == b"FlateDecode") {
        return ImgResult::Unsupported;
    }
    let bpc = dict.get(b"BitsPerComponent").and_then(|o| o.as_i64()).unwrap_or(8);
    let ncomp = match dict.get(b"ColorSpace").ok() {
        Some(Object::Name(n)) if n == b"DeviceGray" || n == b"CalGray" => 1,
        Some(Object::Name(n)) if n == b"DeviceRGB" || n == b"CalRGB" => 3,
        Some(Object::Name(n)) if n == b"DeviceCMYK" => 4,
        Some(Object::Array(a)) => match a.first().and_then(|o| o.as_name().ok()) {
            Some(b"Indexed") => 1,
            Some(b"ICCBased") => 0, // resolved below from /N
            _ => return ImgResult::Unsupported,
        },
        _ => return ImgResult::Unsupported,
    };
    let indexed = matches!(dict.get(b"ColorSpace"), Ok(Object::Array(a)) if a.first().and_then(|o| o.as_name().ok()) == Some(b"Indexed"));
    let ncomp = if ncomp == 0 { 3 } else { ncomp }; // ICCBased: assume RGB unless the stream size says otherwise
    let data = if filters.is_empty() { Ok(stream.content.clone()) } else { stream.decompressed_content() };
    let Ok(mut data) = data else { return ImgResult::Unsupported };

    let lum = |c: [u8; 3]| (0.299 * c[0] as f64 + 0.587 * c[1] as f64 + 0.114 * c[2] as f64) as u8;
    match bpc {
        8 => {
            let ncomp = if data.len() == w * h { 1 } else if data.len() == w * h * 4 { 4 } else { ncomp };
            if data.len() < w * h * ncomp {
                return ImgResult::Unsupported;
            }
            for &(x0, y0, x1, y1, c) in &boxes {
                let px: Vec<u8> = match (ncomp, indexed) {
                    (1, true) => vec![0],
                    (1, false) => vec![lum(c)],
                    (3, _) => c.to_vec(),
                    _ => vec![0, 0, 0, 255 - lum(c)],
                };
                for y in y0..y1 {
                    for x in x0..x1 {
                        let o = (y * w + x) * ncomp;
                        data[o..o + ncomp].copy_from_slice(&px);
                    }
                }
            }
        }
        1 if ncomp == 1 && !indexed => {
            let stride = w.div_ceil(8);
            if data.len() < stride * h {
                return ImgResult::Unsupported;
            }
            for &(x0, y0, x1, y1, c) in &boxes {
                let on = lum(c) >= 128;
                for y in y0..y1 {
                    for x in x0..x1 {
                        let (byte, bit) = (y * stride + x / 8, 7 - (x % 8));
                        if on {
                            data[byte] |= 1 << bit;
                        } else {
                            data[byte] &= !(1 << bit);
                        }
                    }
                }
            }
        }
        _ => return ImgResult::Unsupported,
    }
    stream.dict.remove(b"DecodeParms");
    stream.dict.remove(b"Filter");
    stream.set_content(data);
    let _ = stream.compress();
    ImgResult::Done
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
pub fn redact(pdf: &[u8], targets: &[Target]) -> Result<(Vec<u8>, Report), String> {
    let mut doc = Document::load_mem(pdf).map_err(|e| format!("PDF tidak bisa dibaca: {e}"))?;
    let pages = doc.get_pages();
    let mut report = Report { glyphs: vec![0; targets.len()], ..Default::default() };

    let mut by_page: BTreeMap<u32, Vec<Rect>> = BTreeMap::new();
    for (idx, t) in targets.iter().enumerate() {
        by_page.entry(t.page).or_default().push(Rect {
            idx,
            x0: t.x0.min(t.x1),
            y0: t.y0.min(t.y1),
            x1: t.x0.max(t.x1),
            y1: t.y0.max(t.y1),
            images: t.images,
            color: t.color,
        });
    }

    for (page, rects) in by_page {
        let Some(&page_id) = pages.get(&(page + 1)) else { continue };
        let res = page_resources(&doc, page_id);

        let mut fonts = HashMap::new();
        for (name, f) in sub_dict(&doc, &res, b"Font").iter() {
            if let Ok(d) = resolve(&doc, f).as_dict() {
                fonts.insert(name.clone(), font_info(&doc, d));
            }
        }
        let xdict = sub_dict(&doc, &res, b"XObject");
        let mut xobjects = HashMap::new();
        for (name, x) in xdict.iter() {
            if let Ok(s) = resolve(&doc, x).as_stream() {
                match s.dict.get(b"Subtype").and_then(|o| o.as_name()) {
                    Ok(b"Image") => xobjects.insert(name.clone(), XKind::Image),
                    Ok(b"Form") => xobjects.insert(name.clone(), XKind::Form),
                    _ => None,
                };
            }
        }

        let Ok(content) = doc.get_and_decode_page_content(page_id) else { continue };
        let mut walk = PageWalk {
            rects: &rects,
            fonts: &fonts,
            xobjects: &xobjects,
            glyphs: &mut report.glyphs,
            image_hits: Vec::new(),
            forms_hit: 0,
        };
        let (ops, changed) = walk.walk(content.operations);
        let image_hits = std::mem::take(&mut walk.image_hits);
        report.forms_skipped += walk.forms_hit;

        if changed {
            let encoded = Content { operations: ops }.encode().map_err(|e| e.to_string())?;
            doc.change_page_content(page_id, encoded).map_err(|e| e.to_string())?;
        }

        // Paint images. Each painted image becomes a private copy for this page, so the same
        // image used elsewhere (e.g. a logo on every page) is left alone.
        if !image_hits.is_empty() {
            let mut new_xdict = xdict.clone();
            for hit in image_hits {
                let Some(Ok(orig_id)) = xdict.get(&hit.name).ok().map(|o| o.as_reference()) else {
                    report.images_unsupported += 1;
                    continue;
                };
                let Ok(mut stream) = doc.get_object(orig_id).and_then(|o| o.as_stream()).cloned() else {
                    report.images_unsupported += 1;
                    continue;
                };
                let hit_rects: Vec<&Rect> = rects.iter().filter(|r| hit.rects.contains(&r.idx)).collect();
                match paint_image(&mut stream, &hit.ctm, &hit_rects) {
                    ImgResult::Done => {
                        let new_id = doc.add_object(stream);
                        new_xdict.set(hit.name.clone(), Object::Reference(new_id));
                        report.images_redacted += 1;
                    }
                    ImgResult::Unsupported => report.images_unsupported += 1,
                }
            }
            let mut new_res = res.clone();
            new_res.set("XObject", Object::Dictionary(new_xdict));
            if let Ok(page_dict) = doc.get_dictionary_mut(page_id) {
                page_dict.set("Resources", Object::Dictionary(new_res));
            }
        }
    }

    let mut out = Vec::new();
    doc.save_to(&mut out).map_err(|e| e.to_string())?;
    Ok((out, report))
}

/// Final pass before writing: drop pages that were deleted (and anything only they used),
/// so removed content can't be recovered from the file.
pub fn finalize(pdf: &[u8]) -> Result<Vec<u8>, String> {
    let mut doc = Document::load_mem(pdf).map_err(|e| format!("PDF tidak bisa dibaca: {e}"))?;
    drop_dead_pages(&mut doc);
    doc.compress();
    let mut out = Vec::new();
    doc.save_to(&mut out).map_err(|e| e.to_string())?;
    Ok(out)
}

/// Replace page objects that are no longer in the page tree, then prune unreachable objects.
pub(crate) fn drop_dead_pages(doc: &mut Document) {
    let live: std::collections::HashSet<ObjectId> = doc.get_pages().values().copied().collect();
    let dead: Vec<ObjectId> = doc
        .objects
        .iter()
        .filter(|(id, o)| {
            !live.contains(id)
                && o.as_dict().ok().and_then(|d| d.get(b"Type").ok()).and_then(|t| t.as_name().ok()) == Some(b"Page")
        })
        .map(|(id, _)| *id)
        .collect();
    for id in dead {
        // keep a harmless placeholder so outline/link references stay valid
        doc.objects.insert(id, Object::Null);
    }
    doc.prune_objects();
}

/// Decrypt a password-protected PDF. `Ok(None)` = not encrypted (use the bytes as they are).
pub fn decrypt(pdf: &[u8], password: &str) -> Result<Option<Vec<u8>>, String> {
    let opts = lopdf::LoadOptions::with_password(password);
    let mut doc = match Document::load_mem_with_options(pdf, opts) {
        Ok(d) => d,
        Err(e) => {
            let msg = e.to_string().to_lowercase();
            if msg.contains("password") || msg.contains("decrypt") || msg.contains("encrypt") {
                return Err(if password.is_empty() { "NEED_PASSWORD".into() } else { "WRONG_PASSWORD".into() });
            }
            return Err(format!("PDF tidak bisa dibaca: {e}"));
        }
    };
    if !doc.is_encrypted() && !doc.was_encrypted() {
        return Ok(None);
    }
    if doc.is_encrypted() {
        if doc.decrypt(password).is_err() {
            return Err(if password.is_empty() { "NEED_PASSWORD".into() } else { "WRONG_PASSWORD".into() });
        }
    }
    doc.trailer.remove(b"Encrypt");
    let mut out = Vec::new();
    doc.save_to(&mut out).map_err(|e| e.to_string())?;
    Ok(Some(out))
}

/// Lock the PDF with a password (AES-256, readable by every current PDF viewer).
/// The owner password is random, so the chosen restrictions (print / copy) can't be lifted
/// with the open password.
pub fn protect(pdf: &[u8], password: &str, allow_print: bool, allow_copy: bool) -> Result<Vec<u8>, String> {
    use lopdf::encryption::crypt_filters::{Aes256CryptFilter, CryptFilter};
    use lopdf::{EncryptionState, EncryptionVersion, Permissions};
    use std::sync::Arc;

    if password.is_empty() {
        return Err("password kosong".into());
    }
    let mut doc = Document::load_mem(pdf).map_err(|e| format!("PDF tidak bisa dibaca: {e}"))?;
    drop_dead_pages(&mut doc);
    doc.compress();

    let mut perms = Permissions::FILLABLE | Permissions::COPYABLE_FOR_ACCESSIBILITY;
    if allow_print {
        perms |= Permissions::PRINTABLE | Permissions::PRINTABLE_IN_HIGH_QUALITY;
    }
    if allow_copy {
        perms |= Permissions::COPYABLE;
    }
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|e| e.to_string())?;
    let mut owner = [0u8; 24];
    getrandom::fill(&mut owner).map_err(|e| e.to_string())?;
    let owner: String = owner.iter().map(|b| format!("{b:02x}")).collect();

    let filter: Arc<dyn CryptFilter> = Arc::new(Aes256CryptFilter);
    let state = EncryptionState::try_from(EncryptionVersion::V5 {
        encrypt_metadata: true,
        crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), filter)]),
        file_encryption_key: &key,
        stream_filter: b"StdCF".to_vec(),
        string_filter: b"StdCF".to_vec(),
        owner_password: &owner,
        user_password: password,
        permissions: perms,
    })
    .map_err(|e| e.to_string())?;
    doc.encrypt(&state).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    doc.save_to(&mut out).map_err(|e| e.to_string())?;
    Ok(out)
}
