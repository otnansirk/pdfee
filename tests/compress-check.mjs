// Compression: big photos shrink, text/forms/line art survive, pages look the same.
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
const dir = process.argv[2];
const d = await PDFDocument.create();
const f = await d.embedFont(StandardFonts.Helvetica);
const jpg = await d.embedJpg(readFileSync(`${dir}/big-photo.jpg`));
const png = await d.embedPng(readFileSync(`${dir}/big-photo.png`));
const art = await d.embedPng(readFileSync(`${dir}/lineart.png`));
let p = d.addPage([595, 842]);
p.drawText("Laporan foto lapangan", { x: 50, y: 790, size: 20, font: f });
p.drawImage(jpg, { x: 50, y: 420, width: 495, height: 330 });   // ~6.9 in wide
p.drawImage(png, { x: 50, y: 150, width: 240, height: 160 });   // small thumbnail
d.getForm().createTextField("catatan").addToPage(p, { x: 320, y: 200, width: 220, height: 22 });
d.getForm().getTextField("catatan").setText("Isi formulir tetap ada");
p = d.addPage([595, 842]);
p.drawText("Denah", { x: 50, y: 790, size: 20, font: f });
p.drawImage(art, { x: 100, y: 300, width: 400, height: 400 });
p.drawImage(jpg, { x: 400, y: 80, width: 120, height: 80 });     // same photo reused smaller
writeFileSync(`${dir}/big.pdf`, await d.save());
console.log("input:", (statSync(`${dir}/big.pdf`).size / 1024).toFixed(0), "KB");

// Same path as the app: editor export (pdf-lib) → Rust compress, for every level.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildPdf } from "../src/export.js";
const src = readFileSync(`${dir}/big.pdf`);
const pdf = await pdfjs.getDocument({ data: new Uint8Array(src), isEvalSupported: false }).promise;
const pdfPages = [await pdf.getPage(1), await pdf.getPage(2)];
const S = { pdfPages, pages: [{ id: "b", src: 1, rot: 0 }, { id: "a", src: 0, rot: 0 }], images: {}, formValues: { catatan: "Diubah lalu dikompres" },
  objects: [{ id: "t", page: "a", type: "text", str: "Disetujui ✓", x: 60, y: 60, w: 100, h: 14, size: 12, font: "Helvetica", color: "#c0262d" }] };
const fonts = async () => ({ regular: new Uint8Array(readFileSync("public/fonts/DejaVuSans.ttf")), bold: new Uint8Array(readFileSync("public/fonts/DejaVuSans-Bold.ttf")) });
const { bytes } = await buildPdf(S, new Uint8Array(src), fonts);
writeFileSync(`${dir}/big-edited.pdf`, bytes);
for (const l of [0, 1, 2]) {
  const out = execFileSync("src-tauri/target/release/examples/pdf_cli", ["compress", `${dir}/big-edited.pdf`, String(l), `${dir}/big-edited-${l}.pdf`]).toString().trim();
  const text = execFileSync("pdftotext", [`${dir}/big-edited-${l}.pdf`, "-"]).toString().replace(/\s+/g, " ").trim();
  const form = (await PDFDocument.load(readFileSync(`${dir}/big-edited-${l}.pdf`))).getForm().getTextField("catatan").getText();
  console.log(`level ${l}:`, out.split(" (")[0].replace(/"images.*$/, "").replace(/[{}"]/g, ""), "| text:", text, "| form:", form);
}
