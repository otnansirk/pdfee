// Highlight over text: marker colour around the glyphs, glyphs stay dark (multiply blend).
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { writeFileSync } from "node:fs";
import { buildPdf } from "../src/export.js";

const dir = process.argv[2];
const d = await PDFDocument.create();
const f = await d.embedFont(StandardFonts.Helvetica);
d.addPage([595, 842]).drawText("IIIIIIIIII teks penting", { x: 50, y: 742, size: 20, font: f });
const bytes = await d.save();
const pd = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
const S = {
  pdfPages: [await pd.getPage(1)], pages: [{ id: "a", src: 0, rot: 0 }], images: {},
  objects: [{ id: "h", page: "a", type: "highlight", color: "#fff176", x: 48, y: 80, w: 120, h: 26, w0: 120, h0: 26,
    rects: [{ x: 0, y: 0, w: 120, h: 26 }] }],
};
const { bytes: out } = await buildPdf(S, bytes, async () => ({}));
writeFileSync(`${dir}/hl.pdf`, out);
