// "Gambar ke PDF": JPG/PNG photos and scans become PDF pages, one image per page.
// Images are embedded as they are (no recompression); phone photos are turned upright
// using their EXIF orientation.
import { degrees } from "pdf-lib";

const PAGE = { a4: [595.28, 841.89], letter: [612, 792] };
const MARGIN = { none: 0, small: 20, big: 48 };

/** EXIF orientation of a JPEG (1 = upright, 3 = 180°, 6 = 90° clockwise, 8 = 90° counter). */
export function jpegOrientation(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 4 < b.length) {
    if (b[i] !== 0xff) return 1;
    const marker = b[i + 1];
    const len = (b[i + 2] << 8) | b[i + 3];
    if (marker === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78 && b[i + 6] === 0x69 && b[i + 7] === 0x66) {
      const t = i + 10; // TIFF header
      const le = b[t] === 0x49;
      const u16 = (o) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
      const u32 = (o) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 2 ** 24 : b[o] * 2 ** 24 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]));
      const ifd = t + u32(t + 4);
      const n = u16(ifd);
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (u16(e) === 0x0112) return u16(e + 8) || 1;
      }
      return 1;
    }
    if (marker === 0xda) return 1; // image data starts: no EXIF
    i += 2 + len;
  }
  return 1;
}

const isPng = (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const isJpeg = (b) => b[0] === 0xff && b[1] === 0xd8;

/**
 * Append one page per image to a pdf-lib document.
 * @param {import("pdf-lib").PDFDocument} doc
 * @param {{bytes: Uint8Array, name: string}[]} files
 * @param {{size: "a4"|"letter"|"fit", margin: "none"|"small"|"big"}} opts
 * @returns {Promise<string[]>} names of files that could not be used
 */
export async function addImagePages(doc, files, opts) {
  const failed = [];
  for (const f of files) {
    let img, turn = 0;
    try {
      if (isJpeg(f.bytes)) {
        img = await doc.embedJpg(f.bytes);
        turn = { 3: 180, 6: 90, 8: 270 }[jpegOrientation(f.bytes)] || 0; // clockwise
      } else if (isPng(f.bytes)) {
        img = await doc.embedPng(f.bytes);
      } else throw new Error("format");
    } catch {
      failed.push(f.name);
      continue;
    }
    // size of the picture as it should appear (after turning upright), at 150 dpi
    const side = turn % 180 ? [img.height, img.width] : [img.width, img.height];
    const natural = side.map((px) => (px * 72) / 150);
    const m = MARGIN[opts.margin] ?? 20;
    let pw, ph;
    if (opts.size === "fit") {
      [pw, ph] = [natural[0] + 2 * m, natural[1] + 2 * m];
    } else {
      [pw, ph] = PAGE[opts.size] || PAGE.a4;
      if (natural[0] > natural[1]) [pw, ph] = [ph, pw]; // landscape picture → landscape page
    }
    const scale = Math.min((pw - 2 * m) / side[0], (ph - 2 * m) / side[1]);
    const bw = side[0] * scale, bh = side[1] * scale; // box on the page
    const bx = (pw - bw) / 2, by = (ph - bh) / 2;
    const page = doc.addPage([pw, ph]);
    // pdf-lib rotates around (x, y) counter-clockwise; place so the turned image fills the box
    if (turn === 90) page.drawImage(img, { x: bx, y: by + bh, width: bh, height: bw, rotate: degrees(-90) });
    else if (turn === 270) page.drawImage(img, { x: bx + bw, y: by, width: bh, height: bw, rotate: degrees(90) });
    else if (turn === 180) page.drawImage(img, { x: bx + bw, y: by + bh, width: bw, height: bh, rotate: degrees(180) });
    else page.drawImage(img, { x: bx, y: by, width: bw, height: bh });
  }
  return failed;
}
