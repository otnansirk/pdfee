import { PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList, PDFRef } from "pdf-lib";

// PDF form filling: real inputs are laid over the PDF's form fields (AcroForm widgets).
// Values are kept by field name and written into the PDF's own form when saving,
// optionally "flattened" so they can no longer be changed.

/** Read the fillable widgets of a pdf.js page. */
export async function loadWidgets(pdfPage) {
  const anns = await pdfPage.getAnnotations({ intent: "display" });
  return anns
    .filter((a) => a.subtype === "Widget" && a.fieldName && !a.hidden)
    .map((a) => {
      let kind = null;
      if (a.fieldType === "Tx") kind = a.multiLine ? "textarea" : "text";
      else if (a.fieldType === "Btn" && a.checkBox) kind = "checkbox";
      else if (a.fieldType === "Btn" && a.radioButton) kind = "radio";
      else if (a.fieldType === "Ch") kind = a.combo ? "select" : "list";
      if (!kind) return null;
      return {
        id: a.id,
        name: a.fieldName,
        kind,
        rect: a.rect,
        readOnly: !!a.readOnly,
        maxLen: a.maxLen || 0,
        align: a.textAlignment ?? 0,
        fontSize: a.defaultAppearanceData?.fontSize || 0,
        exportValue: a.exportValue ?? a.buttonValue ?? "Yes",
        options: (a.options || []).map((o) => ({ value: o.exportValue, label: o.displayValue ?? o.exportValue })),
        initial: normalize(kind, a),
      };
    })
    .filter(Boolean);
}

function normalize(kind, a) {
  const v = a.fieldValue;
  if (kind === "checkbox") return v != null && v !== "Off" && v === (a.exportValue ?? v);
  if (kind === "radio") return v && v !== "Off" ? v : null;
  if (kind === "select" || kind === "list") return Array.isArray(v) ? v[0] ?? "" : v ?? "";
  return v ?? "";
}

/**
 * Build the input for one widget.
 * @param {object} w widget from loadWidgets
 * @param {{x,y,w,h}} box view-space box at zoom 1
 * @param {number} zoom
 * @param {any} value current value
 * @param {(value:any) => void} onChange
 */
export function makeFieldEl(w, box, zoom, value, onChange) {
  const wrap = document.createElement("div");
  wrap.className = `fld fld-${w.kind}${w.readOnly ? " ro" : ""}`;
  wrap.dataset.name = w.name;
  wrap.dataset.export = w.exportValue;
  Object.assign(wrap.style, {
    left: `${box.x * zoom}px`, top: `${box.y * zoom}px`,
    width: `${box.w * zoom}px`, height: `${box.h * zoom}px`,
  });
  const auto = w.kind === "textarea" ? 11 : Math.max(6, Math.min(box.h * 0.68, 13));
  const fontSize = `${(w.fontSize || auto) * zoom}px`;
  let input;
  if (w.kind === "text" || w.kind === "textarea") {
    input = document.createElement(w.kind === "text" ? "input" : "textarea");
    input.value = value ?? "";
    if (w.maxLen) input.maxLength = w.maxLen;
    input.style.fontSize = fontSize;
    input.style.textAlign = ["left", "center", "right"][w.align] || "left";
    input.addEventListener("input", () => onChange(input.value));
  } else if (w.kind === "checkbox" || w.kind === "radio") {
    input = document.createElement("button");
    input.type = "button";
    const on = w.kind === "checkbox" ? !!value : value === w.exportValue;
    input.className = on ? "on" : "";
    input.setAttribute("aria-pressed", on);
    input.style.fontSize = `${Math.min(box.w, box.h) * zoom * 0.8}px`;
    input.textContent = w.kind === "checkbox" ? "✓" : "●";
    input.addEventListener("click", () => {
      if (w.readOnly) return;
      if (w.kind === "checkbox") onChange(!input.classList.contains("on"));
      else onChange(input.classList.contains("on") ? null : w.exportValue);
    });
  } else {
    input = document.createElement("select");
    if (w.kind === "list") input.size = Math.max(2, Math.min(w.options.length, Math.floor(box.h / 12)));
    for (const o of w.options) {
      const opt = document.createElement("option");
      opt.value = o.value;
      opt.textContent = o.label;
      input.appendChild(opt);
    }
    if (w.kind === "select" && !w.options.some((o) => o.value === value)) {
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = "";
      input.prepend(blank);
    }
    input.value = value ?? "";
    input.style.fontSize = fontSize;
    input.addEventListener("change", () => onChange(input.value));
  }
  if (w.readOnly) input.disabled = true;
  input.classList.add("fld-input");
  input.title = w.name;
  wrap.appendChild(input);
  return wrap;
}

/** Show a value change on every widget of the same field (radio groups, repeated fields). */
export function syncFieldEls(root, w, value) {
  root.querySelectorAll(`.fld[data-name="${CSS.escape(w.name)}"]`).forEach((el) => {
    const input = el.querySelector(".fld-input");
    if (el.classList.contains("fld-checkbox")) {
      input.classList.toggle("on", !!value);
    } else if (el.classList.contains("fld-radio")) {
      input.classList.toggle("on", value != null && value === el.dataset.export);
    } else if (input !== document.activeElement) {
      input.value = value ?? "";
    }
  });
}

/**
 * Write values into the PDF's form with pdf-lib (inside export).
 * @returns {Promise<boolean>} whether non-Latin characters needed the fallback font
 */
export async function applyFormValues(doc, values, { flatten, getFallbackFont, StandardFonts }) {
  const names = Object.keys(values);
  if (!names.length && !flatten) return;
  let form;
  try {
    form = doc.getForm();
  } catch {
    return;
  }
  let needsUnicode = false;
  for (const name of names) {
    const field = form.getFieldMaybe(name);
    if (!field) continue;
    const v = values[name];
    try {
      if (field instanceof PDFTextField) {
        field.setText(v || undefined);
        if (/[^\u0000-ÿ]/.test(v || "")) needsUnicode = true;
      } else if (field instanceof PDFCheckBox) {
        v ? field.check() : field.uncheck();
      } else if (field instanceof PDFRadioGroup) {
        // pdf.js reports widget "on" states; with an /Opt array these are indexes ("0", "1", ...).
        const opts = field.getOptions();
        const pick = opts.includes(v) ? v : /^\d+$/.test(v ?? "") && opts[+v] != null ? opts[+v] : v;
        if (pick) field.select(pick);
        else field.clear();
      } else if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
        if (v) field.select(v);
        else field.clear();
      }
    } catch (e) {
      console.warn("form field", name, e);
    }
  }
  const font = needsUnicode ? await getFallbackFont() : await doc.embedFont(StandardFonts.Helvetica);
  try {
    form.updateFieldAppearances(font);
  } catch (e) {
    console.warn("appearances", e);
  }
  if (flatten) {
    form.flatten({ updateFieldAppearances: false });
    // pdf-lib deletes the widgets but can leave them in a page's /Annots (when the widget has
    // no /P entry): drop those dangling references so the file stays valid.
    const ctx = doc.context;
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      if (!annots) continue;
      for (let i = annots.size() - 1; i >= 0; i--) {
        const ref = annots.get(i);
        if (ref instanceof PDFRef && !ctx.lookup(ref)) annots.remove(i);
      }
    }
  }
}
