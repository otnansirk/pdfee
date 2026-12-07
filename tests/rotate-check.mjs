// Rotated objects: an image turned 90° keeps its centre and swaps its extent; text keeps its angle.
import { PDFDocument } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { buildPdf } from "../src/export.js";

const dir = process.argv[2];
const d = await PDFDocument.create();
d.addPage([400, 400]);
const bytes = await d.save();
const png = "data:image/png;base64," + readFileSync(`${dir}/photo.png`).toString("base64"); // solid 400x200
const pd = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
const S = {
  pdfPages: [await pd.getPage(1)], pages: [{ id: "a", src: 0, rot: 0 }], images: { i: png },
  objects: [
    { id: "img", page: "a", type: "image", img: "i", x: 150, y: 175, w: 100, h: 50, angle: 90 }, // centre (200,200)
    { id: "t", page: "a", type: "text", x: 40, y: 40, w: 60, h: 14.4, str: "Miring", size: 12, font: "Helvetica", bold: false, italic: false, color: "#000000", angle: 30 },
  ],
};
const { bytes: out } = await buildPdf(S, bytes, async () => ({}));
writeFileSync(`${dir}/rot.pdf`, out);
const pg = await (await pdfjs.getDocument({ data: out, isEvalSupported: false }).promise).getPage(1);
const vp = pg.getViewport({ scale: 1 });
const it = (await pg.getTextContent()).items.find((i) => i.str === "Miring");
const tx = pdfjs.Util.transform(vp.transform, it.transform);
console.log("text angle on screen (deg, clockwise):", Math.round((Math.atan2(tx[1], tx[0]) * 180) / Math.PI));
