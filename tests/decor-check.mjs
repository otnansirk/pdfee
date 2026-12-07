// Watermark + page numbers in the saved PDF: text present, numbers right, look right.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { buildPdf } from "../src/export.js";
import { WM_DEFAULT, PN_DEFAULT } from "../src/decor.js";
const dir = process.argv[2];
const src = readFileSync(`${dir}/five.pdf`);
const pdf = await pdfjs.getDocument({ data: new Uint8Array(src), isEvalSupported: false }).promise;
const pdfPages = [];
for (let i = 1; i <= pdf.numPages; i++) pdfPages.push(await pdf.getPage(i));
const fonts = async () => ({ regular: new Uint8Array(readFileSync("public/fonts/DejaVuSans.ttf")), bold: new Uint8Array(readFileSync("public/fonts/DejaVuSans-Bold.ttf")) });
const S = {
  pdfPages, images: {}, objects: [], formValues: {},
  pages: pdfPages.map((_, i) => ({ id: `p${i}`, src: i, rot: i === 1 ? 90 : 0 })),
  watermark: { ...WM_DEFAULT, text: "RAHASIA ✓" },
  pageNumbers: { ...PN_DEFAULT, format: "halt", from: 2 },
};
writeFileSync(`${dir}/decor.pdf`, (await buildPdf(S, new Uint8Array(src), fonts)).bytes);
for (let p = 1; p <= 3; p++) {
  const t = execFileSync("pdftotext", ["-f", `${p}`, "-l", `${p}`, `${dir}/decor.pdf`, "-"]).toString().replace(/\s+/g, " ").trim();
  console.log(`page ${p}:`, t);
}
// extract pages 3-4 only: numbering keeps the whole-document numbers
const part = { ...S, allPages: S.pages, pages: S.pages.slice(2, 4) };
writeFileSync(`${dir}/decor-part.pdf`, (await buildPdf(part, new Uint8Array(src), fonts)).bytes);
console.log("part:", execFileSync("pdftotext", [`${dir}/decor-part.pdf`, "-"]).toString().match(/Halaman \d dari \d/g));
// tiled
S.watermark = { ...WM_DEFAULT, text: "DRAFT", layout: "tile", size: 40, color: "#1a3fb0" };
writeFileSync(`${dir}/decor-tile.pdf`, (await buildPdf(S, new Uint8Array(src), fonts)).bytes);
