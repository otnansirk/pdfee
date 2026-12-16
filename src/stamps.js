// Quick stamps: check marks, dates and rubber stamps ("DISETUJUI", "LUNAS", ...).
// Labels and stamp words are Indonesian here and go through t() when shown or placed, so a
// newly placed stamp is in the interface language.
// Marks and dates become normal text objects (crisp, editable); rubber stamps are drawn
// on a canvas once and placed as images.
import { ICONS } from "./icons.js";
import { t, lang } from "./i18n.js";

export const HIGHLIGHT_COLORS = ["#fff176", "#b9f6ca", "#ffc6dd", "#b3e5fc"];

const MONTHS = {
  id: ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"],
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
};

export function todayShort(d = new Date()) {
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
}
export function todayLong(d = new Date()) {
  return `${d.getDate()} ${(MONTHS[lang()] || MONTHS.id)[d.getMonth()]} ${d.getFullYear()}`;
}

const K = 3; // canvas pixels per PDF unit, for sharp previews/stamps
const SANS = "'Liberation Sans', Helvetica, Arial, 'DocsFallback', sans-serif";

/** Render a text mark to a PNG preview; returns its size in PDF units too. */
function textPreview({ str, size, color, bold }) {
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  const font = `${bold ? "bold " : ""}${size * K}px ${SANS}`;
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(str).width) + 2;
  const h = Math.ceil(size * 1.2 * K);
  c.width = w;
  c.height = h;
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  ctx.fillText(str, 1, h / 2);
  return { url: c.toDataURL("image/png"), width: w / K, height: h / K };
}

/** Draw a rubber stamp (rounded double border, bold caps, optional date line). */
export function rubberStamp(word, color, withDate) {
  const s = 4; // supersampling
  const main = 22 * s, small = 10 * s, padX = 14 * s, padY = 8 * s, gap = 3 * s;
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  ctx.font = `900 ${main}px ${SANS}`;
  const tw = ctx.measureText(word).width + word.length * 2 * s; // letter spacing
  const date = withDate ? todayLong() : "";
  ctx.font = `700 ${small}px ${SANS}`;
  const dw = date ? ctx.measureText(date).width : 0;
  const w = Math.ceil(Math.max(tw, dw) + padX * 2);
  const h = Math.ceil(padY * 2 + main + (date ? small + gap * 2 : 0));
  c.width = w;
  c.height = h;
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.globalAlpha = 0.9;
  const r = 8 * s;
  const rr = (x, y, ww, hh, rad) => {
    ctx.beginPath();
    ctx.roundRect(x, y, ww, hh, rad);
    ctx.stroke();
  };
  ctx.lineWidth = 3 * s;
  rr(1.5 * s, 1.5 * s, w - 3 * s, h - 3 * s, r);
  ctx.lineWidth = 1 * s;
  rr(5 * s, 5 * s, w - 10 * s, h - 10 * s, r - 3 * s);
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.font = `900 ${main}px ${SANS}`;
  if ("letterSpacing" in ctx) ctx.letterSpacing = `${2 * s}px`;
  ctx.fillText(word, w / 2 + s, padY + 1 * s);
  if (date) {
    if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
    ctx.font = `700 ${small}px ${SANS}`;
    ctx.fillText(date, w / 2, padY + main + gap * 1.5);
  }
  // Size in PDF units: the stamp is drawn at 22pt type.
  return { url: c.toDataURL("image/png"), width: w / s, height: h / s };
}

const MARKS = [
  { id: "check", label: "Centang", str: "✓", size: 18, color: "#137a3a", bold: true },
  { id: "cross", label: "Silang", str: "✗", size: 18, color: "#b01a1a", bold: true },
  { id: "dot", label: "Titik", str: "●", size: 10, color: "#111111", bold: false },
];
const CAPS = [
  { word: "DISETUJUI", color: "#137a3a" },
  { word: "DITOLAK", color: "#c0262d" },
  { word: "DITERIMA", color: "#1a3fb0" },
  { word: "LUNAS", color: "#137a3a" },
  { word: "SALINAN", color: "#5b6273" },
  { word: "RAHASIA", color: "#c0262d" },
];

/** Width × height in PDF units for a custom stamp: about the size of a real office stamp (≈4 cm). */
export function customStampSize(st) {
  const k = Math.min(150 / st.w, 113 / st.h);
  return { width: st.w * k, height: st.h * k };
}

/**
 * Build the stamp menu. `onCustom()` opens the "Stempel custom" dialog (the office's own stamps).
 * `onPick(def)` gets
 *   {kind: "text", str, size, color, bold, url, width, height, label} or
 *   {kind: "image", url, width, height, label}.
 */
export function setupStampMenu(menu, onPick, onCustom) {
  const withDate = () => menu.querySelector("#stamp-date")?.checked ?? true;

  function render() {
    const short = todayShort(), long = todayLong();
    menu.innerHTML = `
      <div class="stamp-sec">${t("Tanda")}</div>
      <div class="stamp-row">${MARKS.map((m) => `
        <button class="stamp-mark" data-mark="${m.id}" style="color:${m.color}" data-tip="${t(m.label)}">${m.str}</button>`).join("")}
      </div>
      <div class="stamp-sec">${t("Tanggal hari ini")}</div>
      <button class="stamp-line" data-date="short"><span class="stamp-date">${short}</span></button>
      <button class="stamp-line" data-date="long"><span class="stamp-date">${long}</span></button>
      <div class="stamp-sec">${t("Cap")} <label class="chk"><input id="stamp-date" type="checkbox" checked /> ${t("dengan tanggal")}</label></div>
      <div class="stamp-caps">${CAPS.map((c, i) => `
        <button class="stamp-cap" data-cap="${i}" style="--c:${c.color}">${t(c.word)}</button>`).join("")}
      </div>
      <button class="stamp-custom" data-custom>${ICONS.stamp}<span>${t("Stempel custom")}</span></button>
      <p class="stamp-hint">${ICONS.select} ${t("Shift+klik saat menempatkan untuk menempel berkali-kali.")}</p>`;
  }

  menu.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    let def = null;
    if (b.dataset.custom !== undefined) {
      menu.classList.add("hidden");
      return onCustom();
    }
    if (b.dataset.mark) {
      const m = MARKS.find((x) => x.id === b.dataset.mark);
      def = { kind: "text", ...m, label: t(m.label), ...textPreview(m) };
    } else if (b.dataset.date) {
      const d = { str: b.dataset.date === "short" ? todayShort() : todayLong(), size: 11, color: "#111111", bold: false };
      def = { kind: "text", label: t("tanggal"), ...d, ...textPreview(d) };
    } else if (b.dataset.cap) {
      const c = CAPS[+b.dataset.cap];
      const word = t(c.word);
      def = { kind: "image", label: t("cap {word}", { word }), ...rubberStamp(word, c.color, withDate()) };
    }
    if (def) {
      menu.classList.add("hidden");
      onPick(def);
    }
  });

  return {
    toggle() {
      if (menu.classList.contains("hidden")) render();
      menu.classList.toggle("hidden");
    },
    close() { menu.classList.add("hidden"); },
  };
}
