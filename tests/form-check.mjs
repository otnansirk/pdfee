// Form filling: widgets are read like the editor does, values written back, optionally flattened.
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { buildPdf } from "../src/export.js";
import { loadWidgets } from "../src/forms.js";

const dir = process.argv[2];
const d = await PDFDocument.create();
const page = d.addPage([595, 842]);
const form = d.getForm();
const f = await d.embedFont(StandardFonts.Helvetica);
page.drawText("Nama:", { x: 50, y: 760, size: 12, font: f });
form.createTextField("nama").addToPage(page, { x: 110, y: 752, width: 200, height: 22 });
form.createCheckBox("setuju").addToPage(page, { x: 50, y: 700, width: 16, height: 16 });
const g = form.createRadioGroup("jk");
g.addOptionToPage("L", page, { x: 50, y: 650, width: 14, height: 14 });
g.addOptionToPage("P", page, { x: 90, y: 650, width: 14, height: 14 });
const dd = form.createDropdown("kota");
dd.addOptions(["Jakarta", "Bandung", "Surabaya"]);
dd.addToPage(page, { x: 50, y: 600, width: 150, height: 22 });
const bytes = await d.save();

const pg = await (await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise).getPage(1);
const widgets = await loadWidgets(pg);
console.log("widgets:", widgets.map((w) => `${w.name}:${w.kind}${w.kind === "radio" ? "=" + w.exportValue : ""}`).join(", "));

const fonts = async () => ({ regular: new Uint8Array(readFileSync("public/fonts/DejaVuSans.ttf")), bold: new Uint8Array(readFileSync("public/fonts/DejaVuSans-Bold.ttf")) });
const S = { pdfPages: [pg], pages: [{ id: "a", src: 0, rot: 0 }], images: {}, objects: [],
  formValues: { nama: "Siti Ŕahma ✓", setuju: true, jk: widgets.find((w) => w.name === "jk" && w.exportValue !== "0").exportValue, kota: "Bandung" } };
for (const flatten of [false, true]) {
  S.flattenForm = flatten;
  const { bytes: out } = await buildPdf(S, bytes, fonts);
  const name = `${dir}/form-${flatten ? "flat" : "fill"}.pdf`;
  writeFileSync(name, out);
  const back = (await PDFDocument.load(out)).getForm();
  const fields = back.getFields();
  if (!flatten) {
    console.log("filled  :", `nama=${back.getTextField("nama").getText()}`, `setuju=${back.getCheckBox("setuju").isChecked()}`,
      `jk=${back.getRadioGroup("jk").getSelected()}`, `kota=${back.getDropdown("kota").getSelected()}`);
  } else {
    console.log("flatten : fields left =", fields.length, "| page text:", JSON.stringify(execFileSync("pdftotext", [name, "-"]).toString().replace(/\s+/g, " ").trim()));
  }
}
