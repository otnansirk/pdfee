// Builds a PDF with a table (lines + fill) and several text styles, picks text runs with
// pdf.js like the editor does, strips them with the Rust CLI, then checks the result.
import { PDFDocument, StandardFonts, rgb, degrees } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { execFileSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";

const dir = process.argv[2];
const src = await PDFDocument.create();
const f = await src.embedFont(StandardFonts.Helvetica);
const p = src.addPage([595, 842]);
p.drawRectangle({ x: 40, y: 640, width: 400, height: 120, color: rgb(0.9, 0.95, 1), borderColor: rgb(0, 0, 0), borderWidth: 1 });
p.drawLine({ start: { x: 40, y: 700 }, end: { x: 440, y: 700 }, thickness: 1 });
p.drawText("Nama: Budi Santoso", { x: 50, y: 720, size: 14, font: f });
p.drawText("Alamat: Jakarta", { x: 50, y: 680, size: 14, font: f, color: rgb(0.8, 0, 0) });
p.drawText("Tetap ada", { x: 50, y: 650, size: 12, font: f });
const p2 = src.addPage([595, 842]);
p2.setRotation(degrees(90));
p2.drawText("Halaman diputar", { x: 100, y: 500, size: 18, font: f });
const bytes = await src.save();
writeFileSync(`${dir}/in.pdf`, bytes);

const doc = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
const targets = [];
for (const [pi, want] of [[0, "Nama: Budi Santoso"], [0, "Alamat: Jakarta"], [1, "Halaman diputar"]]) {
  const page = await doc.getPage(pi + 1);
  const tc = await page.getTextContent();
  const it = tc.items.find((i) => i.str === want);
  const [a, b, c, d, e, g] = it.transform;
  const len = Math.hypot(a, b);
  targets.push({ page: pi, x: e, y: g, dx: a / len, dy: b / len, size: Math.hypot(c, d), width: it.width });
}
writeFileSync(`${dir}/targets.json`, JSON.stringify(targets));
console.log(execFileSync("src-tauri/target/debug/examples/strip_cli", [`${dir}/in.pdf`, `${dir}/targets.json`, `${dir}/out.pdf`]).toString().trim());

const out = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(`${dir}/out.pdf`)), isEvalSupported: false }).promise;
for (let i = 1; i <= out.numPages; i++) {
  const pg = await out.getPage(i);
  const tc = await pg.getTextContent();
  const ops = await pg.getOperatorList();
  console.log(`page ${i} text left:`, JSON.stringify(tc.items.map((x) => x.str).filter((s) => s.trim())), "drawing ops:", ops.fnArray.length);
}
