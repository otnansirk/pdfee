// Applies the editor's changes to the PDF with pdf-lib, fully in memory.
// The document is edited in place (not copied page by page), so bookmarks, links and
// form fields survive. Deleted pages are dropped for good by the Rust finalize step.
import { PDFDocument, rgb, degrees, LineCapStyle, BlendMode, StandardFonts } from "pdf-lib";
import { applyFormValues } from "./forms.js";
import { decorItems } from "./decor.js";
import fontkit from "@pdf-lib/fontkit";
import { LINE_HEIGHT, fontOf, styleKey } from "./fonts.js";

function hexToRgb(hex) {
  const n = parseInt(hex.replace("#", ""), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

export function hexToBytes(hex) {
  const n = parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function dataUrlToBytes(dataUrl) {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A rectangle in editor coordinates → PDF user space of its source page. */
export function rectToUserSpace(S, entry, o) {
  const pdfPage = S.pdfPages[entry.src];
  const vp = pdfPage.getViewport({ scale: 1, rotation: (pdfPage.rotate + entry.rot) % 360 });
  const [ax, ay] = vp.convertToPdfPoint(o.x, o.y);
  const [bx, by] = vp.convertToPdfPoint(o.x + o.w, o.y + o.h);
  return { x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by) };
}

/**
 * @param {object} S app state (pages, objects, images, pdfPages)
 * @param {Uint8Array} bytes the (already redacted) source PDF
 * @param {() => Promise<{regular: Uint8Array, bold: Uint8Array}>} loadFallback bundled Unicode font
 *        (DejaVu Sans), loaded only when a text uses characters the standard PDF fonts lack
 * @returns {Promise<{bytes: Uint8Array, replacedChars: boolean}>}
 */
/** A bundled font file (public/fonts). */
const fetchFont = async (file) => new Uint8Array(await (await fetch(`/fonts/${file}`)).arrayBuffer());

export async function buildPdf(S, bytes, loadFallback, loadFont = fetchFont) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  doc.registerFontkit(fontkit);
  doc.setProducer("PDFee");
  doc.setModificationDate(new Date());

  // Re-order / delete pages in place.
  const original = doc.getPages();
  for (let i = original.length - 1; i >= 0; i--) doc.removePage(i);
  for (const entry of S.pages) doc.addPage(original[entry.src]);

  const fontCache = new Map();
  const imgCache = new Map();
  let replacedChars = false;

  const getFont = async (t) => {
    const def = fontOf(t);
    // a standard PDF font (nothing embedded), or one of our bundled fonts (embedded, subset)
    const name = def.std ? def.std[styleKey(t)] : def.files[styleKey(t)];
    if (!fontCache.has(name)) {
      const f = def.std ? await doc.embedFont(name) : await doc.embedFont(await loadFont(name), { subset: true });
      fontCache.set(name, { f, charset: new Set(f.getCharacterSet()) });
    }
    return fontCache.get(name);
  };
  // Unicode fallback (✓ ✗ • → Greek, Cyrillic, …), embedded as a subset only when needed.
  let fallbackFiles = null;
  const getFallback = async (bold) => {
    const key = bold ? "fb-bold" : "fb";
    if (!fontCache.has(key)) {
      fallbackFiles ??= await loadFallback();
      const f = await doc.embedFont(bold ? fallbackFiles.bold : fallbackFiles.regular, { subset: true });
      fontCache.set(key, { f, charset: new Set(f.getCharacterSet()) });
    }
    return fontCache.get(key);
  };

  // Watermark / page numbers: measured with the same fonts they are drawn with.
  const decorCfg = { watermark: S.watermark, pageNumbers: S.pageNumbers };
  let measure = null;
  if (decorCfg.watermark || decorCfg.pageNumbers) {
    const reg = await getFont({ font: "Helvetica" });
    const bold = await getFont({ font: "Helvetica", bold: true });
    const sample = `${S.watermark?.kind === "text" ? S.watermark.text : ""}Halaman dari Page of 0123456789 /-`;
    const needFb = [...sample].some((ch) => !reg.charset.has(ch.codePointAt(0)));
    const fb = needFb ? [await getFallback(false), await getFallback(true)] : [null, null];
    measure = (str, size, b) => {
      const std = b ? bold : reg, alt = b ? fb[1] : fb[0];
      let w = 0;
      for (const ch of str) {
        const cp = ch.codePointAt(0);
        if (std.charset.has(cp)) w += std.f.widthOfTextAtSize(ch, size);
        else if (alt?.charset.has(cp)) w += alt.f.widthOfTextAtSize(ch, size);
        else w += std.f.widthOfTextAtSize("?", size);
      }
      return w;
    };
  }
  const allPages = S.allPages || S.pages; // numbering follows the whole document, also when extracting

  for (const entry of S.pages) {
    const page = original[entry.src];
    const pdfPage = S.pdfPages[entry.src];
    const rotation = (pdfPage.rotate + entry.rot) % 360;
    page.setRotation(degrees(rotation));

    // Same viewport as the editor at zoom 1: handles page rotation and MediaBox offsets.
    const vp = pdfPage.getViewport({ scale: 1, rotation });
    const toPdf = (x, y) => vp.convertToPdfPoint(x, y);
    const rot = degrees(rotation);

    const decor = measure
      ? decorItems(decorCfg, { W: vp.width, H: vp.height, index: allPages.findIndex((p) => p.id === entry.id), total: allPages.length }, measure)
        .map((d) => ({ ...d, font: "Helvetica", italic: false }))
      : [];
    // decorations first: signatures, stamps and cover boxes go on top of a watermark
    for (const o of [...decor, ...S.objects.filter((o) => o.page === entry.id)]) {
      // Rotated objects (angle in degrees, clockwise on screen) turn around their centre.
      const ang = o.angle || 0;
      const cx = o.x + o.w / 2, cy = o.y + o.h / 2;
      const turn = (x, y) => {
        if (!ang) return [x, y];
        const c = Math.cos((ang * Math.PI) / 180), s = Math.sin((ang * Math.PI) / 180);
        const dx = x - cx, dy = y - cy;
        return [cx + dx * c - dy * s, cy + dx * s + dy * c];
      };
      const objRot = degrees(rotation - ang);
      if (o.type === "rect") {
        const [x, y] = toPdf(o.x, o.y + o.h);
        page.drawRectangle({ x, y, width: o.w, height: o.h, color: hexToRgb(o.color), rotate: rot });
      } else if (o.type === "highlight") {
        // Multiply blend: dark text stays readable under the marker, like a real highlighter.
        const sx = o.w / o.w0, sy = o.h / o.h0;
        for (const r of o.rects) {
          const [x, y] = toPdf(o.x + r.x * sx, o.y + (r.y + r.h) * sy);
          page.drawRectangle({
            x, y, width: r.w * sx, height: r.h * sy, rotate: rot,
            color: hexToRgb(o.color), blendMode: BlendMode.Multiply,
          });
        }
      } else if (o.type === "image") {
        let img = imgCache.get(o.img);
        if (!img) {
          const url = S.images[o.img];
          img = url.startsWith("data:image/jpeg") ? await doc.embedJpg(dataUrlToBytes(url)) : await doc.embedPng(dataUrlToBytes(url));
          imgCache.set(o.img, img);
        }
        const [x, y] = toPdf(...turn(o.x, o.y + o.h));
        page.drawImage(img, { x, y, width: o.w, height: o.h, rotate: objRot, opacity: o.opacity ?? 1 });
      } else if (o.type === "ink") {
        const sx = o.w / o.w0, sy = o.h / o.h0;
        const color = hexToRgb(o.color);
        const thickness = o.width * Math.min(sx, sy) || o.width;
        for (const stroke of o.strokes) {
          const pts = stroke.map(([px, py]) => toPdf(...turn(o.x + px * sx, o.y + py * sy)));
          if (pts.length === 1) pts.push([pts[0][0] + 0.01, pts[0][1]]);
          for (let k = 1; k < pts.length; k++) {
            page.drawLine({
              start: { x: pts[k - 1][0], y: pts[k - 1][1] },
              end: { x: pts[k][0], y: pts[k][1] },
              thickness, color, lineCap: LineCapStyle.Round,
            });
          }
        }
      } else if (o.type === "text") {
        const std = await getFont(o);
        const lines = o.str.split("\n");
        const laid = [];
        for (let li = 0; li < lines.length; li++) {
          // Split the line into runs: standard font (Latin) and the Unicode fallback.
          const runs = [];
          for (const ch of lines[li]) {
            const cp = ch.codePointAt(0);
            let font = std;
            let c = ch;
            if (!std.charset.has(cp)) {
              const fb = await getFallback(o.bold);
              if (fb.charset.has(cp)) font = fb;
              else { c = "?"; replacedChars = true; }
            }
            const last = runs[runs.length - 1];
            if (last && last.font === font) last.text += c;
            else runs.push({ font, text: c });
          }
          laid.push({ runs, width: runs.reduce((w, r) => w + r.font.f.widthOfTextAtSize(r.text, o.size), 0) });
        }
        // aligned within the box, which is as wide as the longest line (like on screen)
        const boxW = Math.max(0, ...laid.map((l) => l.width));
        for (let li = 0; li < laid.length; li++) {
          const { runs, width } = laid[li];
          const by = o.y + o.size * (LINE_HEIGHT * li + fontOf(o).baseline);
          let dx = o.align === "center" ? (boxW - width) / 2 : o.align === "right" ? boxW - width : 0;
          for (const run of runs) {
            const [x, y] = toPdf(...turn(o.x + dx, by));
            page.drawText(run.text, { x, y, size: o.size, font: run.font.f, color: hexToRgb(o.color), rotate: objRot, opacity: o.opacity ?? 1 });
            dx += run.font.f.widthOfTextAtSize(run.text, o.size);
          }
        }
      }
    }
  }

  await applyFormValues(doc, S.formValues || {}, {
    flatten: !!S.flattenForm,
    getFallbackFont: async () => (await getFallback(false)).f,
    StandardFonts,
  });

  return { bytes: await doc.save(), replacedChars };
}
