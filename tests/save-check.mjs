// Full save pipeline: redact (Rust) → in-place edit (pdf-lib) → finalize (Rust).
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { execFileSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import { buildPdf, rectToUserSpace } from "../src/export.js";

const dir = process.argv[2];
const cli = (...a) => execFileSync("src-tauri/target/debug/examples/pdf_cli", a).toString().trim();

const src = await PDFDocument.create();
const f = await src.embedFont(StandardFonts.Helvetica);
const form = src.getForm();
for (const [i, txt] of ["Halaman satu NIK: 3171234567890001", "RAHASIA halaman dua", "Halaman tiga"].entries()) {
  const p = src.addPage([595, 842]);
  p.drawText(txt, { x: 50, y: 760, size: 12, font: f });
  if (i === 0) {
    const tf = form.createTextField("nama");
    tf.setText("Budi");
    tf.addToPage(p, { x: 50, y: 600, width: 200, height: 24 });
  }
}
const inBytes = await src.save();
writeFileSync(`${dir}/s-in.pdf`, inBytes);

const doc = await pdfjs.getDocument({ data: inBytes.slice(), isEvalSupported: false }).promise;
const pdfPages = [];
for (let i = 1; i <= doc.numPages; i++) pdfPages.push(await doc.getPage(i));

// Editor state: delete page 2, put page 3 first, cover the NIK on page 1, add a note.
const S = {
  pdfPages,
  pages: [{ id: "c", src: 2, rot: 0 }, { id: "a", src: 0, rot: 0 }],
  images: {},
  objects: [],
};
const nikX = 50 + f.widthOfTextAtSize("Halaman satu NIK: ", 12);
const cover = { id: "r1", page: "a", type: "rect", x: nikX - 1, y: 842 - 775, w: f.widthOfTextAtSize("3171234567890001", 12) + 2, h: 20, color: "#000000" };
S.objects.push(cover, { id: "t1", page: "a", type: "text", x: 50, y: 100, str: "Catatan baru", size: 12, font: "Helvetica", bold: false, italic: false, color: "#111111" });

const targets = [{ page: 0, ...rectToUserSpace(S, S.pages[1], cover), images: true, color: [0, 0, 0] }];
writeFileSync(`${dir}/s-targets.json`, JSON.stringify(targets));
console.log("redact:", cli("redact", `${dir}/s-in.pdf`, `${dir}/s-targets.json`, `${dir}/s-red.pdf`));
const { bytes } = await buildPdf(S, new Uint8Array(readFileSync(`${dir}/s-red.pdf`)));
writeFileSync(`${dir}/s-built.pdf`, bytes);
cli("finalize", `${dir}/s-built.pdf`, `${dir}/s-out.pdf`);

const out = await PDFDocument.load(readFileSync(`${dir}/s-out.pdf`));
console.log("pages:", out.getPageCount(), "| form fields kept:", out.getForm().getFields().map((x) => `${x.getName()}=${x.getText?.()}`).join(","));
