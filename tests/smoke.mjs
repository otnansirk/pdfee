// Cross-platform smoke test (Linux, Windows, macOS): only Node + the Rust pdf_cli example,
// no poppler/Python. Checks the core promises of the app end to end:
//   export (text, watermark, page numbers) → redaction really removes text → compress keeps
//   the content → password lock needs the password → our own decrypt opens it again.
// Usage: node tests/smoke.mjs <work dir>     (build first: cargo build --release --example pdf_cli)
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { buildPdf } from "../src/export.js";
import { WM_DEFAULT, PN_DEFAULT } from "../src/decor.js";

const dir = process.argv[2] || "smoke-out";
mkdirSync(dir, { recursive: true });
const cli = join("src-tauri", "target", "release", "examples", process.platform === "win32" ? "pdf_cli.exe" : "pdf_cli");
const run = (...args) => execFileSync(cli, args).toString().trim();
const fonts = async () => ({
  regular: new Uint8Array(readFileSync("public/fonts/DejaVuSans.ttf")),
  bold: new Uint8Array(readFileSync("public/fonts/DejaVuSans-Bold.ttf")),
});
let failed = 0;
const check = (name, ok, info = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${info ? ` (${info})` : ""}`);
  if (!ok) failed++;
};
async function textOf(bytes, password) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), password, isEvalSupported: false }).promise;
  let out = "";
  for (let i = 1; i <= doc.numPages; i++) {
    out += (await (await doc.getPage(i)).getTextContent()).items.map((it) => it.str).join(" ") + "\n";
  }
  return { text: out, pages: doc.numPages };
}

// 1. a source document
const src = await PDFDocument.create();
const f = await src.embedFont(StandardFonts.Helvetica);
for (let i = 1; i <= 3; i++) {
  const p = src.addPage([595, 842]);
  p.drawText(`Halaman ${i} RAHASIA-${i}23 nama Budi`, { x: 50, y: 780, size: 14, font: f });
}
const srcBytes = await src.save();

// 2. export like the editor does
const pd = await pdfjs.getDocument({ data: srcBytes.slice(), isEvalSupported: false }).promise;
const pdfPages = [await pd.getPage(1), await pd.getPage(2), await pd.getPage(3)];
const S = {
  pdfPages, images: {}, formValues: {},
  pages: [{ id: "a", src: 0, rot: 0 }, { id: "b", src: 1, rot: 90 }, { id: "c", src: 2, rot: 0 }],
  objects: [{ id: "t", page: "a", type: "text", str: "Disetujui ✓", x: 60, y: 120, w: 100, h: 14, size: 12, font: "Helvetica", color: "#c0262d" }],
  watermark: { ...WM_DEFAULT, text: "DRAFT" },
  pageNumbers: { ...PN_DEFAULT, format: "nt" },
};
const { bytes: edited } = await buildPdf(S, srcBytes, fonts);
writeFileSync(join(dir, "edited.pdf"), edited);
const e = await textOf(edited);
check("export: added text", e.text.includes("Disetujui"));
check("export: watermark", e.text.includes("DRAFT"));
check("export: page numbers", e.text.includes("1 / 3") && e.text.includes("3 / 3"));

// 3. redaction removes the text under the box for real
const box = { page: 0, x0: 40, y0: 770, x1: 560, y1: 800, images: true, color: [0, 0, 0] };
writeFileSync(join(dir, "targets.json"), JSON.stringify([box]));
run("redact", join(dir, "edited.pdf"), join(dir, "targets.json"), join(dir, "redacted.pdf"));
const r = await textOf(readFileSync(join(dir, "redacted.pdf")));
check("redact: text under the box is gone", !r.text.includes("RAHASIA-123"));
check("redact: other pages untouched", r.text.includes("RAHASIA-223") && r.text.includes("RAHASIA-323"));

// 4. compress keeps the content
run("compress", join(dir, "redacted.pdf"), "1", join(dir, "small.pdf"));
const c = await textOf(readFileSync(join(dir, "small.pdf")));
check("compress: pages and text kept", c.pages === 3 && c.text.includes("Disetujui"), `${c.pages} pages`);

// 5. password lock
run("protect", join(dir, "small.pdf"), "Rahasia#2026", "print", join(dir, "locked.pdf"));
let needsPassword = false;
try {
  await textOf(readFileSync(join(dir, "locked.pdf")));
} catch (err) {
  needsPassword = err?.name === "PasswordException";
}
check("protect: cannot open without password", needsPassword);
const l = await textOf(readFileSync(join(dir, "locked.pdf")), "Rahasia#2026");
check("protect: opens with the password", l.text.includes("Disetujui"));
check("decrypt: PDFee reopens it", run("decrypt", join(dir, "locked.pdf"), "Rahasia#2026", join(dir, "unlocked.pdf")) === "decrypted");
check("decrypt: wrong password refused", run("decrypt", join(dir, "locked.pdf"), "salah", join(dir, "x.pdf")).includes("WRONG_PASSWORD"));

console.log(failed ? `\n${failed} check(s) failed` : "\nall smoke checks passed");
process.exit(failed ? 1 : 0);
