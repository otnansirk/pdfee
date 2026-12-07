// End-to-end check of the Rust redaction engine on a document that looks like a real form.
import { PDFDocument, StandardFonts, rgb, PDFOperator, PDFOperatorNames as Ops, PDFArray, PDFNumber, PDFHexString } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { execFileSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";

const dir = process.argv[2];
const cli = (...a) => execFileSync("src-tauri/target/debug/examples/pdf_cli", a).toString().trim();
const doc = await PDFDocument.create();
const f = await doc.embedFont(StandardFonts.Helvetica);
const jpg = await doc.embedJpg(readFileSync(`${dir}/photo.jpg`));
const png = await doc.embedPng(readFileSync(`${dir}/photo.png`));

const p = doc.addPage([595, 842]);
p.drawLine({ start: { x: 40, y: 700 }, end: { x: 550, y: 700 }, thickness: 1 });
p.drawText("Nama: Budi Santoso NIK: 3171234567890001 Kota: Jakarta", { x: 50, y: 720, size: 12, font: f });
// A TJ with kerning numbers, like Word/LibreOffice output
const fontName = p.node.normalizedEntries().Resources.lookup(doc.context.obj("Font")) ? null : null;
p.drawImage(jpg, { x: 50, y: 450, width: 200, height: 100 });
p.drawImage(png, { x: 300, y: 450, width: 200, height: 100 });
const p2 = doc.addPage([595, 842]);
p2.drawText("RAHASIA halaman yang akan dihapus", { x: 50, y: 700, size: 14, font: f });
writeFileSync(`${dir}/r-in.pdf`, await doc.save({ useObjectStreams: false }));

// Find "3171234567890001" with pdf.js: measure where the number sits inside the run.
const pd = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(`${dir}/r-in.pdf`)), isEvalSupported: false }).promise;
const pg = await pd.getPage(1);
const it = (await pg.getTextContent()).items.find((i) => i.str.includes("NIK"));
const pre = "Nama: Budi Santoso NIK: ";
const x0 = 50 + f.widthOfTextAtSize(pre, 12) - 1;
const x1 = 50 + f.widthOfTextAtSize(pre + "3171234567890001", 12) + 1;
const targets = [
  { page: 0, x0, y0: 715, x1, y1: 735, images: true, color: [0, 0, 0] },      // NIK only
  { page: 0, x0: 100, y0: 480, x1: 150, y1: 520, images: true, color: [0, 0, 0] }, // part of the JPEG
  { page: 0, x0: 350, y0: 480, x1: 400, y1: 520, images: true, color: [0, 0, 0] }, // part of the PNG
];
writeFileSync(`${dir}/targets.json`, JSON.stringify(targets));
console.log("report:", cli("redact", `${dir}/r-in.pdf`, `${dir}/targets.json`, `${dir}/r-out.pdf`));

const before = it.transform;
const pd2 = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(`${dir}/r-out.pdf`)), isEvalSupported: false }).promise;
const items = (await (await pd2.getPage(1)).getTextContent()).items.filter((i) => i.str.trim());
console.log("text after:", JSON.stringify(items.map((i) => [i.str, +i.transform[4].toFixed(1)])));
console.log("orig run starts at x =", before[4]);
