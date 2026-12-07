import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { readFileSync } from "node:fs";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildPdf } from "../src/export.js";

// Source: page 1 normal A4, page 2 already /Rotate 90, page 3 normal (will be user-rotated 90)
const src = await PDFDocument.create();
const f = await src.embedFont(StandardFonts.Helvetica);
for (let i = 0; i < 3; i++) {
  const p = src.addPage([595, 842]);
  p.drawText(`Halaman asli ${i + 1}`, { x: 50, y: 780, size: 14, font: f });
}
src.getPage(1).setRotation(degrees(90));
const bytes = await src.save();

const doc = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
const pdfPages = [];
for (let i = 1; i <= doc.numPages; i++) pdfPages.push(await doc.getPage(i));

// 1x1 transparent PNG
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const S = {
  bytes, pdfPages,
  // reorder: page3 first (user-rotated 90), then page2 (orig rotate 90), page1 deleted
  pages: [{ id: "a", src: 2, rot: 90 }, { id: "b", src: 1, rot: 0 }],
  images: { i1: png },
  objects: [
    { id: "o1", page: "a", type: "text", x: 100, y: 200, str: "Halo Dunia\nBaris dua", size: 20, font: "Helvetica", bold: false, italic: false, color: "#ff0000" },
    { id: "o2", page: "a", type: "rect", x: 10, y: 10, w: 50, h: 20, color: "#ffffff" },
    { id: "o3", page: "b", type: "text", x: 300, y: 100, str: "Rotated orig ✓ é", size: 12, font: "Times", bold: true, italic: false, color: "#000000" },
    { id: "o4", page: "b", type: "image", img: "i1", x: 400, y: 300, w: 120, h: 40 },
    { id: "o5", page: "b", type: "ink", x: 50, y: 50, w: 100, h: 50, w0: 50, h0: 25, width: 2, color: "#0000ff", strokes: [[[0, 0], [50, 25]]] },
  ],
};
const { bytes: out, replacedChars } = await buildPdf(S, bytes, async () => ({ regular: new Uint8Array(readFileSync("public/fonts/DejaVuSans.ttf")), bold: new Uint8Array(readFileSync("public/fonts/DejaVuSans-Bold.ttf")) }));
console.log("saved bytes:", out.length, "replacedChars:", replacedChars);

const res = await pdfjs.getDocument({ data: out, isEvalSupported: false }).promise;
console.log("pages:", res.numPages);
for (let i = 1; i <= res.numPages; i++) {
  const pg = await res.getPage(i);
  const vp = pg.getViewport({ scale: 1 });
  const tc = await pg.getTextContent();
  console.log(`-- page ${i} rotate=${pg.rotate} view=${vp.width}x${vp.height}`);
  for (const it of tc.items) {
    if (!it.str.trim()) continue;
    const tx = pdfjs.Util.transform(vp.transform, it.transform);
    const size = Math.hypot(tx[2], tx[3]);
    console.log(`   "${it.str}" view x=${tx[4].toFixed(1)} baseline=${tx[5].toFixed(1)} angle=${(Math.atan2(tx[1], tx[0]) * 180 / Math.PI).toFixed(0)} size=${size.toFixed(1)}`);
  }
}
