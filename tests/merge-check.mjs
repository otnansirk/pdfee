// Merge another PDF + a blank page into the working document, reorder, save; then extract.
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { execFileSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import { buildPdf } from "../src/export.js";

const dir = process.argv[2];
const cli = (...a) => execFileSync("src-tauri/target/debug/examples/pdf_cli", a).toString().trim();
async function make(labels, size) {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  for (const l of labels) d.addPage(size).drawText(l, { x: 50, y: 500, size: 20, font: f });
  return d.save();
}
const a = await make(["Dokumen A hal 1", "Dokumen A hal 2"], [595, 842]);
const b = await make(["Dokumen B hal 1", "Dokumen B hal 2"], [842, 595]); // landscape

// What appendToDocument() does in the app:
const base = await PDFDocument.load(a, { updateMetadata: false });
const other = await PDFDocument.load(b, { updateMetadata: false });
(await base.copyPages(other, other.getPageIndices())).forEach((p) => base.addPage(p));
base.addPage([595, 842]); // blank
const merged = await base.save({ useObjectStreams: false });

const pd = await pdfjs.getDocument({ data: merged.slice(), isEvalSupported: false }).promise;
const pdfPages = [];
for (let i = 1; i <= pd.numPages; i++) pdfPages.push(await pd.getPage(i));

async function save(pages, name) {
  const S = { pdfPages, pages, images: {}, objects: [] };
  const { bytes } = await buildPdf(S, merged, async () => ({}));
  writeFileSync(`${dir}/${name}-built.pdf`, bytes);
  cli("finalize", `${dir}/${name}-built.pdf`, `${dir}/${name}.pdf`);
  const txt = execFileSync("pdftotext", [`${dir}/${name}.pdf`, "-"]).toString().split("\f").map((t) => t.trim() || "(kosong)");
  const sizes = (await PDFDocument.load(readFileSync(`${dir}/${name}.pdf`))).getPages().map((p) => `${p.getWidth()}x${p.getHeight()}`);
  console.log(name.padEnd(8), JSON.stringify(txt.filter((_, i) => i < sizes.length)), sizes.join(" "));
}
// Order: B1, A1, blank, B2  (A2 left out)
await save([{ id: "1", src: 2, rot: 0 }, { id: "2", src: 0, rot: 0 }, { id: "3", src: 4, rot: 0 }, { id: "4", src: 3, rot: 0 }], "merged");
// Extract only A2
await save([{ id: "x", src: 1, rot: 0 }], "extract");
