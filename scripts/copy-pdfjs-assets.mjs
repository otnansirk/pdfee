// Copy pdf.js font data and cMaps into public/ so they are bundled with the app.
// pdf.js must never fetch these from a CDN: the app works fully offline.
import { cpSync, mkdirSync } from "node:fs";
mkdirSync("public/pdfjs", { recursive: true });
for (const dir of ["cmaps", "standard_fonts"]) {
  cpSync(`node_modules/pdfjs-dist/${dir}`, `public/pdfjs/${dir}`, { recursive: true });
}
console.log("pdf.js assets copied to public/pdfjs");
