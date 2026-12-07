// Text with symbols and non-Latin scripts must survive saving (fallback font), and positions
// of runs must follow each other without gaps or overlaps.
import { PDFDocument } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { buildPdf } from "../src/export.js";

const dir = process.argv[2];
const src = await PDFDocument.create();
src.addPage([595, 842]);
const bytes = await src.save();
const pd = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
const S = {
  pdfPages: [await pd.getPage(1)],
  pages: [{ id: "a", src: 0, rot: 0 }],
  images: {},
  objects: [
    { id: "t", page: "a", type: "text", x: 50, y: 100, size: 14, font: "Helvetica", bold: false, italic: false, color: "#000000",
      str: "Setuju ✓ Tolak ✗ • panah → Ωμέγα Привет Rp 1.000 – “kutip” 😀 中文" },
    { id: "b", page: "a", type: "text", x: 50, y: 140, size: 14, font: "Times", bold: true, italic: false, color: "#000000", str: "Tebal ✓ ✔ ☐ ☑" },
  ],
};
const load = async () => ({
  regular: new Uint8Array(readFileSync("public/fonts/DejaVuSans.ttf")),
  bold: new Uint8Array(readFileSync("public/fonts/DejaVuSans-Bold.ttf")),
});
const { bytes: out, replacedChars } = await buildPdf(S, bytes, load);
writeFileSync(`${dir}/u-out.pdf`, out);
console.log("size:", out.length, "bytes | replacedChars:", replacedChars);
