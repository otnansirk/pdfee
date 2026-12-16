// Interface language: Indonesian (the text written in the code) or English.
//
// t("Teks Indonesia", { n: 3 }) returns the text in the current language. The Indonesian text is
// the key; the English dictionaries map it to English. "{name}" in a text is replaced by vars.name.
// A text without an English entry stays Indonesian (and is reported once in the console in dev).
//
// The static markup of index.html is translated by translateDom(); everything built by code calls
// t() when it is built, so it is in the language of that moment. setLang() re-translates the
// static markup and tells listeners (onLangChange) to rebuild what they show.
import EN_MAIN from "./i18n/en-main.js";
import EN_MODULES from "./i18n/en-modules.js";

const EN = { ...EN_MAIN, ...EN_MODULES };
const KEY = "pdfee-lang";
const listeners = new Set();
const missing = new Set();

function detect() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "id" || saved === "en") return saved;
  } catch {}
  const sys = (navigator.languages?.[0] || navigator.language || "en").toLowerCase();
  return sys.startsWith("id") || sys.startsWith("ms") ? "id" : "en";
}

let current = detect();
document.documentElement.lang = current;

export const lang = () => current;

export function t(id, vars) {
  let s = id;
  if (current === "en") {
    if (id in EN) s = EN[id];
    else if (import.meta.env?.DEV && !missing.has(id)) {
      missing.add(id);
      console.warn("[i18n] no English for:", id);
    }
  }
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  return s;
}

/**
 * Text with a count. Indonesian has no plural; English does, so the dictionary may hold a
 * singular form under "<id>#1": tp(n, "{n} halaman dipilih") with
 * { "{n} halaman dipilih": "{n} pages selected", "{n} halaman dipilih#1": "{n} page selected" }.
 */
export function tp(n, id, vars = {}) {
  const v = { n, ...vars };
  if (current === "en" && n === 1 && `${id}#1` in EN) return t(`${id}#1`, v);
  return t(id, v);
}

/** Error text from the Rust side or the system, in the current language when known. */
export function tErr(e) {
  const msg = String(e?.message || e || "");
  if (current !== "en") return msg;
  if (msg in EN) return EN[msg];
  // "Prefix: detail" messages (e.g. "PDF tidak bisa dibaca: …")
  const i = msg.indexOf(": ");
  if (i > 0 && `${msg.slice(0, i)}: {e}` in EN) return t(`${msg.slice(0, i)}: {e}`, { e: msg.slice(i + 2) });
  return msg;
}

// ---- static markup
const ATTRS = ["data-tip", "title", "placeholder", "aria-label"];
let reverse = null; // English → Indonesian, to translate back when switching to Indonesian
const source = (text) => {
  if (!reverse) reverse = Object.fromEntries(Object.entries(EN).filter(([, v]) => !v.includes("{")).map(([k, v]) => [v, k]));
  return reverse[text] ?? text;
};
const translateText = (text) => {
  const trimmed = text.trim();
  if (!trimmed) return text;
  const id = source(trimmed);
  const out = t(id);
  return out === trimmed ? text : text.replace(trimmed, out);
};

export function translateDom(root = document.body) {
  // an element can name its key when the same Indonesian word needs different English
  // (data-i18n="<key>"; the element's own text is the Indonesian)
  for (const el of root.querySelectorAll("[data-i18n]")) {
    el.dataset.i18nId ??= el.textContent;
    el.textContent = current === "en" ? t(el.dataset.i18n) : el.dataset.i18nId;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest("script, style, kbd, #pages, [data-no-i18n], [data-i18n]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const v = translateText(n.nodeValue);
    if (v !== n.nodeValue) n.nodeValue = v;
  }
  for (const el of root.querySelectorAll(ATTRS.map((a) => `[${a}]`).join(","))) {
    if (el.closest("#pages, [data-no-i18n]")) continue;
    for (const a of ATTRS) {
      const v = el.getAttribute(a);
      if (v) {
        const nv = translateText(v);
        if (nv !== v) el.setAttribute(a, nv);
      }
    }
  }
}

export function setLang(l) {
  if (l === current || (l !== "id" && l !== "en")) return;
  current = l;
  document.documentElement.lang = l;
  try { localStorage.setItem(KEY, l); } catch {}
  translateDom();
  listeners.forEach((f) => f(l));
}

export const onLangChange = (f) => listeners.add(f);
