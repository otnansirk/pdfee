// Images to PDF: EXIF-rotated phone photos come out upright, landscape gets a landscape page.
import { PDFDocument } from "pdf-lib";
import { readFileSync, writeFileSync } from "node:fs";
import { addImagePages, jpegOrientation } from "../src/images.js";
const dir = process.argv[2];
const names = ["up.png", "exif6.jpg", "exif8.jpg", "exif3.jpg", "land.jpg"];
const files = names.map((n) => ({ name: n, bytes: new Uint8Array(readFileSync(`${dir}/${n}`)) }));
console.log("orientation:", files.map((f) => `${f.name}=${jpegOrientation(f.bytes)}`).join(" "));
const doc = await PDFDocument.create();
const failed = await addImagePages(doc, [...files, { name: "bad.png", bytes: new Uint8Array([1, 2, 3]) }], { size: "a4", margin: "small" });
console.log("failed:", failed, "| pages:", doc.getPages().map((p) => p.getSize()).map(({ width, height }) => `${Math.round(width)}x${Math.round(height)}`).join(" "));
writeFileSync(`${dir}/images.pdf`, await doc.save());
