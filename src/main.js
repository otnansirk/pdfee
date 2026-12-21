import * as pdfjsLib from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog, ask } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { buildPdf, rectToUserSpace, hexToBytes } from "./export.js";
import { setupSignatureDialog } from "./signature.js";
import { FONTS, LINE_HEIGHT, guessFont, fontOf, hasItalic, styleKey } from "./fonts.js";
import { ICONS, hydrateIcons } from "./icons.js";
import { setupStampMenu, customStampSize, HIGHLIGHT_COLORS } from "./stamps.js";
import { loadWidgets, makeFieldEl, syncFieldEls } from "./forms.js";
import { watermarkDialog, pageNumberDialog, splitDialog, protectDialog, imagesDialog, aboutDialog, customStampDialog, exportImagesDialog } from "./tools.js";
import { decorItems, measureCss } from "./decor.js";
import { addImagePages } from "./images.js";
import { pasFotoDialog } from "./pasfoto.js";
import { scannerDialog, newScanItem } from "./scanner.js";
import { renderScan } from "./scan.js";
import { t as tr, tp, tErr, lang, setLang, onLangChange, translateDom } from "./i18n.js";
import { openUrl } from "@tauri-apps/plugin-opener";

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
// Paths come from the OS: "/" on Linux and macOS, "\\" on Windows.
const dirname = (p) => p.replace(/[\\/][^\\/]*$/, "");
const joinPath = (dir, name) => `${dir}${dir.includes("\\") && !dir.includes("/") ? "\\" : "/"}${name}`;
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** Shortcut labels as Mac users know them: Ctrl+Z becomes the Command symbol. */
const keys = (s) => (IS_MAC ? s.replace(/Ctrl\+/g, "⌘").replace(/Shift\+/g, "⇧").replace(/\bAlt\b/g, "⌥") : s);
const PDFJS_OPTS = {
  cMapUrl: "/pdfjs/cmaps/",
  cMapPacked: true,
  standardFontDataUrl: "/pdfjs/standard_fonts/",
  isEvalSupported: false,
  enableXfa: false,
};
const COLORS = ["#111111", "#1a3fb0", "#b01a1a", "#137a3a", "#7a7f8c", "#ffffff"];

// ---------------------------------------------------------------------------
// State. Object coordinates are "view units at zoom 1" of the page as displayed
// (after rotation); export.js converts them to PDF space.
// ---------------------------------------------------------------------------
const S = {
  bytes: null,        // original PDF bytes (never modified)
  workBytes: null,    // original with removed text runs (see strip.rs)
  origPages: [],      // pdf.js pages of the original (for finding text)
  origDoc: null,      // pdf.js doc of the original bytes
  pdf: null,          // pdf.js doc of workBytes (what is displayed)
  srcVersion: [],     // per original page: bumps when its working copy changes
  pdfPages: [],
  path: null,
  name: "",
  pages: [],          // [{id, src, rot}] in display order
  objects: [],        // [{id, page, type, x, y, w, h, ...}]
  removals: [],       // text runs removed from the original: [{key, page, x, y, dx, dy, size, width}]
  images: {},         // imgId -> PNG data URL
  zoom: 1,
  tool: "select",
  selected: null,
  editing: null,
  pending: null,
  clipboard: null,
  clipboardSig: null, // system clipboard when the object was copied (see pasteFromClipboard)
  formValues: {},       // form field name -> value (only fields the user changed)
  watermark: null,      // see decor.js (document-wide, drawn on every page)
  pageNumbers: null,
  isNew: false,         // made in the app (images to PDF): no original file on disk yet
  flattenForm: false,
  widgets: new Map(),   // source page index -> widgets (form fields)
  formSession: null,
  selPages: new Set(),  // pages selected in the sidebar
  selAnchor: null,
  currentPage: null,
  sidebarActive: false,
  dirty: false,
  draftId: null,        // where this document's automatic draft is kept
  noDraft: false,       // password-protected files: never write a decrypted copy to disk
  origSize: 0,
  origFp: "",           // fingerprint of the file as opened, to notice it changed on disk
  undo: [],
  redo: [],
  textCache: new Map(),
  style: { font: "Helvetica", size: 12, color: "#111111", bold: false, italic: false, align: "left", inkColor: "#1a3fb0", inkWidth: 2, rectColor: "#ffffff", hlColor: "#fff176" },
};
let uid = 1;
const newId = (p) => `${p}${uid++}`;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
let toastTimer;
function toast(msg, isError = false, ms = 2800) {
  const t = $("#toast");
  // an open dialog sits above everything else: the message goes inside it to be seen
  const host = document.querySelector("dialog[open]") || document.body;
  if (t.parentElement !== host) host.append(t);
  t.textContent = keys(msg);
  t.classList.toggle("error", isError);
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), ms);
}

const rotationOf = (entry) => (S.pdfPages[entry.src].rotate + entry.rot) % 360;
const viewportOf = (entry, scale = 1) => S.pdfPages[entry.src].getViewport({ scale, rotation: rotationOf(entry) });
const pageEl = (id) => document.querySelector(`.page[data-id="${id}"]`);
const entryOf = (id) => S.pages.find((p) => p.id === id);
const objById = (id) => S.objects.find((o) => o.id === id);
const objEl = (id) => document.querySelector(`.obj[data-id="${id}"]`);
const toHex = (r, g, b) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;

// ---------------------------------------------------------------------------
// Undo / redo
// ---------------------------------------------------------------------------
const snapshot = () => JSON.stringify({
  pages: S.pages, objects: S.objects, removals: S.removals, formValues: S.formValues,
  watermark: S.watermark, pageNumbers: S.pageNumbers,
});

function pushUndo() {
  S.undo.push(snapshot());
  if (S.undo.length > 150) S.undo.shift();
  S.redo = [];
  setDirty(true);
}

async function restore(snap) {
  const st = JSON.parse(snap);
  const pagesChanged = JSON.stringify(st.pages) !== JSON.stringify(S.pages);
  const removalsChanged = JSON.stringify(st.removals) !== JSON.stringify(S.removals);
  S.pages = st.pages;
  S.objects = st.objects;
  S.removals = st.removals;
  const formChanged = JSON.stringify(st.formValues || {}) !== JSON.stringify(S.formValues);
  S.formValues = st.formValues || {};
  S.watermark = st.watermark || null;
  S.pageNumbers = st.pageNumbers || null;
  S.formSession = null;
  S.selected = null;
  S.editing = null;
  if (removalsChanged) await applyRemovals();
  if (pagesChanged) buildPages();
  else S.pages.forEach((p) => { renderObjects(p.id); renderTextBoxes(p.id); renderDecor(p.id); if (formChanged) renderFormLayer(p.id); });
  refreshUi();
}

async function undo() {
  commitEditing();
  if (!S.undo.length) return;
  S.redo.push(snapshot());
  await restore(S.undo.pop());
  setDirty(true);
}
async function redo() {
  if (!S.redo.length) return;
  S.undo.push(snapshot());
  await restore(S.redo.pop());
  setDirty(true);
}

function setDirty(v) {
  S.dirty = v;
  const fn = $("#file-name");
  fn.textContent = S.name || tr("Belum ada dokumen");
  fn.classList.toggle("dirty", v && !!S.pdf);
  document.title = `${v ? "● " : ""}${S.name ? `${S.name} — ` : ""}PDFee`;
  $("#btn-save").disabled = !S.pdf;
  $("#btn-save-more").disabled = !S.pdf;
  $("#btn-share").disabled = !S.pdf;
  $("#btn-undo").disabled = !S.undo.length;
  $("#btn-redo").disabled = !S.redo.length;
}

// ---------------------------------------------------------------------------
// Open
// ---------------------------------------------------------------------------
/** Before leaving a document with unsaved changes: keep them as a draft, or throw them away. */
async function confirmDiscard() {
  if (!S.dirty || !S.pdf) return true;
  commitEditing();
  const options = [
    { id: "discard", icon: "trash", label: tr("Buang perubahan"), hint: tr("Perubahan dihapus dan tidak bisa dipulihkan") },
  ];
  if (!S.noDraft) {
    options.unshift({ id: "draft", icon: "history", label: tr("Simpan sebagai draft"), hint: tr("Lanjutkan nanti saat file ini dibuka lagi") });
  }
  const choice = await choose({
    title: tr("Perubahan belum disimpan"),
    message: tr("{name} punya perubahan yang belum disimpan ke PDF.", { name: S.name }),
    options,
  });
  if (choice === "draft") return flushDraft(true);
  if (choice === "discard") {
    setDirty(false); // stop the autosave from writing it again
    await discardDraft();
    return true;
  }
  return false;
}

/**
 * Read a PDF from disk and make it editable (asks for a password if it is locked).
 * Returns {bytes, usedPassword} or null when cancelled / failed.
 */
async function readPdfBytes(path) {
  const name = path.split(/[\\/]/).pop();
  let raw;
  try {
    raw = new Uint8Array(await invoke("read_file", { path }));
  } catch (e) {
    toast(tr("Gagal membuka {name}: {e}", { name, e: tErr(e) }), true, 5000);
    return null;
  }
  // Decrypt password-protected PDFs in memory (the file on disk is not changed).
  let password = "";
  let error = "";
  for (;;) {
    try {
      const res = new Uint8Array(await invoke("prepare_pdf", raw, {
        headers: { "x-password": encodeURIComponent(password) },
      }));
      return { bytes: res.slice(1), usedPassword: res[0] === 1 && !!password };
    } catch (e) {
      const msg = String(e);
      if (msg === "NEED_PASSWORD" || msg === "WRONG_PASSWORD") {
        if (msg === "WRONG_PASSWORD") error = tr("Password salah. Coba lagi.");
        password = await askPassword(name, error);
        if (password == null) return null;
        continue;
      }
      toast(tr("Gagal membuka {name}: {e}", { name, e: tErr(msg) }), true, 5000);
      return null;
    }
  }
}

async function openPath(path, { skipConfirm = false } = {}) {
  if (!skipConfirm && !(await confirmDiscard())) return false;
  const res = await readPdfBytes(path);
  if (!res) return false;
  const fp = fingerprint(res.bytes);
  if (!res.usedPassword) {
    const meta = (await listDrafts()).find((m) => m.id === draftIdFor(path));
    if (meta) {
      const changed = meta.origFp && meta.origFp !== fp;
      const choice = await choose({
        title: tr("Lanjutkan draft?"),
        message: tr("Ada perubahan pada {name} yang belum disimpan ({when}).", { name: meta.name, when: timeAgo(meta.savedAt) })
          + (changed ? " " + tr("File aslinya sudah berubah sejak itu; draft memakai salinan saat draft dibuat.") : ""),
        options: [
          { id: "resume", icon: "history", label: tr("Lanjutkan draft"), hint: tr("Semua perubahan dipulihkan") },
          { id: "fresh", icon: "file", label: tr("Buka file asli"), hint: tr("Draft dihapus") },
        ],
      });
      if (!choice) return false;
      if (choice === "resume") return resumeDraft(meta);
      await invoke("draft_delete", { id: meta.id }).catch(() => {});
    }
  }
  const ok = await loadPdf(res.bytes, path);
  if (!ok) return false;
  S.noDraft = res.usedPassword;
  S.origSize = res.bytes.length;
  S.origFp = fp;
  if (res.usedPassword) toast(tr("PDF berhasil dibuka. Catatan: file hasil simpan tidak dikunci password, dan draft otomatis tidak dibuat untuk file ini."), false, 6000);
  return ok;
}

/** Open several PDFs as one document: the first is opened, the rest are appended. */
async function openPaths(paths) {
  if (!paths.length) return;
  if (!(await confirmDiscard())) return;
  if (!(await openPath(paths[0], { skipConfirm: true }))) return;
  if (paths.length > 1) await insertFiles(paths.slice(1), S.pages.length);
}

/** Password prompt. Resolves to the password, or null when cancelled. */
function askPassword(fileName, error = "") {
  const dlg = $("#pw-dialog");
  const input = $("#pw-input");
  $("#pw-file").textContent = fileName;
  $("#pw-error").textContent = error;
  $("#pw-error").classList.toggle("hidden", !error);
  input.value = "";
  input.type = "password";
  dlg.showModal();
  input.focus();
  if (error) {
    const f = input.parentElement;
    f.classList.remove("shake");
    void f.offsetWidth;
    f.classList.add("shake");
  }
  return new Promise((resolve) => {
    const done = (val) => {
      dlg.removeEventListener("close", onClose);
      $("#pw-form").removeEventListener("submit", onSubmit);
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onSubmit = (e) => { e.preventDefault(); if (input.value) done(input.value); };
    const onClose = () => done(null);
    $("#pw-form").addEventListener("submit", onSubmit);
    dlg.addEventListener("close", onClose);
  });
}

/** Bundled DejaVu Sans, used for characters the standard PDF fonts don't have. */
async function loadFallbackFonts() {
  const get = async (f) => new Uint8Array(await (await fetch(`/fonts/${f}`)).arrayBuffer());
  const [regular, bold] = await Promise.all([get("DejaVuSans.ttf"), get("DejaVuSans-Bold.ttf")]);
  return { regular, bold };
}

/** Run the Rust redaction engine. Returns the new bytes and its report. */
async function redactPdf(bytes, targets) {
  const res = new Uint8Array(await invoke("redact_pdf", bytes, {
    headers: { "x-targets": encodeURIComponent(JSON.stringify(targets)) },
  }));
  const len = new DataView(res.buffer, res.byteOffset).getUint32(0, true);
  return {
    report: JSON.parse(new TextDecoder().decode(res.subarray(4, 4 + len))),
    bytes: res.slice(4 + len),
  };
}

async function loadPdf(bytes, path, { show = true } = {}) {
  let pdf;
  try {
    pdf = await pdfjsLib.getDocument({ ...PDFJS_OPTS, data: bytes.slice() }).promise;
  } catch (e) {
    toast(tr("File bukan PDF yang valid: {e}", { e: tErr(e) }), true, 5000);
    return false;
  }
  if (S.pdf && S.pdf !== S.origDoc) S.pdf.destroy();
  if (S.origDoc) S.origDoc.destroy();
  S.origDoc = pdf;
  S.pdf = pdf;
  S.bytes = bytes;
  S.workBytes = bytes;
  S.path = path;
  S.name = path.split(/[\\/]/).pop();
  S.pdfPages = [];
  for (let i = 1; i <= pdf.numPages; i++) S.pdfPages.push(await pdf.getPage(i));
  S.origPages = S.pdfPages;
  S.pages = S.pdfPages.map((_, i) => ({ id: newId("p"), src: i, rot: 0 }));
  S.objects = [];
  S.removals = [];
  S.srcVersion = [];
  appliedKeys = new Map();
  S.images = {};
  S.undo = [];
  S.redo = [];
  S.selected = null;
  S.editing = null;
  S.textCache.clear();
  S.formValues = {};
  S.flattenForm = false;
  S.watermark = null;
  S.pageNumbers = null;
  S.isNew = false;
  decorKeys.clear();
  S.widgets = new Map();
  S.formSession = null;
  S.selPages.clear();
  S.selAnchor = null;
  S.draftId = draftIdFor(path);
  S.noDraft = false;
  draftLast = "";
  draftBytesRef = null;
  showDraftState(null);
  if (!show) return true; // the caller sets the pages up and shows them (see resumeDraft)
  showDocument();
  return true;
}

function showDocument() {
  document.body.classList.remove("no-doc");
  setDirty(false);
  S.zoom = fitZoom();
  updateZoomUi();
  buildPages();
  $("#viewer").scrollTop = 0;
  refreshUi();
  countFormFields();
  return true;
}

// ---------------------------------------------------------------------------
// Automatic drafts (src-tauri/src/drafts.rs): unsaved work is written to the app's own
// data folder on this computer every few seconds, and offered again on the next open.
// ---------------------------------------------------------------------------
let draftLast = "";       // state JSON last written
let draftBytesRef = null; // S.bytes last written (it changes when files are merged in)
let draftBusy = false;

/** FNV-1a: a short stable id for a path, and a quick fingerprint of file contents. */
function fnv(bytes, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}
const draftIdFor = (path) => {
  const b = new TextEncoder().encode(path);
  return `d${fnv(b)}${fnv(b, 0x01234567)}`;
};
const fingerprint = (bytes) => `${bytes.length}-${fnv(bytes)}`;

function draftState() {
  const used = new Set(S.objects.filter((o) => o.img).map((o) => o.img));
  // originals, to edit a scan / pas foto again later
  for (const o of S.objects) for (const id of [o.scan?.photo, o.pasfoto?.photo]) if (id) used.add(id);
  if (S.watermark?.img) used.add(S.watermark.img);
  return JSON.stringify({
    v: 1, uid, pages: S.pages, objects: S.objects, removals: S.removals,
    formValues: S.formValues, flattenForm: S.flattenForm,
    watermark: S.watermark, pageNumbers: S.pageNumbers, isNew: S.isNew,
    images: Object.fromEntries([...used].map((k) => [k, S.images[k]])),
  });
}

const enc = (s) => new TextEncoder().encode(s);
const draftHeaders = (kind) => ({ headers: { "x-id": S.draftId, "x-kind": kind } });

/** Write the draft if something changed. Returns false only when writing failed. */
async function flushDraft(force = false) {
  if (!S.pdf || !S.draftId || S.noDraft || (!S.dirty && !force)) return true;
  const state = draftState();
  if (!force && state === draftLast && draftBytesRef === S.bytes) return true;
  while (draftBusy) await new Promise((r) => setTimeout(r, 50));
  draftBusy = true;
  try {
    const bytes = S.bytes;
    if (draftBytesRef !== bytes) {
      await invoke("draft_write", bytes, draftHeaders("pdf"));
      draftBytesRef = bytes;
    }
    await invoke("draft_write", enc(state), draftHeaders("state"));
    const meta = {
      id: S.draftId, path: S.path, name: S.name, savedAt: Date.now(),
      pages: S.pages.length, origSize: S.origSize, origFp: S.origFp,
    };
    await invoke("draft_write", enc(JSON.stringify(meta)), draftHeaders("meta"));
    draftLast = state;
    showDraftState(meta.savedAt);
    return true;
  } catch (e) {
    console.warn("draft", e);
    showDraftState(false);
    return false;
  } finally {
    draftBusy = false;
  }
}

async function discardDraft() {
  if (!S.draftId) return;
  while (draftBusy) await new Promise((r) => setTimeout(r, 50));
  await invoke("draft_delete", { id: S.draftId }).catch(() => {});
  draftLast = "";
  draftBytesRef = null;
  showDraftState(null);
}

async function listDrafts() {
  try {
    return (await invoke("draft_list")).map((j) => JSON.parse(j));
  } catch {
    return [];
  }
}

let lastDraftState = null;
function showDraftState(t) {
  lastDraftState = t;
  const el = $("#draft-state");
  el.classList.toggle("hidden", t == null);
  el.classList.toggle("err", t === false);
  if (t === false) el.textContent = tr("Draft gagal disimpan");
  else if (t) {
    const d = new Date(t);
    el.textContent = tr("Draft tersimpan {time}", { time: `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` });
  }
}

function timeAgo(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return tr("baru saja");
  if (s < 3600) return tp(Math.floor(s / 60), "{n} menit lalu");
  const d = new Date(t);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (s < 86400 && d.getDate() === new Date().getDate()) return tr("hari ini {time}", { time: hm });
  if (s < 2 * 86400) return tr("kemarin {time}", { time: hm });
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()} ${hm}`;
}

/** Open a draft: its own copy of the PDF plus all edits. */
async function resumeDraft(meta) {
  let bytes, st;
  try {
    bytes = new Uint8Array(await invoke("draft_read", { id: meta.id, kind: "pdf" }));
    st = JSON.parse(new TextDecoder().decode(new Uint8Array(await invoke("draft_read", { id: meta.id, kind: "state" }))));
  } catch (e) {
    toast(tr("Draft tidak bisa dibuka: {e}", { e: tErr(e) }), true, 5000);
    await invoke("draft_delete", { id: meta.id }).catch(() => {});
    renderDraftList();
    return false;
  }
  if (!(await loadPdf(bytes, meta.path, { show: false }))) return false;
  S.draftId = meta.id;
  S.origSize = meta.origSize || 0;
  S.origFp = meta.origFp || "";
  uid = Math.max(uid, st.uid || 0);
  S.images = st.images || {};
  S.pages = st.pages;
  S.objects = st.objects || [];
  S.removals = st.removals || [];
  S.formValues = st.formValues || {};
  S.flattenForm = !!st.flattenForm;
  $("#flatten").checked = S.flattenForm;
  S.watermark = st.watermark || null;
  S.pageNumbers = st.pageNumbers || null;
  S.isNew = !!st.isNew;
  draftBytesRef = S.bytes;
  draftLast = draftState();
  if (S.removals.length) await applyRemovals();
  showDocument(); // only now: the draft's pages, never the original's first
  setDirty(true);
  showDraftState(meta.savedAt);
  toast(tr("Draft dipulihkan. Simpan PDF untuk menyelesaikan."), false, 4000);
  return true;
}

/** "Lanjutkan pekerjaan" on the start screen. */
async function renderDraftList() {
  const box = $("#draft-list");
  const drafts = S.pdf ? [] : await listDrafts();
  box.classList.toggle("hidden", !drafts.length);
  box.querySelector(".dl-items").innerHTML = drafts.map((m) => `
    <div class="dl-item" data-id="${m.id}" role="button" tabindex="0">
      ${ICONS.history}
      <div class="dl-txt"><b></b><span>${tp(m.pages, "{n} halaman")} · ${timeAgo(m.savedAt)}</span></div>
      <button class="icon-btn sm dl-del" data-del="${m.id}" data-tip="${tr("Hapus draft")}">${ICONS.x}</button>
    </div>`).join("");
  // file names go in as text, never as HTML
  box.querySelectorAll(".dl-item").forEach((el, i) => { el.querySelector("b").textContent = drafts[i].name; el.title = drafts[i].path; });
  box.onclick = async (e) => {
    const del = e.target.closest("[data-del]");
    if (del) {
      e.stopPropagation();
      if (await ask(tr("Hapus draft ini? Perubahannya tidak bisa dipulihkan."), { title: "PDFee", kind: "warning" })) {
        await invoke("draft_delete", { id: del.dataset.del }).catch(() => {});
        renderDraftList();
      }
      return;
    }
    const item = e.target.closest(".dl-item");
    const meta = item && drafts.find((m) => m.id === item.dataset.id);
    if (meta) resumeDraft(meta);
  };
}

setInterval(() => { if (S.dirty) flushDraft(); }, 2500);

// ---------------------------------------------------------------------------
// Permanent text removal (Rust, redact.rs). The displayed document is rebuilt
// from the original bytes + the list of removals, so undo is exact.
// ---------------------------------------------------------------------------
let removalQueue = Promise.resolve();
let appliedKeys = new Map(); // removal key -> source page, as currently displayed

function applyRemovals() {
  removalQueue = removalQueue.then(async () => {
    // Only pages whose set of removals changed need to be re-rendered.
    const nowKeys = new Map(S.removals.map((r) => [r.key, r.page]));
    const changed = new Set();
    nowKeys.forEach((pg, k) => { if (!appliedKeys.has(k)) changed.add(pg); });
    appliedKeys.forEach((pg, k) => { if (!nowKeys.has(k)) changed.add(pg); });
    appliedKeys = nowKeys;

    let counts = [];
    let bytes = S.bytes;
    if (S.removals.length) {
      const out = await redactPdf(S.bytes, S.removals.map(({ key, ...t }) => t));
      counts = out.report.glyphs;
      bytes = out.bytes;
    }
    const doc = await pdfjsLib.getDocument({ ...PDFJS_OPTS, data: bytes.slice() }).promise;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) pages.push(await doc.getPage(i));
    const old = S.pdf;
    S.pdf = doc;
    S.pdfPages = pages;
    S.workBytes = bytes;
    changed.forEach((src) => (S.srcVersion[src] = (S.srcVersion[src] || 0) + 1));
    // The original stays alive for text lookup; older working copies can go.
    if (old && old !== S.origDoc) setTimeout(() => old.destroy(), 3000);
    // Swap in the new renders off-screen first, so nothing blinks.
    const renders = [];
    for (const entry of S.pages) {
      if (!changed.has(entry.src)) continue;
      const div = pageEl(entry.id);
      if (div) renders.push(renderCanvas(div));
      renderThumb(entry);
    }
    await Promise.all(renders); // resolve once the updated pages are on screen
    return counts;
  });
  return removalQueue;
}

// ---------------------------------------------------------------------------
// Pages, lazy canvas rendering, thumbnails
// ---------------------------------------------------------------------------
let observer;
let renderGen = 0;

/** Rebuild the page views. `thumbs: false` keeps the sidebar as it is (zoom doesn't change it). */
function buildPages({ thumbs = true } = {}) {
  renderGen++;
  const container = $("#pages");
  // the last rendered picture of each page, shown (stretched) until the new render replaces it
  // copied while still on screen: a GPU canvas loses its pixels once it is taken out of the page
  const prev = new Map([...container.querySelectorAll(".page")].map((d) => [d.dataset.id, copyCanvas(d.querySelector("canvas.render"))]));
  container.querySelectorAll(".page").forEach((d) => d._task?.cancel());
  // free the old pictures now (copied above) instead of whenever they are collected
  container.querySelectorAll("canvas.render").forEach((c) => { c.width = c.height = 0; });
  container.innerHTML = "";
  observer?.disconnect();
  observer = new IntersectionObserver(
    (entries) => entries.forEach((en) => en.isIntersecting && !zooming && renderCanvas(en.target)),
    { root: $("#viewer"), rootMargin: "800px 0px" },
  );
  S.pages.forEach((entry) => {
    const vp = viewportOf(entry, S.zoom);
    const div = document.createElement("div");
    div.className = "page";
    div.dataset.id = entry.id;
    div.style.width = `${Math.floor(vp.width)}px`;
    div.style.height = `${Math.floor(vp.height)}px`;
    const idx = S.pages.indexOf(entry);
    div.innerHTML = `<canvas class="render"></canvas><div class="overlay tool-${S.tool}"></div>
      <div class="pbar"><div class="pbar-in">${pageButtons(idx, true)}</div></div>`;
    div.addEventListener("pointerenter", () => placePageBar(div));
    div.addEventListener("pointermove", () => {
      if (div._barQueued) return;
      div._barQueued = requestAnimationFrame(() => { div._barQueued = 0; placePageBar(div); });
    });
    div.querySelector(".pbar").addEventListener("click", (e) => {
      const a = e.target.closest("button")?.dataset.a;
      if (a) pageActionHere(entry.id, a, e.target.closest("button"));
    });
    const old = prev.get(entry.id);
    if (old?.dataset.look && old.dataset.look === pageLook(entry)) {
      div.querySelector("canvas.render").replaceWith(old);
      if (old.dataset.zoom === String(S.zoom)) div.dataset.rendered = renderKey(entry); // still sharp
    } else div.querySelector("canvas.render").classList.add("loading"); // shimmers until rendered
    container.appendChild(div);
    attachOverlay(div.querySelector(".overlay"), entry.id);
    observer.observe(div);
    renderObjects(entry.id);
    renderTextBoxes(entry.id);
    renderFormLayer(entry.id);
    renderDecor(entry.id, true);
  });
  if (thumbs) buildThumbs();
  else updateCurrentPage();
  refreshUi();
  if (SR.open) paintSearch();
}

/**
 * Zoom: the pages already on screen are only resized — their current picture stretches along —
 * and the sharp renders start once zooming pauses. Rebuilding every page on each step (copying
 * and re-rendering all pictures) piled up big canvases when zooming fast, and WebKit shows a
 * canvas white once its canvas memory runs out.
 */
let zoomTimer = 0, zooming = false;
function zoomPages() {
  renderGen++; // renders still running are for the old zoom
  zooming = true;
  for (const div of $("#pages").querySelectorAll(".page")) {
    div._task?.cancel();
    const entry = entryOf(div.dataset.id);
    if (!entry) continue;
    const vp = viewportOf(entry, S.zoom);
    div.style.width = `${Math.floor(vp.width)}px`;
    div.style.height = `${Math.floor(vp.height)}px`;
    delete div.dataset.rendered;
    renderObjects(entry.id);
    renderTextBoxes(entry.id);
    renderFormLayer(entry.id);
    renderDecor(entry.id, true);
  }
  updateCurrentPage();
  refreshUi();
  if (SR.open) paintSearch();
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => {
    zooming = false;
    const v = $("#viewer").getBoundingClientRect();
    for (const div of $("#pages").querySelectorAll(".page")) {
      const r = div.getBoundingClientRect();
      if (r.bottom > v.top - 800 && r.top < v.bottom + 800) renderCanvas(div);
    }
  }, 160);
}

/** A copy of a rendered picture (with its look/zoom tags), or null if it has none yet. */
function copyCanvas(src) {
  if (!src?.dataset.look || !src.width) return null;
  const c = document.createElement("canvas");
  c.className = src.className;
  c.width = src.width;
  c.height = src.height;
  c.getContext("2d").drawImage(src, 0, 0);
  Object.assign(c.dataset, src.dataset);
  return c;
}

/** What a page looks like (source, its edited version, rotation): a picture is reusable while equal. */
const pageLook = (entry) => `${entry.src}|${S.srcVersion[entry.src] || 0}|${rotationOf(entry)}`;
const renderKey = (entry) => `${S.zoom}|${pageLook(entry)}`;

async function renderCanvas(div, force = false) {
  const gen = renderGen;
  const entry0 = entryOf(div.dataset.id);
  const key = entry0 ? renderKey(entry0) : "";
  if (!force && div.dataset.rendered === key) return;
  div.dataset.rendered = key;
  const entry = entryOf(div.dataset.id);
  if (!entry) return;
  const dpr = window.devicePixelRatio || 1;
  const vp = viewportOf(entry, S.zoom * dpr);
  const canvas = document.createElement("canvas");
  canvas.className = "render";
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  div._task?.cancel(); // an older render of this page is out of date
  const task = S.pdfPages[entry.src].render({ canvasContext: canvas.getContext("2d"), viewport: vp });
  div._task = task;
  try {
    await task.promise;
  } catch (e) {
    if (e?.name !== "RenderingCancelledException") console.error(e);
    if (div.dataset.rendered === key) delete div.dataset.rendered; // try again when needed
    canvas.width = canvas.height = 0;
    return;
  } finally {
    if (div._task === task) div._task = null;
  }
  if (gen !== renderGen || !div.isConnected) { canvas.width = canvas.height = 0; return; }
  canvas.dataset.look = pageLook(entry);
  canvas.dataset.zoom = String(S.zoom);
  const old = div.querySelector("canvas.render");
  old.replaceWith(canvas);
  old.width = old.height = 0; // free it now
}

/** The page actions (sidebar thumbnails, the bar above each page, the right-click menu). */
const PAGE_ACTIONS = [
  ["rotl", "Putar kiri", "rotl"], ["rotr", "Putar kanan", "rotr"],
  ["up", "Pindah ke atas", "up"], ["down", "Pindah ke bawah", "down"],
  ["dup", "Duplikat halaman", "copy"], ["del", "Hapus halaman", "trash"],
];
const pageActionOff = (a, idx) => (a === "up" && idx === 0) || (a === "down" && idx === S.pages.length - 1);
const pageButtons = (idx, share = false) => PAGE_ACTIONS.map(([a, label, icon]) =>
  `${a === "del" && share ? `<button data-a="share" data-tip="${tr("Bagikan halaman ini")}">${ICONS.share}</button>` : ""}<button data-a="${a}" data-tip="${tr(label)}" ${a === "del" ? 'class="danger"' : ""} ${pageActionOff(a, idx) ? "disabled" : ""}>${ICONS[icon]}</button>`).join("");

/** The two ways to share one page (as in the sidebar selection bar). */
const pageShareItems = () => `
  <button data-share="pdf"><i class="ico">${ICONS.copy}</i><div><b>${tr("Salin sebagai PDF")}</b><span>${tr("Halaman ini sebagai file PDF")}</span></div></button>
  <button data-share="image"><i class="ico">${ICONS.image}</i><div><b>${tr("Salin sebagai gambar")}</b><span>${tr("1 gambar, siap ditempel")}</span></div></button>`;

/**
 * The bar beside a page: at the right of its visible top (it follows while scrolling a tall page);
 * inside the page's corner when there is no room beside it (zoomed in).
 */
function placePageBar(div) {
  const bar = div.querySelector(".pbar");
  if (!bar) return;
  const v = $("#viewer").getBoundingClientRect(), r = div.getBoundingClientRect();
  const inside = r.right + bar.offsetWidth > v.right - 16;
  bar.classList.toggle("inside", inside);
  const pad = inside ? 10 : 0;
  bar.style.top = `${Math.max(pad, Math.min(v.top - r.top + 12, r.height - bar.offsetHeight - pad))}px`;
}

/** A page action from the main view: a moved page stays where it was on screen (the view follows it). */
async function pageActionHere(id, a, btn) {
  if (a === "share") return openPageShare(id, btn);
  const before = pageEl(id)?.getBoundingClientRect().top;
  await pageAction(id, a);
  if ((a === "up" || a === "down") && before != null) {
    const after = pageEl(id)?.getBoundingClientRect().top;
    if (after != null) $("#viewer").scrollTop += after - before;
  }
}

// ---- Right-click on a page: the same actions as a menu (and sharing)
function floatMenu(id, html, place) {
  closePageMenu();
  const menu = document.createElement("div");
  menu.className = "menu page-menu";
  menu.innerHTML = html;
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  const [x, y] = place(r);
  // inside the window
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
  menu.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    closePageMenu();
    if (b.dataset.share) shareSelected(b.dataset.share, [id]);
    else if (b.dataset.a) pageActionHere(id, b.dataset.a);
  });
}
function openPageMenu(id, x, y) {
  const idx = S.pages.findIndex((p) => p.id === id);
  const html = PAGE_ACTIONS.map(([a, label, icon]) =>
    `<button data-a="${a}" ${a === "del" ? 'class="danger"' : ""} ${pageActionOff(a, idx) ? "disabled" : ""}><i class="ico">${ICONS[icon]}</i><b>${tr(label)}</b></button>`).join("");
  floatMenu(id, html.replace('<button data-a="del"', `<div class="menu-sep"></div>${pageShareItems()}<div class="menu-sep"></div><button data-a="del"`), () => [x, y]);
}
/** Share button beside a page: its menu opens to the left of the button. */
function openPageShare(id, btn) {
  const b = btn.getBoundingClientRect();
  floatMenu(id, pageShareItems(), (r) => [b.left - r.width - 8, b.top - 6]);
}
const closePageMenu = () => document.querySelector(".page-menu")?.remove();
document.addEventListener("pointerdown", (e) => { if (!e.target.closest(".page-menu")) closePageMenu(); }, true);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePageMenu(); }, true);
window.addEventListener("blur", closePageMenu);
window.addEventListener("resize", closePageMenu);

function buildThumbs() {
  const wrap = $("#thumbs");
  const prev = new Map([...wrap.querySelectorAll(".thumb")].map((t) => [t.dataset.id, copyCanvas(t.querySelector(".frame canvas"))]));
  wrap.innerHTML = "";
  $("#page-count").textContent = S.pages.length;
  S.pages.forEach((entry, idx) => {
    const t = document.createElement("div");
    t.className = "thumb";
    t.dataset.id = entry.id;
    t.innerHTML = `
      <div class="frame"><canvas></canvas></div>
      <div class="num">${idx + 1}</div>
      <div class="tactions">${pageButtons(idx)}</div>`;
    t.classList.toggle("selected", S.selPages.has(entry.id));
    t.addEventListener("click", (e) => {
      const a = e.target.closest("button")?.dataset.a;
      if (a) pageAction(entry.id, a);
    });
    bindThumbDrag(t, entry);
    const old = prev.get(entry.id);
    if (old?.dataset.look === pageLook(entry)) t.querySelector(".frame canvas").replaceWith(old);
    else {
      // blank until rendered, but already with the page's shape (a bare canvas is 300 x 150)
      const vp = viewportOf(entry);
      const c = t.querySelector(".frame canvas");
      c.width = 300;
      c.height = Math.round((300 * vp.height) / vp.width);
      c.classList.add("loading");
    }
    wrap.appendChild(t);
    if (old?.dataset.look !== pageLook(entry)) renderThumb(entry);
    markThumb(entry.id);
  });
  updateCurrentPage();
  updateSelBar();
}

// ---- Page selection in the sidebar (click, Ctrl+click, Shift+click)
function clickThumb(entry, e) {
  S.sidebarActive = true;
  const ids = S.pages.map((p) => p.id);
  if (e.shiftKey && S.selAnchor && ids.includes(S.selAnchor)) {
    const [a, b] = [ids.indexOf(S.selAnchor), ids.indexOf(entry.id)].sort((x, y) => x - y);
    S.selPages = new Set(ids.slice(a, b + 1));
  } else if (e.ctrlKey || e.metaKey) {
    if (S.selPages.has(entry.id)) S.selPages.delete(entry.id);
    else S.selPages.add(entry.id);
    S.selAnchor = entry.id;
  } else {
    S.selPages = new Set([entry.id]);
    S.selAnchor = entry.id;
    pageEl(entry.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  $$(".thumb").forEach((t) => t.classList.toggle("selected", S.selPages.has(t.dataset.id)));
  updateSelBar();
}

function clearPageSelection() {
  S.selPages.clear();
  $$(".thumb.selected").forEach((t) => t.classList.remove("selected"));
  updateSelBar();
}

function updateSelBar() {
  const n = [...S.selPages].filter((id) => entryOf(id)).length;
  $("#sel-bar").classList.toggle("hidden", !n);
  if (!n) $("#sel-share-menu").classList.add("hidden");
  else if (!$("#sel-share-menu").classList.contains("hidden")) renderSelShareMenu();
  $("#sel-count").textContent = tp(n, "{n} halaman dipilih");
}

function selectedPageIds() {
  return S.pages.filter((p) => S.selPages.has(p.id)).map((p) => p.id);
}

// ---- Drag thumbnails to reorder (pointer based; also moves a multi-selection)
function bindThumbDrag(t, entry) {
  t.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY;
    const list = $("#thumbs");
    let dragging = false, ghost = null, line = null, dropIdx = null, scrollTimer = null;
    const ids = S.selPages.has(entry.id) ? selectedPageIds() : [entry.id];

    const start = () => {
      dragging = true;
      ghost = document.createElement("div");
      ghost.className = "thumb-ghost";
      const src = t.querySelector("canvas");
      const c = document.createElement("canvas");
      c.width = src.width; c.height = src.height;
      c.getContext("2d").drawImage(src, 0, 0);
      ghost.appendChild(c);
      if (ids.length > 1) ghost.insertAdjacentHTML("beforeend", `<span class="count">${ids.length}</span>`);
      document.body.appendChild(ghost);
      line = document.createElement("div");
      line.className = "drop-line";
      list.appendChild(line);
      $$(".thumb").forEach((x) => ids.includes(x.dataset.id) && x.classList.add("lifted"));
    };
    const move = (ev) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
        start();
      }
      ghost.style.transform = `translate(${ev.clientX + 10}px, ${ev.clientY + 10}px)`;
      dropIdx = thumbIndexAt(ev.clientY);
      placeDropLine(line, dropIdx);
      // auto-scroll near the edges
      const r = list.getBoundingClientRect();
      clearInterval(scrollTimer);
      const dir = ev.clientY < r.top + 40 ? -1 : ev.clientY > r.bottom - 40 ? 1 : 0;
      if (dir) scrollTimer = setInterval(() => (list.scrollTop += dir * 12), 16);
    };
    const up = (ev) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      clearInterval(scrollTimer);
      if (!dragging) return clickThumb(entry, ev);
      ghost.remove();
      line.remove();
      $$(".thumb.lifted").forEach((x) => x.classList.remove("lifted"));
      if (dropIdx != null) movePages(ids, dropIdx);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });
}

/** Index (0..n) where a drop at screen y would insert, based on thumbnail midpoints. */
function thumbIndexAt(y) {
  const thumbs = [...$$(".thumb")];
  for (let i = 0; i < thumbs.length; i++) {
    const r = thumbs[i].getBoundingClientRect();
    if (y < r.top + r.height / 2) return i;
  }
  return thumbs.length;
}

function placeDropLine(line, idx) {
  const thumbs = [...$$(".thumb")];
  const top = idx < thumbs.length ? thumbs[idx].offsetTop - 7 : thumbs[thumbs.length - 1].offsetTop + thumbs[thumbs.length - 1].offsetHeight + 1;
  line.style.top = `${top}px`; // #thumbs is the offsetParent
}

function movePages(ids, idx) {
  const moving = S.pages.filter((p) => ids.includes(p.id));
  const before = S.pages.slice(0, idx).filter((p) => !ids.includes(p.id)).length;
  const rest = S.pages.filter((p) => !ids.includes(p.id));
  rest.splice(before, 0, ...moving);
  if (rest.every((p, i) => p === S.pages[i])) return;
  pushUndo();
  S.pages = rest;
  buildPages();
  pageEl(moving[0].id)?.scrollIntoView({ block: "start" });
}

// ---- Adding pages: blank pages and pages from other PDFs are appended to the working
// document in memory, then placed anywhere. Unused pages are dropped when saving.
async function appendToDocument(build) {
  const { PDFDocument } = await import("pdf-lib");
  const base = await PDFDocument.load(S.bytes, { updateMetadata: false });
  const first = base.getPageCount();
  await build(base, PDFDocument);
  const count = base.getPageCount();
  await reloadSource(await base.save({ useObjectStreams: false }));
  return Array.from({ length: count - first }, (_, i) => first + i);
}

async function reloadSource(bytes) {
  const doc = await pdfjsLib.getDocument({ ...PDFJS_OPTS, data: bytes.slice() }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) pages.push(await doc.getPage(i));
  const oldOrig = S.origDoc;
  S.bytes = bytes;
  S.origDoc = doc;
  S.origPages = pages;
  await applyRemovals(); // rebuilds the displayed copy from the new bytes
  if (oldOrig && oldOrig !== S.pdf) setTimeout(() => oldOrig.destroy(), 3000);
}

/** Where new pages go: after the selection, else after the page in view. */
function insertIndex() {
  const ids = S.pages.map((p) => p.id);
  const sel = selectedPageIds();
  if (sel.length) return ids.indexOf(sel[sel.length - 1]) + 1;
  const cur = ids.indexOf(S.currentPage);
  return cur >= 0 ? cur + 1 : S.pages.length;
}

/**
 * Duplicate pages with everything added on them. Each copy is its own page in the document
 * (not a second view of the same one), so later edits, cover boxes or text changes on one of
 * them never affect the other. Copies go right after the last of the given pages.
 */
async function duplicatePages(ids) {
  const entries = S.pages.filter((p) => ids.includes(p.id));
  if (!entries.length) return;
  commitEditing();
  pushUndo();
  const at = S.pages.indexOf(entries[entries.length - 1]) + 1;
  let first = 0;
  const pending = showPendingCopies(entries);
  const srcs = await appendToDocument(async (base) => {
    first = base.getPageCount();
    const pages = await base.copyPages(base, entries.map((e) => e.src));
    pages.forEach((pg) => base.addPage(pg));
    // edited text runs are removed from the copy too (its text items get the same indexes)
    entries.forEach((e, k) => {
      for (const r of S.removals.filter((r) => r.page === e.src)) {
        S.removals.push({ ...r, page: first + k, key: r.key.replace(`${e.src}:`, `${first + k}:`) });
      }
    });
  }).catch((err) => {
    pending.forEach((el) => el.remove());
    throw err;
  });
  const copies = entries.map((e, k) => {
    const copy = { id: newId("p"), src: srcs[k], rot: e.rot };
    for (const o of S.objects.filter((o) => o.page === e.id)) {
      const c = structuredClone(o);
      c.id = newId("o");
      c.page = copy.id;
      if (c.fromText) c.fromText = c.fromText.replace(`${e.src}:`, `${srcs[k]}:`);
      S.objects.push(c);
    }
    return copy;
  });
  S.pages.splice(at, 0, ...copies);
  S.selPages = new Set(copies.map((c) => c.id));
  S.selected = null;
  buildPages();
  pageEl(copies[0].id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  toast(copies.length === 1 ? tr("Halaman diduplikat sebagai halaman {n}.", { n: at + 1 }) : tr("{n} halaman diduplikat.", { n: copies.length }));
}

/**
 * Placeholders for copies that are being made: they show up right away, in the page list and in
 * the sidebar, shimmering until the real pages replace them (building the copy takes a moment).
 */
function showPendingCopies(entries) {
  const made = [];
  const last = entries[entries.length - 1].id;
  let pageAt = pageEl(last);
  let thumbAt = document.querySelector(`.thumb[data-id="${last}"]`);
  for (const e of entries) {
    const page = pageEl(e.id);
    if (page && pageAt) {
      const d = document.createElement("div");
      d.className = "page pending";
      d.style.width = page.style.width;
      d.style.height = page.style.height;
      d.innerHTML = `<canvas class="render loading"></canvas>`;
      pageAt.after(d);
      made.push((pageAt = d));
    }
    const shape = document.querySelector(`.thumb[data-id="${e.id}"] .frame canvas`);
    if (shape && thumbAt) {
      const t = document.createElement("div");
      t.className = "thumb pending";
      t.innerHTML = `<div class="frame"><canvas class="loading" width="${shape.width}" height="${shape.height}"></canvas></div><div class="num">&nbsp;</div>`;
      thumbAt.after(t);
      made.push((thumbAt = t));
    }
  }
  made.find((el) => el.matches(".page"))?.scrollIntoView({ behavior: "smooth", block: "start" });
  return made;
}

async function insertBlank(at = insertIndex()) {
  commitEditing();
  const near = S.pages[Math.max(0, at - 1)];
  const view = S.pdfPages[near.src].view;
  const [w, h] = [view[2] - view[0], view[3] - view[1]];
  const rot = rotationOf(near);
  pushUndo();
  const [src] = await appendToDocument((base) => { base.addPage([w, h]); });
  const entry = { id: newId("p"), src, rot };
  S.pages.splice(at, 0, entry);
  S.selPages = new Set([entry.id]);
  buildPages();
  pageEl(entry.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  toast(tr("Halaman kosong ditambahkan sebagai halaman {n}.", { n: at + 1 }));
}

/**
 * "Tambah halaman → Dari gambar…": one new page per picture, placed where the user is. The
 * picture is an object on its page (it can still be moved, resized, cleaned up like a scan…).
 * Page size and margin as in "Gambar ke PDF"; phone photos are already upright when decoded.
 */
async function insertImages(at = insertIndex()) {
  commitEditing();
  const picked = await openDialog({ multiple: true, filters: [{ name: tr("Gambar"), extensions: ["jpg", "jpeg", "png", "JPG", "JPEG", "PNG"] }] });
  const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
  if (!paths.length) return;
  const opts = await imagesDialog(paths.length, false, tr("Sisipkan"));
  if (!opts) return;
  toast(tr("Menambahkan gambar…"), false, 30000);
  const photos = await pickScanPhotos(paths);
  if (!photos.length) return;
  const PAGE = { a4: A4, letter: [612, 792] }, m = { none: 0, small: 20, big: 48 }[opts.margin] ?? 20;
  const placed = photos.map(({ canvas, path }) => {
    const natural = [canvas.width, canvas.height].map((px) => (px * 72) / 150); // at 150 dpi
    let [pw, ph] = opts.size === "fit" ? [natural[0] + 2 * m, natural[1] + 2 * m] : PAGE[opts.size] || A4;
    if (opts.size !== "fit" && natural[0] > natural[1]) [pw, ph] = [ph, pw]; // landscape picture → landscape page
    const k = Math.min((pw - 2 * m) / natural[0], (ph - 2 * m) / natural[1]);
    const w = natural[0] * k, h = natural[1] * k;
    return { size: [pw, ph], box: { x: (pw - w) / 2, y: (ph - h) / 2, w, h }, url: pictureUrl(canvas, /\.png$/i.test(path)) };
  });
  try {
    pushUndo();
    const srcs = await appendToDocument(async (base) => { for (const p of placed) base.addPage(p.size); });
    const entries = srcs.map((src) => ({ id: newId("p"), src, rot: 0 }));
    S.pages.splice(at, 0, ...entries);
    placed.forEach((p, i) => {
      const img = newId("img");
      S.images[img] = p.url;
      S.objects.push({ id: newId("o"), page: entries[i].id, type: "image", img, ...p.box, photo: true });
    });
    S.selPages = new Set(entries.map((e) => e.id));
    buildPages();
    setDirty(true);
    pageEl(entries[0].id)?.scrollIntoView({ behavior: "smooth", block: "start" });
    toast(tp(entries.length, "{n} gambar ditambahkan mulai halaman {at}.", { at: at + 1 }), false, 3500);
  } catch (e) {
    console.error(e);
    S.undo.pop();
    toast(tr("Gagal membuat PDF: {e}", { e: tErr(e) }), true, 6000);
  }
}

async function insertFiles(paths, at = insertIndex()) {
  commitEditing();
  const files = [];
  for (const path of paths) {
    const res = await readPdfBytes(path);
    if (res) files.push({ name: path.split(/[\\/]/).pop(), bytes: res.bytes });
  }
  if (!files.length) return;
  toast(tr("Menggabungkan…"), false, 10000);
  pushUndo();
  let srcs;
  try {
    srcs = await appendToDocument(async (base, PDFDocument) => {
      for (const f of files) {
        const other = await PDFDocument.load(f.bytes, { updateMetadata: false });
        const copied = await base.copyPages(other, other.getPageIndices());
        copied.forEach((p) => base.addPage(p));
      }
    });
  } catch (e) {
    S.undo.pop();
    return toast(tr("Gagal menggabungkan: {e}", { e: tErr(e) }), true, 5000);
  }
  const entries = srcs.map((src) => ({ id: newId("p"), src, rot: 0 }));
  S.pages.splice(at, 0, ...entries);
  S.selPages = new Set(entries.map((e) => e.id));
  buildPages();
  pageEl(entries[0].id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  const label = files.length === 1 ? files[0].name : tp(files.length, "{n} file");
  toast(tp(entries.length, "{n} halaman dari {label} ditambahkan. Seret thumbnail untuk mengatur urutan.", { label }), false, 4500);
}

async function pickFilesToInsert() {
  const picked = await openDialog({ multiple: true, filters: [{ name: "PDF", extensions: ["pdf", "PDF"] }] });
  const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
  if (paths.length) await insertFiles(paths);
}

async function bulkAction(action) {
  const ids = selectedPageIds();
  if (action === "clear") return clearPageSelection();
  if (!ids.length) return;
  if (action === "extract") return savePdf({ pageIds: ids });
  if (action === "dup") return duplicatePages(ids);
  commitEditing();
  if (action === "del") {
    if (ids.length >= S.pages.length) return deleteLastPage(ids.length);
    pushUndo();
    S.pages = S.pages.filter((p) => !ids.includes(p.id));
    S.objects = S.objects.filter((o) => !ids.includes(o.page));
    S.selPages.clear();
    toast(tp(ids.length, "{n} halaman dihapus. Ctrl+Z untuk membatalkan."));
  } else if (action === "rotr") {
    pushUndo();
    for (const id of ids) {
      const entry = entryOf(id);
      await rotateObjects(entry, 90);
      entry.rot = (entry.rot + 90) % 360;
    }
  }
  S.selected = null;
  buildPages();
}

// ---- Thumbnails show the edits too: a scaled copy of the page's overlay (objects, watermark,
// page numbers, form values) over the rendered PDF page, refreshed shortly after a change.
const thumbDirty = new Set();
let thumbTimer = 0;
function markThumb(pageId) {
  thumbDirty.add(pageId);
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(() => {
    for (const id of thumbDirty) paintThumbOverlay(id);
    thumbDirty.clear();
  }, 200);
}

// Any change on a page (objects added, moved, typed, watermark, zoom) repaints its thumbnail;
// typing in a form field changes no markup, so that is caught by its input event.
new MutationObserver((muts) => {
  for (const m of muts) {
    const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
    if (!el || el.classList.contains("page")) continue; // the page's own canvas being re-rendered
    const page = el.closest(".page");
    if (page) markThumb(page.dataset.id);
  }
}).observe(document.querySelector("#pages"), { subtree: true, childList: true, attributes: true, characterData: true });
document.querySelector("#pages").addEventListener("input", (e) => {
  const page = e.target.closest?.(".page");
  if (page) markThumb(page.dataset.id);
});

function paintThumbOverlay(pageId) {
  const frame = document.querySelector(`.thumb[data-id="${pageId}"] .frame`);
  const page = pageEl(pageId);
  if (!frame || !page) return;
  frame.querySelector(".thumb-ov")?.remove();
  const canvas = frame.querySelector("canvas");
  const parts = [...page.querySelector(".overlay").children].filter((el) => el.matches(".obj, .decor-layer, .form-layer"));
  if (!parts.length || !canvas?.offsetWidth || !page.offsetWidth) return;
  const box = document.createElement("div");
  box.className = "thumb-ov";
  Object.assign(box.style, {
    left: `${canvas.offsetLeft}px`, top: `${canvas.offsetTop}px`,
    width: `${page.offsetWidth}px`, height: `${page.offsetHeight}px`,
    transform: `scale(${canvas.offsetWidth / page.offsetWidth})`,
  });
  for (const el of parts) {
    const c = el.cloneNode(true);
    // a picture only: no handles or selection, and nothing that code looking for the real
    // objects (data-id) or form fields (name, id) could mistake for them
    c.querySelectorAll(".handle, .rot-zone, .rot-stem").forEach((x) => x.remove());
    for (const x of [c, ...c.querySelectorAll("*")]) {
      x.classList?.remove("sel", "editing", "dragging");
      for (const a of ["data-id", "id", "name", "contenteditable", "data-tip"]) x.removeAttribute?.(a);
    }
    if (el.matches(".form-layer")) {
      const src = el.querySelectorAll("input, textarea, select"), dst = c.querySelectorAll("input, textarea, select");
      src.forEach((f, i) => {
        if (!dst[i]) return;
        if (f.type === "checkbox" || f.type === "radio") dst[i].checked = f.checked;
        else dst[i].value = f.value;
        dst[i].tabIndex = -1;
      });
    }
    box.appendChild(c);
  }
  frame.appendChild(box);
}

/** Render into a fresh canvas and swap it in when done (no blank flash). */
async function renderThumb(entry) {
  const old = document.querySelector(`.thumb[data-id="${entry.id}"] canvas`);
  if (!old) return;
  const vp = viewportOf(entry, 300 / viewportOf(entry).width);
  const c = document.createElement("canvas");
  c.width = Math.floor(vp.width);
  c.height = Math.floor(vp.height);
  try {
    await S.pdfPages[entry.src].render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
  } catch {
    return;
  }
  c.dataset.look = pageLook(entry);
  const cur = document.querySelector(`.thumb[data-id="${entry.id}"] canvas`);
  if (cur) cur.replaceWith(c);
}

function updateCurrentPage() {
  const viewer = $("#viewer");
  const mid = viewer.scrollTop + viewer.clientHeight / 3;
  let current = null, n = 0;
  $$(".page[data-id]").forEach((div, i) => {
    if (div.offsetTop <= mid) { current = div.dataset.id; n = i + 1; }
  });
  if (!current && S.pages.length) { current = S.pages[0].id; n = 1; }
  S.currentPage = current;
  $("#page-indicator").textContent = S.pages.length ? tr("Halaman {n} / {total}", { n, total: S.pages.length }) : "–";
  $$(".thumb").forEach((t) => t.classList.toggle("current", t.dataset.id === current));
  // The sidebar follows only when the current page changes and its thumbnail is out of view.
  // (Doing this on every scroll frame restarted the smooth scroll again and again: it jittered.)
  if (current === followedPage) return;
  followedPage = current;
  const ct = document.querySelector(".thumb.current");
  const list = $("#thumbs");
  if (!ct || list.matches(":hover")) return; // don't move the list under the mouse
  const above = ct.offsetTop < list.scrollTop;
  const below = ct.offsetTop + ct.offsetHeight > list.scrollTop + list.clientHeight;
  if (above) list.scrollTo({ top: ct.offsetTop - 8 });
  else if (below) list.scrollTo({ top: ct.offsetTop + ct.offsetHeight - list.clientHeight + 8 });
}
let followedPage = null;

async function pageAction(id, action) {
  if (action === "dup") return duplicatePages([id]);
  commitEditing();
  const i = S.pages.findIndex((p) => p.id === id);
  const entry = S.pages[i];
  if (action === "del") {
    if (S.pages.length === 1) return deleteLastPage();
    pushUndo();
    S.pages.splice(i, 1);
    S.objects = S.objects.filter((o) => o.page !== id);
    S.selPages.delete(id);
  } else if (action === "rotl" || action === "rotr") {
    const delta = action === "rotr" ? 90 : 270;
    pushUndo();
    await rotateObjects(entry, delta);
    entry.rot = (entry.rot + delta) % 360;
  } else if (action === "up" && i > 0) {
    pushUndo();
    [S.pages[i - 1], S.pages[i]] = [S.pages[i], S.pages[i - 1]];
  } else if (action === "down" && i < S.pages.length - 1) {
    pushUndo();
    [S.pages[i + 1], S.pages[i]] = [S.pages[i], S.pages[i + 1]];
  } else return;
  S.selected = null;
  buildPages();
}

/** Keep objects on the same spot of the paper when the page is rotated. */
async function rotateObjects(entry, delta) {
  const vp = viewportOf(entry);
  const W = vp.width, H = vp.height;
  const rotPt = (x, y) => (delta === 90 ? [H - y, x] : [y, W - x]);
  for (const o of S.objects.filter((o) => o.page === entry.id)) {
    if (o.type === "text") {
      const [nx, ny] = rotPt(o.x, o.y);
      o.x = delta === 90 ? nx - o.w : nx;
      o.y = delta === 90 ? ny : ny - o.h;
      continue;
    }
    const a = rotPt(o.x, o.y), b = rotPt(o.x + o.w, o.y + o.h);
    if (o.type === "ink") {
      const sx = o.w / o.w0, sy = o.h / o.h0;
      o.strokes = o.strokes.map((st) => st.map(([px, py]) => {
        const ax = px * sx, ay = py * sy;
        return delta === 90 ? [o.h - ay, ax] : [ay, o.w - ax];
      }));
      [o.w0, o.h0] = [o.h, o.w];
    } else if (o.type === "highlight") {
      const sx = o.w / o.w0, sy = o.h / o.h0;
      o.rects = o.rects.map((r) => {
        const b = { x: r.x * sx, y: r.y * sy, w: r.w * sx, h: r.h * sy };
        return delta === 90
          ? { x: o.h - (b.y + b.h), y: b.x, w: b.h, h: b.w }
          : { x: b.y, y: o.w - (b.x + b.w), w: b.h, h: b.w };
      });
      [o.w0, o.h0] = [o.h, o.w];
    } else if (o.type === "image") {
      o.img = await rotateImage(o.img, delta);
      if (o.scan) o.scan.rot = (o.scan.rot + delta) % 360;
    }
    [o.w, o.h] = [o.h, o.w];
    o.x = Math.min(a[0], b[0]);
    o.y = Math.min(a[1], b[1]);
  }
}

async function rotateImage(imgId, delta) {
  const img = new Image();
  img.src = S.images[imgId];
  await img.decode();
  const c = document.createElement("canvas");
  c.width = img.naturalHeight;
  c.height = img.naturalWidth;
  const ctx = c.getContext("2d");
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((delta * Math.PI) / 180);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  const id = newId("img");
  // a photo stays a JPEG (as PNG it would be many times bigger)
  S.images[id] = S.images[imgId].startsWith("data:image/jpeg") ? c.toDataURL("image/jpeg", 0.9) : c.toDataURL("image/png");
  return id;
}

// ---------------------------------------------------------------------------
// Objects on the overlay
// ---------------------------------------------------------------------------
function makeObjEl(o) {
  const z = S.zoom;
  const el = document.createElement("div");
  el.className = `obj ${o.type}${o.cover ? " cover" : ""}`;
  el.dataset.id = o.id;
  el.style.left = `${o.x * z}px`;
  el.style.top = `${o.y * z}px`;
  if (o.type === "text") {
    el.textContent = o.str;
    const st = styleKey(o);
    Object.assign(el.style, {
      fontFamily: fontOf(o).css,
      fontSize: `${o.size * z}px`,
      fontWeight: st.includes("b") ? "bold" : "normal",
      fontStyle: st.includes("i") ? "italic" : "normal",
      textAlign: o.align || "left",
      color: o.color,
    });
    // a bundled font may still be loading: measure the box again once it is there
    if (fontOf(o).files) {
      const spec = `${el.style.fontStyle} ${el.style.fontWeight} 16px ${fontOf(o).css}`;
      if (!document.fonts.check(spec)) document.fonts.load(spec).then(() => measureText(o, el));
    }
  } else {
    el.style.width = `${o.w * z}px`;
    el.style.height = `${o.h * z}px`;
    if (o.type === "rect") el.style.background = o.color;
    if (o.type === "highlight") {
      const sx = (o.w / o.w0) * z, sy = (o.h / o.h0) * z;
      el.innerHTML = o.rects.map((r) =>
        `<i style="left:${r.x * sx}px;top:${r.y * sy}px;width:${r.w * sx}px;height:${r.h * sy}px;background:${o.color}"></i>`).join("");
    }
    if (o.type === "image") el.append(pictureEl(o));
    if (o.type === "ink") {
      const sw = o.width * z * Math.min(o.w / o.w0, o.h / o.h0);
      const lines = o.strokes
        .map((st) => `<polyline vector-effect="non-scaling-stroke" points="${st.map((p) => p.join(",")).join(" ")}"/>`)
        .join("");
      el.innerHTML = `<svg viewBox="0 0 ${o.w0} ${o.h0}" preserveAspectRatio="none"><g fill="none" stroke="${o.color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${lines}</g></svg>`;
    }
  }
  if (o.angle) el.style.transform = `rotate(${o.angle}deg)`;
  if (S.selected === o.id && S.editing !== o.id) {
    el.classList.add("sel");
    const corners = ["nw", "ne", "sw", "se"];
    if (ROTATABLE.has(o.type)) {
      // a visible rotate knob below the object (the toolbar sits above it), plus
      // invisible zones just outside the corners for those used to rotating there
      el.insertAdjacentHTML("beforeend", corners.map((d) => `<div class="rot-zone ${d}"></div>`).join("")
        + `<div class="rot-stem"></div><div class="rot-zone knob" data-tip="${tr("Tarik untuk memutar · Shift = per 15°")}">${ICONS.rotr}</div>`);
    }
    el.insertAdjacentHTML("beforeend", corners.map((d) => `<div class="handle ${d}" data-dir="${d}"></div>`).join(""));
  }
  return el;
}

function measureText(o, el) {
  if (o.type === "text" && el.isConnected) {
    o.w = el.offsetWidth / S.zoom;
    o.h = el.offsetHeight / S.zoom;
  }
}

/**
 * The <img> of an image object. A picture already on screen is moved into the new element
 * instead of made again: a new <img> decodes its data URL first and shows nothing meanwhile,
 * which made pictures blink on every zoom step and every resize move.
 */
const shownPictures = new Map(); // object id → <img>
function pictureEl(o) {
  let img = shownPictures.get(o.id);
  if (!img || img.dataset.img !== o.img) {
    img = document.createElement("img");
    img.draggable = false;
    img.alt = "";
    // WebKit decodes big pictures again in the background when their size changes and shows
    // nothing meanwhile; decode right away instead
    img.decoding = "sync";
    img.dataset.img = o.img;
    img.src = S.images[o.img];
    shownPictures.set(o.id, img);
  }
  img.style.opacity = o.opacity ?? 1;
  return img;
}

function renderObjects(pageId) {
  const div = pageEl(pageId);
  if (!div) return;
  const overlay = div.querySelector(".overlay");
  overlay.querySelectorAll(".obj").forEach((el) => el.remove());
  if (shownPictures.size > 64) for (const id of shownPictures.keys()) if (!objById(id)) shownPictures.delete(id);
  for (const o of S.objects.filter((o) => o.page === pageId)) {
    const el = makeObjEl(o);
    overlay.appendChild(el);
    measureText(o, el);
  }
}

/** Re-render one object in place (cheap; used while dragging/resizing). */
function updateObj(o) {
  const old = objEl(o.id);
  if (!old) return renderObjects(o.page);
  const el = makeObjEl(o);
  old.replaceWith(el);
  measureText(o, el);
  positionCtxbar();
}

function select(id) {
  if (S.editing && S.editing !== id) commitEditing();
  const prev = S.selected && objById(S.selected);
  S.selected = id;
  if (prev) updateObj(prev);
  const o = id && objById(id);
  if (o) updateObj(o);
  refreshUi();
}

// ---------------------------------------------------------------------------
// Text editing
// ---------------------------------------------------------------------------
function startEditing(id) {
  const o = objById(id);
  if (!o || o.type !== "text") return;
  S.selected = id;
  S.editing = id;
  updateObj(o);
  const el = objEl(id);
  el.contentEditable = "plaintext-only";
  if (el.contentEditable !== "plaintext-only") el.contentEditable = "true";
  el.classList.add("editing");
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  el.addEventListener("input", () => { measureText(o, el); positionCtxbar(); });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); commitEditing(true); }
  });
  refreshUi();
}

function commitEditing(keepSelected = true) {
  if (!S.editing) return;
  const id = S.editing;
  S.editing = null;
  const o = objById(id);
  const el = objEl(id);
  if (!o) return;
  const str = (el ? el.innerText : o.str).replace(/ /g, " ").replace(/\n$/, "");
  if (!str.trim()) {
    // Empty text is dropped. For an edited PDF text run this means: the text is deleted.
    S.objects = S.objects.filter((x) => x.id !== id);
    S.selected = null;
  } else {
    o.str = str;
    if (!keepSelected) S.selected = null;
  }
  renderObjects(o.page);
  refreshUi();
}

// ---------------------------------------------------------------------------
// "Edit Teks": clickable boxes on existing text runs of the original PDF
// ---------------------------------------------------------------------------
/** Bounding box (PDF user space) of a pdf.js text run, used to remove exactly its glyphs. */
function runRect(page, [a, b, c, d, e, f], width) {
  const dl = Math.hypot(a, b) || 1, ul = Math.hypot(c, d) || 1;
  const size = ul;
  const dir = [a / dl, b / dl], up = [c / ul, d / ul];
  const pts = [];
  for (const along of [0, width]) {
    for (const h of [-0.15 * size, 0.85 * size]) {
      pts.push([e + dir[0] * along + up[0] * h, f + dir[1] * along + up[1] * h]);
    }
  }
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { page, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), images: false };
}

async function getTextItems(entry) {
  const key = `${entry.src}:${rotationOf(entry)}`;
  if (S.textCache.has(key)) return S.textCache.get(key);
  const page = S.origPages[entry.src];
  const tc = await page.getTextContent();
  const vp = page.getViewport({ scale: 1, rotation: rotationOf(entry) });
  const items = [];
  tc.items.forEach((it, i) => {
    if (!it.str || !it.str.trim()) return;
    const tx = pdfjsLib.Util.transform(vp.transform, it.transform);
    if (Math.abs(Math.atan2(tx[1], tx[0])) > 0.02) return; // only text that reads horizontally on screen
    const [a, b, c, d, e, f] = it.transform;
    const dirLen = Math.hypot(a, b) || 1;
    const size = Math.hypot(tx[2], tx[3]);
    const style = tc.styles[it.fontName] || {};
    items.push({
      key: `${entry.src}:${i}`,
      str: it.str,
      x: tx[4],
      baseline: tx[5],
      size,
      w: it.width * (Math.hypot(tx[0], tx[1]) / dirLen),
      ...guessFont(it.fontName, style.fontFamily),
      target: runRect(entry.src, it.transform, it.width),
    });
  });
  S.textCache.set(key, items);
  return items;
}

async function renderTextBoxes(pageId) {
  const div = pageEl(pageId);
  const entry = entryOf(pageId);
  if (!div || !entry) return;
  const overlay = div.querySelector(".overlay");
  overlay.querySelectorAll(".tbox").forEach((el) => el.remove());
  if (S.tool !== "edittext") return;
  const items = await getTextItems(entry);
  if (S.tool !== "edittext") return;
  overlay.querySelectorAll(".tbox").forEach((el) => el.remove());
  const z = S.zoom;
  const used = new Set([...S.removals.map((r) => r.key), ...S.objects.map((o) => o.fromText).filter(Boolean)]);
  for (const it of items) {
    if (used.has(it.key)) continue;
    const b = document.createElement("div");
    b.className = "tbox";
    Object.assign(b.style, {
      left: `${(it.x - 1) * z}px`,
      top: `${(it.baseline - it.size * 0.9) * z}px`,
      width: `${(it.w + 2) * z}px`,
      height: `${it.size * 1.15 * z}px`,
    });
    b.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      e.preventDefault();
      editExistingText(pageId, it, div);
    });
    overlay.insertBefore(b, overlay.firstChild);
  }
}

/** Find the background and the ink color of a text run from the rendered page. */
function sampleColors(div, it) {
  const canvas = div.querySelector("canvas.render");
  const fallback = { bg: "#ffffff", fg: "#111111" };
  if (!canvas?.width) return fallback;
  const k = canvas.width / div.clientWidth * S.zoom;
  const x0 = Math.max(0, Math.floor(it.x * k)), y0 = Math.max(0, Math.floor((it.baseline - it.size * 0.8) * k));
  const w = Math.max(1, Math.min(canvas.width - x0, Math.ceil(it.w * k)));
  const h = Math.max(1, Math.min(canvas.height - y0, Math.ceil(it.size * 0.95 * k)));
  try {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const d = ctx.getImageData(x0, y0, w, h).data;
    // background = most common color; text = the pixel furthest from it
    const counts = new Map();
    for (let i = 0; i < d.length; i += 16) {
      const key = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let bgKey = 0, best = -1;
    counts.forEach((n, key) => { if (n > best) { best = n; bgKey = key; } });
    const bg = [((bgKey >> 10) & 31) << 3, ((bgKey >> 5) & 31) << 3, (bgKey & 31) << 3];
    let far = 0, fg = [17, 17, 17];
    for (let i = 0; i < d.length; i += 4) {
      const dist = Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]);
      if (dist > far) { far = dist; fg = [d[i], d[i + 1], d[i + 2]]; }
    }
    return { bg: toHex(...bg.map((v) => Math.min(255, v + 4))), fg: toHex(...fg) };
  } catch {
    return fallback;
  }
}

async function editExistingText(pageId, it, div) {
  commitEditing();
  const { bg, fg } = sampleColors(div, it);
  pushUndo();
  S.removals.push({ key: it.key, ...it.target });
  // The editable copy appears immediately, exactly over the old text; the page with the
  // old text removed is rendered in the background and swapped in when ready.
  const t = {
    id: newId("o"), page: pageId, type: "text", fromText: it.key,
    x: it.x, y: it.baseline - it.size * fontOf(it).baseline,
    str: it.str, size: Math.round(it.size * 10) / 10, font: it.font, bold: it.bold, italic: it.italic,
    color: fg, w: it.w, h: it.size * LINE_HEIGHT,
  };
  S.objects.push(t);
  renderObjects(pageId);
  renderTextBoxes(pageId);

  // While the page without the old text renders, blur just that spot so the old and the
  // new text don't show as a double image. The editable text sits above it, sharp.
  const z = S.zoom;
  const blur = document.createElement("div");
  blur.className = "pending-blur";
  Object.assign(blur.style, {
    left: `${(it.x - 3) * z}px`,
    top: `${(it.baseline - it.size * 1.0) * z}px`,
    width: `${(it.w + 6) * z}px`,
    height: `${it.size * 1.35 * z}px`,
  });
  div.querySelector(".overlay").prepend(blur);
  startEditing(t.id);

  let removed = false;
  try {
    const idx = S.removals.findIndex((r) => r.key === it.key);
    const counts = await applyRemovals();
    removed = idx >= 0 && counts[idx] > 0;
  } catch (e) {
    console.error(e);
  }
  if (!removed && S.removals.some((r) => r.key === it.key)) {
    // This run can't be cut out of the content stream: cover it tightly instead.
    S.removals = S.removals.filter((r) => r.key !== it.key);
    appliedKeys.delete(it.key);
    const cover = {
      id: newId("o"), page: pageId, type: "rect", cover: true, fromText: it.key,
      x: it.x - 0.5, y: it.baseline - it.size * 0.8, w: it.w + 1, h: it.size * 1.02, color: bg,
    };
    S.objects.splice(S.objects.indexOf(t), 0, cover); // below the new text
    // insert without re-rendering the text that is being typed in
    objEl(t.id)?.before(makeObjEl(cover));
    toast(tr("Teks ini tidak bisa dihapus permanen, jadi ditutup dengan warna latar."), false, 4000);
  }
  blur.classList.add("done");
  setTimeout(() => blur.remove(), 220);
}

// ---------------------------------------------------------------------------
// Form fields: real inputs over the PDF's fillable fields
// ---------------------------------------------------------------------------
async function widgetsOf(src) {
  if (!S.widgets.has(src)) S.widgets.set(src, await loadWidgets(S.origPages[src]).catch(() => []));
  return S.widgets.get(src);
}

const fieldValue = (w) => (w.name in S.formValues ? S.formValues[w.name] : w.initial);

async function renderFormLayer(pageId) {
  const entry = entryOf(pageId);
  if (!entry) return;
  const widgets = await widgetsOf(entry.src);
  const div = pageEl(pageId);
  if (!div) return;
  const overlay = div.querySelector(".overlay");
  overlay.querySelector(".form-layer")?.remove();
  if (!widgets.length) return;
  const layer = document.createElement("div");
  layer.className = "form-layer";
  const vp = viewportOf(entry);
  for (const w of widgets) {
    const [x1, y1, x2, y2] = vp.convertToViewportRectangle(w.rect);
    const box = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
    layer.appendChild(makeFieldEl(w, box, S.zoom, fieldValue(w), (v) => setFieldValue(w, v)));
  }
  overlay.prepend(layer); // below signatures/stamps placed on the page
}

function setFieldValue(w, v) {
  // one undo step per field while typing; every click on a box is its own step
  const continuous = w.kind === "text" || w.kind === "textarea";
  if (!continuous || S.formSession !== w.name) pushUndo();
  S.formSession = continuous ? w.name : null;
  S.formValues[w.name] = v;
  syncFieldEls($("#pages"), w, v);
  setDirty(true);
}

async function countFormFields() {
  let n = 0;
  const names = new Set();
  for (let i = 0; i < S.origPages.length; i++) (await widgetsOf(i)).forEach((w) => names.add(w.name));
  n = names.size;
  $("#form-chip").classList.toggle("hidden", !n);
  $("#form-count").textContent = tp(n, "{n} kolom formulir");
  $("#flatten").checked = S.flattenForm;
}

// ---------------------------------------------------------------------------
// Pointer interaction
// ---------------------------------------------------------------------------
function pagePoint(overlay, e) {
  const r = overlay.getBoundingClientRect();
  return [(e.clientX - r.left) / S.zoom, (e.clientY - r.top) / S.zoom];
}

function attachOverlay(overlay, pageId) {
  overlay.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const hitObj = e.target.closest(".obj");
    const [px, py] = pagePoint(overlay, e);

    if (hitObj && hitObj.dataset.id === S.editing) return; // caret placement inside edited text
    if (e.target.closest(".fld")) return; // typing into a form field

    if (S.tool === "place" && S.pending) {
      e.preventDefault();
      return placePending(pageId, px, py, e.shiftKey);
    }

    if (e.target.closest(".rot-zone") && hitObj) {
      e.preventDefault();
      return startRotate(overlay, objById(hitObj.dataset.id), e);
    }
    const handle = e.target.closest(".handle");
    if (handle && hitObj) {
      e.preventDefault();
      return startResize(overlay, objById(hitObj.dataset.id), handle.dataset.dir, e);
    }

    if (hitObj && S.tool !== "draw") {
      e.preventDefault();
      const o = objById(hitObj.dataset.id);
      const wasSelected = S.selected === o.id;
      select(o.id);
      return startMove(overlay, o, e, wasSelected);
    }

    commitEditing(false);
    if (S.tool === "text") {
      e.preventDefault();
      pushUndo();
      const st = S.style;
      const t = {
        id: newId("o"), page: pageId, type: "text",
        x: px, y: py - st.size * 0.6,
        str: "", size: st.size, font: st.font, bold: st.bold, italic: st.italic, color: st.color, w: 0, h: 0,
      };
      S.objects.push(t);
      renderObjects(pageId);
      startEditing(t.id);
    } else if (S.tool === "rect") {
      e.preventDefault();
      drawRect(overlay, pageId, px, py, e);
    } else if (S.tool === "highlight") {
      e.preventDefault();
      drawHighlight(overlay, pageId, px, py, e);
    } else if (S.tool === "draw") {
      e.preventDefault();
      drawInk(overlay, pageId, px, py, e);
    } else {
      select(null);
    }
  });

  overlay.addEventListener("dblclick", (e) => {
    const el = e.target.closest(".obj.text");
    if (el && S.editing !== el.dataset.id) startEditing(el.dataset.id);
  });
}

function dragLoop(onMove, onEnd) {
  const move = (ev) => { ev.preventDefault(); onMove(ev); };
  const up = (ev) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    onEnd?.(ev);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

// Snap guides: page centre lines and other objects' edges/centres.
function snapTargets(o) {
  const vp = viewportOf(entryOf(o.page));
  const xs = [vp.width / 2], ys = [vp.height / 2];
  for (const other of S.objects) {
    if (other.page !== o.page || other.id === o.id) continue;
    xs.push(other.x, other.x + other.w / 2, other.x + other.w);
    ys.push(other.y, other.y + other.h / 2, other.y + other.h);
  }
  return { xs, ys };
}
function showGuides(overlay, gx, gy) {
  overlay.querySelectorAll(".guide").forEach((g) => g.remove());
  if (gx != null) overlay.insertAdjacentHTML("beforeend", `<div class="guide v" style="left:${gx * S.zoom}px"></div>`);
  if (gy != null) overlay.insertAdjacentHTML("beforeend", `<div class="guide h" style="top:${gy * S.zoom}px"></div>`);
}

function startMove(overlay, o, e, wasSelected) {
  const [sx, sy] = pagePoint(overlay, e);
  const ox = o.x, oy = o.y;
  const snaps = snapTargets(o);
  const tol = 5 / S.zoom;
  let moved = false;
  dragLoop((ev) => {
    const [x, y] = pagePoint(overlay, ev);
    if (!moved && Math.hypot(x - sx, y - sy) < 3 / S.zoom) return;
    if (!moved) {
      pushUndo();
      moved = true;
      hideCtxbar();
    }
    let nx = ox + (x - sx), ny = oy + (y - sy);
    let gx = null, gy = null;
    if (!ev.altKey) {
      for (const [off, list] of [[0, snaps.xs], [o.w / 2, snaps.xs], [o.w, snaps.xs]]) {
        const hit = list.find((t) => Math.abs(nx + off - t) < tol);
        if (hit != null) { nx = hit - off; gx = hit; break; }
      }
      for (const [off, list] of [[0, snaps.ys], [o.h / 2, snaps.ys], [o.h, snaps.ys]]) {
        const hit = list.find((t) => Math.abs(ny + off - t) < tol);
        if (hit != null) { ny = hit - off; gy = hit; break; }
      }
    }
    o.x = nx;
    o.y = ny;
    showGuides(overlay, gx, gy);
    const el = objEl(o.id);
    el.classList.add("dragging");
    el.style.left = `${o.x * S.zoom}px`;
    el.style.top = `${o.y * S.zoom}px`;
  }, (ev) => {
    showGuides(overlay, null, null);
    if (!moved) {
      // Click on an already selected text: start typing.
      if (wasSelected && o.type === "text") startEditing(o.id);
      return;
    }
    // Dropped onto another page? Move the object there.
    const target = document.elementsFromPoint(ev.clientX, ev.clientY).find((n) => n.classList?.contains("page"));
    if (target && target.dataset.id !== o.page) {
      const from = overlay.getBoundingClientRect();
      const to = target.querySelector(".overlay").getBoundingClientRect();
      o.x += (from.left - to.left) / S.zoom;
      o.y += (from.top - to.top) / S.zoom;
      const oldPage = o.page;
      o.page = target.dataset.id;
      renderObjects(oldPage);
      renderObjects(o.page);
    } else {
      updateObj(o);
    }
    refreshUi();
  });
}

// Rotation helpers (screen coordinates, y down; positive angle = clockwise like CSS rotate).
const ROTATABLE = new Set(["image", "ink", "text"]);
const rad = (deg) => (deg * Math.PI) / 180;
function rot([x, y], deg) {
  const c = Math.cos(rad(deg)), s = Math.sin(rad(deg));
  return [x * c - y * s, x * s + y * c];
}

/**
 * Resize from a corner. Works for rotated objects too: the opposite corner stays fixed and
 * the pointer is measured along the object's own (rotated) axes.
 */
function startResize(overlay, o, dir, e) {
  pushUndo();
  hideCtxbar();
  const start = { w: o.w, h: o.h, size: o.size };
  const ang = o.angle || 0;
  const sx = dir.includes("w") ? -1 : 1, sy = dir.includes("n") ? -1 : 1;
  const c0 = [o.x + o.w / 2, o.y + o.h / 2];
  const a = rot([(-sx * o.w) / 2, (-sy * o.h) / 2], ang);
  const anchor = [c0[0] + a[0], c0[1] + a[1]];
  const aspect = o.w / o.h;
  dragLoop((ev) => {
    const p = pagePoint(overlay, ev);
    const [dx, dy] = rot([p[0] - anchor[0], p[1] - anchor[1]], -ang);
    let w = Math.max(8, sx * dx), h = Math.max(8, sy * dy);
    const keep = o.type === "text" || ((o.type === "image" || o.type === "ink") && !ev.shiftKey);
    if (keep) {
      if (w / h > aspect) h = w / aspect;
      else w = h * aspect;
    }
    if (o.type === "text") {
      o.size = Math.max(4, Math.round(start.size * (w / start.w) * 10) / 10);
      w = start.w * (o.size / start.size);
      h = start.h * (o.size / start.size);
    } else {
      o.w = w;
      o.h = h;
    }
    const off = rot([(sx * w) / 2, (sy * h) / 2], ang);
    o.x = anchor[0] + off[0] - w / 2;
    o.y = anchor[1] + off[1] - h / 2;
    updateObj(o);
  }, () => refreshUi());
}

/** Rotate by dragging just outside a corner. Shift = 15° steps; snaps to right angles. */
function startRotate(overlay, o, e) {
  pushUndo();
  hideCtxbar();
  const c = [o.x + o.w / 2, o.y + o.h / 2];
  const p0 = pagePoint(overlay, e);
  const a0 = Math.atan2(p0[1] - c[1], p0[0] - c[0]);
  const ang0 = o.angle || 0;
  const badge = document.createElement("div");
  badge.className = "angle-badge";
  document.body.appendChild(badge);
  document.body.classList.add("rotating");
  dragLoop((ev) => {
    const p = pagePoint(overlay, ev);
    let ang = ang0 + ((Math.atan2(p[1] - c[1], p[0] - c[0]) - a0) * 180) / Math.PI;
    ang = ((ang % 360) + 360) % 360;
    if (ev.shiftKey) ang = Math.round(ang / 15) * 15;
    else {
      const near = Math.round(ang / 90) * 90;
      if (Math.abs(ang - near) < 4) ang = near;
    }
    ang %= 360;
    o.angle = Math.round(ang * 10) / 10;
    const el = objEl(o.id);
    if (el) el.style.transform = o.angle ? `rotate(${o.angle}deg)` : "";
    badge.textContent = `${Math.round(o.angle > 180 ? o.angle - 360 : o.angle)}°`;
    badge.style.transform = `translate(${ev.clientX + 16}px, ${ev.clientY + 16}px)`;
  }, () => {
    badge.remove();
    document.body.classList.remove("rotating");
    if (!o.angle) delete o.angle;
    updateObj(o);
    refreshUi();
  });
}

function drawRect(overlay, pageId, x0, y0, e) {
  const draft = document.createElement("div");
  draft.className = "draft";
  overlay.appendChild(draft);
  let box = null;
  dragLoop((ev) => {
    const [x, y] = pagePoint(overlay, ev);
    box = { x: Math.min(x0, x), y: Math.min(y0, y), w: Math.abs(x - x0), h: Math.abs(y - y0) };
    Object.assign(draft.style, {
      left: `${box.x * S.zoom}px`, top: `${box.y * S.zoom}px`,
      width: `${box.w * S.zoom}px`, height: `${box.h * S.zoom}px`,
    });
  }, () => {
    draft.remove();
    if (!box || box.w < 3 || box.h < 3) return;
    pushUndo();
    const o = { id: newId("o"), page: pageId, type: "rect", ...box, color: S.style.rectColor };
    S.objects.push(o);
    renderObjects(pageId);
    select(o.id);
  });
}

function drawInk(overlay, pageId, x0, y0, e) {
  const pts = [[x0, y0]];
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  Object.assign(svg.style, { position: "absolute", inset: "0", width: "100%", height: "100%", pointerEvents: "none", overflow: "visible" });
  const line = document.createElementNS(svgNS, "polyline");
  for (const [k, v] of Object.entries({
    fill: "none", stroke: S.style.inkColor, "stroke-width": S.style.inkWidth * S.zoom,
    "stroke-linecap": "round", "stroke-linejoin": "round",
  })) line.setAttribute(k, v);
  svg.appendChild(line);
  overlay.appendChild(svg);
  const upd = () => line.setAttribute("points", pts.map(([x, y]) => `${x * S.zoom},${y * S.zoom}`).join(" "));
  upd();
  dragLoop((ev) => {
    const evs = ev.getCoalescedEvents?.() || [ev];
    for (const ce of evs) {
      const p = pagePoint(overlay, ce);
      const last = pts[pts.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) * S.zoom >= 1.2) pts.push(p);
    }
    upd();
  }, () => {
    svg.remove();
    pushUndo();
    const pad = S.style.inkWidth;
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    let minX = Math.min(...xs) - pad, minY = Math.min(...ys) - pad;
    let maxX = Math.max(...xs) + pad, maxY = Math.max(...ys) + pad;
    // Strokes drawn in quick succession merge into one object (e.g. a handwritten signature).
    const prev = S.objects[S.objects.length - 1];
    const merge = prev && prev.type === "ink" && prev.page === pageId && Date.now() - prev.t < 1500 &&
      prev.color === S.style.inkColor && prev.width === S.style.inkWidth && prev.w === prev.w0 && prev.h === prev.h0;
    if (merge) {
      S.undo.pop();
      const strokes = prev.strokes.map((st) => st.map(([x, y]) => [x + prev.x, y + prev.y]));
      strokes.push(pts);
      minX = Math.min(minX, prev.x); minY = Math.min(minY, prev.y);
      maxX = Math.max(maxX, prev.x + prev.w); maxY = Math.max(maxY, prev.y + prev.h);
      Object.assign(prev, inkBox(strokes, minX, minY, maxX, maxY), { t: Date.now() });
    } else {
      S.objects.push({
        id: newId("o"), page: pageId, type: "ink", color: S.style.inkColor, width: S.style.inkWidth, t: Date.now(),
        ...inkBox([pts], minX, minY, maxX, maxY),
      });
    }
    renderObjects(pageId);
    setDirty(true);
  });
}

/**
 * Stabilo: drag over text and the marks snap to the text lines under the drag box
 * (clipped to whole characters). A plain click marks the run under the cursor.
 * Where there is no text, the dragged box itself is marked.
 */
function drawHighlight(overlay, pageId, x0, y0, e) {
  const draft = document.createElement("div");
  draft.className = "draft hl-draft";
  overlay.appendChild(draft);
  let box = { x: x0, y: y0, w: 0, h: 0 };
  dragLoop((ev) => {
    const [x, y] = pagePoint(overlay, ev);
    box = { x: Math.min(x0, x), y: Math.min(y0, y), w: Math.abs(x - x0), h: Math.abs(y - y0) };
    Object.assign(draft.style, {
      left: `${box.x * S.zoom}px`, top: `${box.y * S.zoom}px`,
      width: `${box.w * S.zoom}px`, height: `${box.h * S.zoom}px`, background: S.style.hlColor,
    });
  }, async () => {
    draft.remove();
    const entry = entryOf(pageId);
    const items = await getTextItems(entry);
    const click = box.w < 3 && box.h < 3;
    const rects = [];
    for (const it of items) {
      const top = it.baseline - it.size * 0.85, h = it.size * 1.1;
      const ix0 = it.x, ix1 = it.x + it.w;
      if (click) {
        if (x0 >= ix0 && x0 <= ix1 && y0 >= top && y0 <= top + h) rects.push({ x: ix0, y: top, w: it.w, h });
        continue;
      }
      if (ix1 < box.x || ix0 > box.x + box.w || top + h < box.y || top > box.y + box.h) continue;
      // clip to the drag box, snapped to whole characters
      const cw = it.w / Math.max(1, [...it.str].length);
      const a = Math.max(ix0, ix0 + Math.floor((box.x - ix0) / cw) * cw);
      const b = Math.min(ix1, ix0 + Math.ceil((box.x + box.w - ix0) / cw) * cw);
      if (b - a > 0.5) rects.push({ x: a, y: top, w: b - a, h });
    }
    // merge pieces on the same line that touch
    rects.sort((p, q) => p.y - q.y || p.x - q.x);
    const merged = [];
    for (const r of rects) {
      const m = merged[merged.length - 1];
      if (m && Math.abs(m.y - r.y) < r.h * 0.3 && r.x - (m.x + m.w) < r.h * 0.6) {
        const right = Math.max(m.x + m.w, r.x + r.w);
        m.y = Math.min(m.y, r.y);
        m.h = Math.max(m.h, r.h);
        m.w = right - m.x;
      } else merged.push({ ...r });
    }
    if (!merged.length) {
      if (click || box.w < 4 || box.h < 4) return;
      merged.push({ ...box });
    }
    const minX = Math.min(...merged.map((r) => r.x)), minY = Math.min(...merged.map((r) => r.y));
    const maxX = Math.max(...merged.map((r) => r.x + r.w)), maxY = Math.max(...merged.map((r) => r.y + r.h));
    const w = maxX - minX, h = maxY - minY;
    pushUndo();
    S.objects.push({
      id: newId("o"), page: pageId, type: "highlight", color: S.style.hlColor,
      x: minX, y: minY, w, h, w0: w, h0: h,
      rects: merged.map((r) => ({ x: r.x - minX, y: r.y - minY, w: r.w, h: r.h })),
    });
    renderObjects(pageId);
  });
}

function inkBox(absStrokes, minX, minY, maxX, maxY) {
  const w = Math.max(1, maxX - minX), h = Math.max(1, maxY - minY);
  return {
    x: minX, y: minY, w, h, w0: w, h0: h,
    strokes: absStrokes.map((st) => st.map(([x, y]) => [+(x - minX).toFixed(2), +(y - minY).toFixed(2)])),
  };
}

const placeWidth = (entry) => Math.min(170, viewportOf(entry).width * 0.35);

function placePending(pageId, px, py, keepGoing = false) {
  const p = S.pending;
  pushUndo();
  const width = p.width ?? placeWidth(entryOf(pageId));
  const height = (width * p.h) / p.w;
  const o = p.make
    ? { id: newId("o"), page: pageId, ...p.make(px - width / 2, py - height / 2) }
    : { id: newId("o"), page: pageId, type: "image", img: p.img, x: px - width / 2, y: py - height / 2, w: width, h: height,
        ...(p.opacity != null && p.opacity < 1 ? { opacity: p.opacity } : {}), ...(p.photo ? { photo: true } : {}), ...(p.pasfoto ? { pasfoto: p.pasfoto } : {}) };
  S.objects.push(o);
  renderObjects(pageId);
  if (keepGoing) return;
  setTool("select");
  select(o.id);
  toast(tr("{label} ditempatkan. Seret untuk memindah, tarik sudut untuk ubah ukuran.", { label: p.label[0].toUpperCase() + p.label.slice(1) }), false, 3500);
}

const placeHelp = () => `
  <span class="pl-item"><kbd>${tr("Klik")}</kbd>${tr("Tempatkan")}</span>
  <span class="pl-sep"></span>
  <span class="pl-item"><kbd>Shift</kbd><b>+</b><kbd>${tr("Klik")}</kbd>${tr("Tempel berkali-kali")}</span>
  <span class="pl-sep"></span>
  <span class="pl-item"><kbd>Esc</kbd>${tr("Batal")}</span>`;
const placeOffpage = () => `<span class="pl-item">${tr("Arahkan ke halaman PDF")}</span>`;

/** After "Tempatkan": a preview of the signature follows the cursor until the user clicks a page. */
function startPlacement(dataUrl, w, h, opts = {}) {
  const img = newId("img");
  S.images[img] = dataUrl;
  setTool("place");
  S.pending = { img, w, h, label: tr("tanda tangan"), ...opts };
  const ghost = $("#place-ghost");
  ghost.querySelector("img").src = dataUrl;
  ghost.classList.add("hidden");
  refreshUi();
}

function movePlacementGhost(e) {
  const ghost = $("#place-ghost");
  if (S.tool !== "place" || !S.pending) return ghost.classList.add("hidden");
  const pageDiv = e.target.closest?.(".page");
  const entry = pageDiv && entryOf(pageDiv.dataset.id);
  const overViewer = e.target.closest?.("#viewer");
  if (!overViewer || e.target.closest("#ctxbar")) return ghost.classList.add("hidden");
  ghost.classList.remove("hidden");
  ghost.classList.toggle("off-page", !entry);
  const img = ghost.querySelector("img");
  const width = (S.pending.width ?? (entry ? placeWidth(entry) : 150)) * S.zoom;
  const height = (width * S.pending.h) / S.pending.w;
  img.style.width = `${width}px`;
  img.style.height = `${height}px`;
  const label = ghost.querySelector(".place-label");
  label.style.top = `${height / 2 + 12}px`;
  const html = entry ? placeHelp() : placeOffpage();
  if (label.innerHTML !== html) label.innerHTML = html;
  ghost.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`;
}

// ---------------------------------------------------------------------------
// Object commands
// ---------------------------------------------------------------------------
function deleteSelected() {
  const o = S.selected && objById(S.selected);
  if (!o) return;
  S.editing = null;
  pushUndo();
  S.objects = S.objects.filter((x) => x !== o);
  S.selected = null;
  renderObjects(o.page);
  renderTextBoxes(o.page);
  refreshUi();
}

function duplicate(o, dx = 12, dy = 12) {
  pushUndo();
  const c = { ...structuredClone(o), id: newId("o"), x: o.x + dx, y: o.y + dy };
  delete c.fromText;
  S.objects.push(c);
  renderObjects(c.page);
  select(c.id);
}

function bringFront(o) {
  pushUndo();
  S.objects = S.objects.filter((x) => x !== o).concat(o);
  renderObjects(o.page);
}

function applyProp(fn) {
  const o = S.selected && objById(S.selected);
  if (!o) return;
  pushUndo();
  const wasEditing = S.editing === o.id;
  if (wasEditing) commitEditing();
  fn(o);
  updateObj(o);
  if (wasEditing) startEditing(o.id);
  refreshUi();
}

// ---------------------------------------------------------------------------
// Tools, context bar, hints
// ---------------------------------------------------------------------------
const HINTS = {
  select: "Klik objek untuk memilih, seret untuk memindah (bisa antar halaman). Tahan Alt untuk menonaktifkan snap.",
  text: "Klik di halaman untuk mengetik. Klik ganda teks untuk mengedit.",
  edittext: "Klik teks bertanda biru. Teks lama dihapus dari file, lalu bisa kamu ketik ulang.",
  draw: "Coret bebas. Coretan yang berurutan digabung jadi satu objek.",
  rect: "Seret untuk menutup area. Saat disimpan, teks & gambar di bawahnya dihapus permanen dari file.",
  place: "Klik di halaman untuk menempatkan. Shift+klik untuk menempel berkali-kali. Esc untuk batal.",
  highlight: "Seret di atas teks untuk menandai (otomatis mengikuti baris). Klik satu kata untuk menandainya.",
};

function setTool(tool) {
  commitEditing(false);
  if (tool !== "select" && S.selected) select(null);
  S.tool = tool;
  if (tool !== "place") {
    S.pending = null;
    $("#place-ghost").classList.add("hidden");
  }
  $$("#tools [data-tool]").forEach((b) => b.classList.toggle("active", b.dataset.tool === tool));
  $$(".overlay").forEach((ov) => (ov.className = `overlay tool-${tool}`));
  S.pages.forEach((p) => renderTextBoxes(p.id));
  refreshUi();
}

function refreshUi() {
  $("#status-hint").textContent = S.pdf ? keys(tr(HINTS[S.tool] || "")) : "";
  setDirty(S.dirty);
  buildCtxbar();
}

function swatchesHtml(current, name) {
  const cur = (current || "").toLowerCase();
  return `<div class="swatches" data-swatch="${name}">${COLORS.map((c) =>
    `<button data-color="${c}" class="${c === cur ? "active" : ""}" style="--c:${c}" data-tip="${c}"></button>`).join("")}
    <button class="custom ${COLORS.includes(cur) ? "" : "active"}" data-tip="${tr("Warna lain")}"><input type="color" value="${cur.length === 7 ? cur : "#000000"}"/></button></div>`;
}

function buildCtxbar() {
  const bar = $("#ctxbar");
  const o = S.selected && objById(S.selected);
  const kind = o ? o.type : { text: "text", draw: "ink", rect: "rect", place: "place", highlight: "highlight" }[S.tool];
  if (!S.pdf || !kind) return hideCtxbar();
  if (kind === "place") {
    if (!S.pending) return hideCtxbar();
    bar.innerHTML = `<div class="place-msg"><img src="${S.images[S.pending.img]}" alt=""/>${tr("Klik di halaman untuk menempatkan {label}", { label: S.pending.label })}</div>
      <button data-act="cancel-place" class="ghost">${tr("Batal")}</button>`;
    bar.classList.remove("hidden");
    bar.dataset.mode = "tool";
    return positionCtxbar();
  }
  const src = o || { ...S.style, color: { ink: S.style.inkColor, rect: S.style.rectColor, highlight: S.style.hlColor }[kind] ?? S.style.color, width: S.style.inkWidth };
  let html = "";
  if (kind === "text") {
    const font = FONTS[src.font] ? src.font : "Helvetica";
    html += `<select data-k="font" class="font-pick" data-tip="${tr("Font")}" style="font-family:${FONTS[font].css.replaceAll("'", "&quot;")}">${Object.entries(FONTS).map(([f, d]) =>
      `<option value="${f}" ${font === f ? "selected" : ""} style="font-family:${d.css.replaceAll("'", "&quot;")}">${d.label}</option>`).join("")}</select>
      <button data-act="size-" data-tip="${tr("Perkecil huruf")}">${ICONS.minus}</button>
      <input type="number" data-k="size" min="4" max="200" step="0.5" value="${src.size}"/>
      <button data-act="size+" data-tip="${tr("Perbesar huruf")}">${ICONS.plus}</button>
      <span class="ctx-sep"></span>
      <button data-act="bold" class="${src.bold ? "on" : ""}" data-tip="${tr("Tebal huruf")}">${ICONS.bold}</button>
      <button data-act="italic" class="${src.italic && hasItalic(font) ? "on" : ""}" data-tip="${hasItalic(font) ? tr("Miring") : tr("Font ini tidak punya huruf miring")}" ${hasItalic(font) ? "" : "disabled"}>${ICONS.italic}</button>
      <span class="ctx-sep"></span>
      ${["left", "center", "right"].map((a) => `<button data-act="align" data-align="${a}" class="${(src.align || "left") === a ? "on" : ""}" data-tip="${tr({ left: "Rata kiri", center: "Rata tengah", right: "Rata kanan" }[a])}">${ICONS[`align_${a}`]}</button>`).join("")}
      <span class="ctx-sep"></span>${swatchesHtml(src.color, "color")}`;
  } else if (kind === "ink") {
    html += `${swatchesHtml(src.color, "color")}<span class="ctx-sep"></span>
      <span class="label">${tr("Tebal")}</span><input type="range" data-k="width" min="0.5" max="12" step="0.5" value="${src.width}"/>`;
  } else if (kind === "highlight") {
    html += `<span class="label">${tr("Stabilo")}</span><div class="swatches" data-swatch="color">${HIGHLIGHT_COLORS.map((c) =>
      `<button data-color="${c}" class="${c === (src.color || "").toLowerCase() ? "active" : ""}" style="--c:${c}"></button>`).join("")}</div>`;
  } else if (kind === "rect") {
    html += `<span class="label">${tr("Warna")}</span>${swatchesHtml(src.color, "color")}`;
  } else if (kind === "image") {
    // photos (scans, pasted pictures, pas foto) can be opened again in the scanner or as a pas foto
    html += o && (o.scan || o.photo)
      ? `<button data-act="img-scan" class="with-label" data-tip="${tr("Rapikan seperti hasil scan")}">${ICONS.scan}<span>${tr("Scan")}</span></button>
         <button data-act="img-pasfoto" class="with-label" data-tip="${tr("Jadikan pas foto")}">${ICONS.portrait}<span>${tr("Pas foto")}</span></button>`
      : `<span class="label">${tr("Tanda tangan / gambar")}</span>`;
  }
  if (o && ROTATABLE.has(o.type)) {
    const shown = o.angle ? Math.round(o.angle > 180 ? o.angle - 360 : o.angle) : 0;
    html += `<span class="ctx-sep"></span><button data-act="unrotate" class="angle-btn ${shown ? "on" : ""}" data-tip="${shown ? tr("Klik untuk kembali lurus") : tr("Seret di luar pojok objek untuk memutar")}">${ICONS.rotr}<span>${shown}°</span></button>`;
  }
  if (o) {
    html += `<span class="ctx-sep"></span>
      <button data-act="front" data-tip="${tr("Bawa ke depan")}">${ICONS.front}</button>
      <button data-act="dup" data-tip="${tr("Duplikat · Ctrl+D")}">${ICONS.copy}</button>
      <button data-act="del" class="danger" data-tip="${tr("Hapus · Delete")}">${ICONS.trash}</button>`;
  }
  bar.innerHTML = html;
  bar.classList.remove("hidden");
  bar.dataset.mode = o ? "object" : "tool";
  positionCtxbar();
}

function hideCtxbar() { $("#ctxbar").classList.add("hidden"); }

function positionCtxbar() {
  const bar = $("#ctxbar");
  if (bar.classList.contains("hidden")) return;
  const viewer = $("#viewer").getBoundingClientRect();
  const bw = bar.offsetWidth, bh = bar.offsetHeight;
  let left, top;
  const el = S.selected && objEl(S.selected);
  if (bar.dataset.mode === "object" && el) {
    const r = el.getBoundingClientRect();
    left = r.left + r.width / 2 - bw / 2;
    top = r.top - bh - 14;
    if (top < viewer.top + 8) top = r.bottom + 14;
  } else {
    left = viewer.left + viewer.width / 2 - bw / 2;
    top = viewer.top + 12;
  }
  left = Math.max(viewer.left + 8, Math.min(left, viewer.right - bw - 8));
  top = Math.max(viewer.top + 8, Math.min(top, viewer.bottom - bh - 8));
  Object.assign(bar.style, { position: "fixed", left: `${left}px`, top: `${top}px` });
}

function setStyleOrObj(key, value) {
  const o = S.selected && objById(S.selected);
  const prop = (kind) => (key === "color" ? { ink: "inkColor", rect: "rectColor", text: "color", highlight: "hlColor" }[kind] : key === "width" ? "inkWidth" : key);
  const kind = o ? o.type : { text: "text", draw: "ink", rect: "rect", highlight: "highlight" }[S.tool];
  if (kind && kind !== "image") S.style[prop(kind)] = value;
  if (o) applyProp((x) => (x[key] = value));
  else buildCtxbar();
}

function bindCtxbar() {
  const bar = $("#ctxbar");
  // keep text focus while clicking buttons
  bar.addEventListener("mousedown", (e) => { if (e.target.closest("button") && !e.target.matches("input")) e.preventDefault(); });
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || b.classList.contains("custom")) return;
    const o = S.selected && objById(S.selected);
    if (b.dataset.color) return setStyleOrObj("color", b.dataset.color);
    const src = o || S.style;
    switch (b.dataset.act) {
      case "size-": return setStyleOrObj("size", Math.max(4, Math.round((src.size - 1) * 2) / 2));
      case "size+": return setStyleOrObj("size", Math.min(200, Math.round((src.size + 1) * 2) / 2));
      case "bold": return setStyleOrObj("bold", !src.bold);
      case "italic": return setStyleOrObj("italic", !src.italic);
      case "align": return setStyleOrObj("align", b.dataset.align);
      case "front": return o && bringFront(o);
      case "dup": return o && duplicate(o);
      case "del": return deleteSelected();
      case "cancel-place": return setTool("select");
      case "unrotate": return o && o.angle && applyProp((x) => delete x.angle);
      case "img-scan": return o && rescanImage(o);
      case "img-pasfoto": return o && pasFotoImage(o);
    }
  });
  bar.addEventListener("change", (e) => {
    const k = e.target.dataset.k;
    if (k === "font") setStyleOrObj("font", e.target.value);
    else if (k === "size") setStyleOrObj("size", Math.min(200, Math.max(4, parseFloat(e.target.value) || 12)));
    else if (k === "width") setStyleOrObj("width", parseFloat(e.target.value));
    else if (e.target.type === "color") setStyleOrObj("color", e.target.value);
  });
}

// ---------------------------------------------------------------------------
// Zoom
// ---------------------------------------------------------------------------
function fitZoom() {
  if (!S.pdfPages.length) return 1;
  const maxW = Math.max(...S.pages.map((p) => viewportOf(p).width));
  const avail = $("#viewer").clientWidth - 64;
  return Math.max(0.25, Math.min(1.75, Math.floor((avail / maxW) * 20) / 20));
}

function updateZoomUi() {
  $("#zoom-label").textContent = `${Math.round(S.zoom * 100)}%`;
  $("#zoom-range").value = Math.round(S.zoom * 100);
}

function setZoom(z, anchor) {
  if (!S.pdf) return;
  commitEditing();
  const viewer = $("#viewer");
  const old = S.zoom;
  S.zoom = Math.min(3, Math.max(0.25, Math.round(z * 100) / 100));
  if (S.zoom === old) return;
  const ax = anchor?.x ?? viewer.clientWidth / 2, ay = anchor?.y ?? viewer.clientHeight / 2;
  const cx = (viewer.scrollLeft + ax) / old, cy = (viewer.scrollTop + ay) / old;
  updateZoomUi();
  zoomPages();
  viewer.scrollLeft = cx * S.zoom - ax;
  viewer.scrollTop = cy * S.zoom - ay;
}

// ---------------------------------------------------------------------------
// Save
// ---------------------------------------------------------------------------
/** Save the document, or with `pageIds` only those pages (extract) as a new PDF. */
/** Everything that saving applies, in memory: redaction, pages, objects, forms. */
async function buildOutput(pageIds = null, cache = null) {
  const view = pageIds ? { ...S, pages: S.pages.filter((p) => pageIds.includes(p.id)), allPages: S.pages } : S;
  // 1. Permanently remove what is under "Tutup Area" boxes and the edited text runs.
  //    With a cache (split into several files) this is done once for all pages.
  let source = S.bytes, report = null, coverStart = 0;
  if (cache?.source) ({ source, report, coverStart } = cache);
  else {
    const targets = S.removals.map(({ key, ...t }) => t);
    coverStart = targets.length;
    const pagesForBoxes = cache ? S.pages : view.pages;
    for (const o of S.objects) {
      if (o.type !== "rect") continue;
      const entry = pagesForBoxes.find((p) => p.id === o.page);
      if (!entry) continue;
      targets.push({ page: entry.src, ...rectToUserSpace(S, entry, o), images: true, color: hexToBytes(o.color) });
    }
    if (targets.length) ({ bytes: source, report } = await redactPdf(S.bytes, targets));
    if (cache) Object.assign(cache, { source, report, coverStart });
  }
  // 2. Apply pages, text, signatures, drawings and form values.
  const { bytes, replacedChars } = await buildPdf(view, source, loadFallbackFonts);
  return { bytes, replacedChars, report, coverStart };
}

/** What could not be done perfectly in an output (shown after saving and before sharing). */
function outputNotes({ replacedChars, report }) {
  const notes = [];
  if (replacedChars) notes.push(tr("beberapa karakter (mis. emoji atau aksara Asia) belum didukung dan diganti '?'"));
  if (report && (report.images_unsupported || report.forms_skipped)) {
    notes.push(tr("{n} gambar/objek di bawah Tutup Area formatnya tidak bisa dihapus otomatis, jadi hanya tertutup kotak", { n: report.images_unsupported + report.forms_skipped }));
  }
  return notes;
}

/** Explain after saving what could not be done perfectly. */
async function reportSaved(path, { replacedChars, report, coverStart }, extra = "") {
  const notes = outputNotes({ replacedChars, report });
  const removedUnderBoxes = report ? report.glyphs.slice(coverStart).reduce((a, b) => a + b, 0) : 0;
  const info = (removedUnderBoxes || report?.images_redacted
    ? " · " + tr("{chars} huruf & {images} gambar di bawah Tutup Area dihapus permanen", { chars: removedUnderBoxes, images: report.images_redacted })
    : "") + extra;
  if (notes.length) {
    await ask(tr("File tersimpan{info}.\n\nPerhatian: {notes}.", { info, notes: notes.join("; ") }), { title: "PDFee", kind: "warning" });
  } else {
    toast(tr("Tersimpan: {name}", { name: path.split(/[\\/]/).pop() }) + info, false, 4500);
  }
}

/** The save dialog starts in Downloads/PDFee Desktop on every system. */
const saveDir = () => invoke("save_dir").catch(() => null);

async function pickSavePath(suggested) {
  const name = suggested.split(/[\\/]/).pop();
  const dir = await saveDir();
  const defaultPath = dir ? joinPath(dir, name) : suggested;
  const target = await saveDialog({ defaultPath, filters: [{ name: "PDF", extensions: ["pdf"] }] });
  if (!target) return null;
  const path = /\.pdf$/i.test(target) ? target : `${target}.pdf`;
  if (S.path && !S.isNew && path === S.path && !(await ask(tr("Timpa file asli? File asli akan diganti."), { title: "PDFee", kind: "warning" }))) return null;
  return path;
}

function saveErrorText(e) {
  const msg = String(e?.message || e);
  return /encrypt/i.test(msg) ? tr("PDF ini terenkripsi, belum bisa disimpan ulang.") : tr("Gagal menyimpan: {e}", { e: tErr(msg) });
}

async function savePdf({ pageIds = null } = {}) {
  if (!S.pdf) return;
  commitEditing();
  await removalQueue;
  const base = S.path ? S.path.replace(/\.pdf$/i, "") : tr("dokumen");
  let suffix = S.isNew ? "" : "edited";
  if (pageIds) {
    const nums = S.pages.map((p, i) => (pageIds.includes(p.id) ? i + 1 : null)).filter(Boolean);
    suffix = `${tr("halaman")}-${compactRanges(nums)}`;
  }
  const path = await pickSavePath(`${base}${suffix ? `-${suffix}` : ""}.pdf`);
  if (!path) return;
  const btn = $("#btn-save");
  btn.disabled = true;
  try {
    toast(tr("Menyimpan…"), false, 20000);
    const out = await buildOutput(pageIds);
    // Rust drops deleted pages for good and writes the file.
    await invoke("write_file", out.bytes, { headers: { "x-path": encodeURIComponent(path) } });
    if (!pageIds) {
      setDirty(false); // first, so the autosave doesn't write the draft again meanwhile
      await discardDraft(); // everything is in the saved file now
      if (S.isNew) {
        // a document made here now has a home on disk
        S.isNew = false;
        S.path = path;
        S.name = path.split(/[\\/]/).pop();
        S.draftId = draftIdFor(path);
      }
      setDirty(false);
    }
    await reportSaved(path, out);
  } catch (e) {
    console.error(e);
    toast(saveErrorText(e), true, 6000);
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Bagikan (share): hand the edited PDF to WhatsApp, Telegram, email… without saving it
// somewhere first. The PDF goes to PDFee's cache folder and is removed after 24 hours
// (src-tauri/src/share.rs). Only the ways that work on this computer are shown.
// ---------------------------------------------------------------------------
let shareCaps = null;
let shareCache = null; // { key, bytes, path, notes, at }: reused while nothing changed
let shareRun = 0;

async function prepareShare() {
  commitEditing();
  await removalQueue;
  const name = S.name || `${tr("dokumen")}.pdf`;
  const key = `${snapshot()}|${name}`;
  const fresh = shareCache && Date.now() - shareCache.at < 60 * 60 * 1000;
  if (fresh && shareCache.key === key && shareCache.bytes === S.bytes) return shareCache;
  const out = await buildOutput();
  const path = await invoke("share_prepare", out.bytes, { headers: { "x-name": encodeURIComponent(name) } });
  // out.bytes: the whole edited document, page i = S.pages[i] (for "Salin sebagai gambar")
  shareCache = { key, bytes: S.bytes, path, out: out.bytes, notes: outputNotes(out), at: Date.now() };
  return shareCache;
}

/** Page numbers (1-based) for "Salin sebagai gambar": this page, the sidebar selection, all. */
function copyImageChoices() {
  const cur = Math.max(1, S.pages.findIndex((p) => p.id === S.currentPage) + 1);
  const sel = S.pages.map((p, i) => (S.selPages.has(p.id) ? i + 1 : 0)).filter(Boolean);
  return { cur, sel, all: S.pages.map((_, i) => i + 1) };
}

function renderShareMenu(state, info = null, view = "main") {
  const item = (act, icon, title, hint, cls = "") => `
    <button data-share="${act}" class="${cls}" ${state === "ready" ? "" : "disabled"}><i class="ico">${ICONS[icon]}</i><div><b>${title}</b>${hint ? `<span>${hint}</span>` : ""}</div></button>`;
  if (view === "image") {
    const { cur, sel, all } = copyImageChoices();
    const files = (n) => tr("{n} file gambar", { n });
    $("#share-menu").innerHTML = `
      <button data-share="back" class="share-back"><i class="ico">${ICONS.chevron}</i><b>${tr("Salin sebagai gambar")}</b></button>
      ${item("img-cur", "image", tr("Halaman ini ({n})", { n: cur }), tr("1 gambar, siap ditempel"))}
      ${sel.length > 1 ? item("img-sel", "image", tr("Halaman terpilih ({n})", { n: sel.length }), files(sel.length)) : ""}
      ${all.length > 1 ? item("img-all", "image", tr("Semua halaman ({n})", { n: all.length }), files(all.length)) : ""}`;
    return;
  }
  const items = [
    shareCaps.native && item("native", "share", tr("Bagikan ke aplikasi…"),
      IS_MAC ? tr("AirDrop, Mail, Pesan, WhatsApp, dll.") : tr("WhatsApp, Mail, Nearby Share, dll.")),
    item("copy", "copy", tr("Salin file PDF"), ""),
    item("image", "image", tr("Salin sebagai gambar"), tr("Halaman ini, terpilih, atau semua")),
    item("drag", "dragout", tr("Seret ke aplikasi lain"), tr("Tahan & seret"), "drag-item"),
    shareCaps.email && item("email", "mail", tr("Kirim lewat email"), tr("Buka aplikasi email, PDF sudah terlampir")),
  ].filter(Boolean).join("");
  const warn = state === "ready" && info?.notes?.length
    ? `<div class="share-warn"><b>${tr("Perhatian:")}</b> ${info.notes.join("; ")}.</div>` : "";
  const foot = {
    busy: `<div class="share-foot"><span class="mini-spin"></span>${tr("Menyiapkan PDF…")}</div>`,
    ready: "",
    error: `<div class="share-foot error">${tr("Gagal menyiapkan PDF: {e}", { e: tErr(info).replace(/[<>&]/g, "") })}</div>`,
  }[state];
  $("#share-menu").innerHTML = warn + items + foot;
}

/**
 * "Salin sebagai gambar". One page goes on the clipboard as image data (pastes anywhere);
 * several pages as picture files (the clipboard holds only one image), which chat and email
 * apps take as several pictures. Drawn from the shared output, so edits look as saved.
 */
async function copyAsImages(nums, out = shareCache?.out, indices = nums.map((n) => n - 1)) {
  // nums: page numbers (for names and messages); indices: those pages inside `out`
  if (!out) return;
  try {
    if (nums.length === 1) {
      toast(tr("Menyalin gambar…"), false, 20000);
      await renderPageImages(out, indices, { format: "png", dpi: 150 }, (_, png) => invoke("copy_image", png));
      return toast(tr("Halaman {n} disalin sebagai gambar", { n: nums[0] }), false, 3000);
    }
    const paths = [];
    await renderPageImages(out, indices, { format: "jpg", dpi: 150 }, async (i, jpg) => {
      toast(tr("Menyiapkan gambar… {i} / {n}", { i: i + 1, n: nums.length }), false, 60000);
      const headers = { "x-name": encodeURIComponent(`${baseName()}-hal-${nums[i]}`) };
      if (paths.length) headers["x-dir"] = encodeURIComponent(dirname(paths[0]));
      paths.push(await invoke("share_prepare_image", jpg, { headers }));
    });
    await invoke("share_copy_files", { paths });
    toast(tp(paths.length, "{n} gambar disalin"), false, 3000);
  } catch (e) {
    console.error(e);
    toast(tr("Tidak bisa menyalin gambar."), true, 5000);
  }
}

/**
 * Share button of the sidebar selection bar: copy only the selected pages, as one PDF or as
 * pictures, without opening the big Bagikan menu.
 */
function renderSelShareMenu() {
  const n = selectedPageIds().length;
  $("#sel-share-menu").innerHTML = `
    <button data-selshare="pdf"><i class="ico">${ICONS.copy}</i><div><b>${tr("Salin sebagai PDF")}</b><span>${tp(n, "{n} halaman jadi satu file PDF")}</span></div></button>
    <button data-selshare="image"><i class="ico">${ICONS.image}</i><div><b>${tr("Salin sebagai gambar")}</b><span>${n > 1 ? tr("{n} file gambar", { n }) : tr("1 gambar, siap ditempel")}</span></div></button>`;
}

async function shareSelected(kind, ids = selectedPageIds()) {
  $("#sel-share-menu").classList.add("hidden");
  if (!ids.length) return;
  commitEditing();
  await removalQueue;
  const nums = S.pages.map((p, i) => (ids.includes(p.id) ? i + 1 : 0)).filter(Boolean);
  let out;
  try {
    toast(tr("Menyiapkan…"), false, 20000);
    out = await buildOutput(ids);
  } catch (e) {
    console.error(e);
    return toast(saveErrorText(e), true, 6000);
  }
  const notes = outputNotes(out);
  if (kind === "image") await copyAsImages(nums, out.bytes, nums.map((_, i) => i));
  else {
    try {
      const name = `${baseName()}-${tr("halaman")}-${compactRanges(nums)}.pdf`;
      const path = await invoke("share_prepare", out.bytes, { headers: { "x-name": encodeURIComponent(name) } });
      await invoke("share_copy", { path });
      toast(tr("{name} disalin", { name }), false, 3000);
    } catch (e) {
      console.error(e);
      return toast(tr("Tidak bisa menyalin file."), true, 5000);
    }
  }
  if (notes.length) setTimeout(() => toast(tr("Perhatian: {notes}.", { notes: notes.join("; ") }), true, 7000), 3000);
}

async function openShareMenu() {
  const menu = $("#share-menu");
  if (!menu.classList.contains("hidden")) return menu.classList.add("hidden");
  if (!S.pdf) return;
  $("#tools-menu").classList.add("hidden");
  shareCaps ??= await invoke("share_caps").catch(() => ({ native: false, email: false }));
  const run = ++shareRun;
  renderShareMenu("busy");
  menu.classList.remove("hidden");
  try {
    const ready = await prepareShare();
    if (run === shareRun) renderShareMenu("ready", ready);
  } catch (e) {
    console.error(e);
    if (run === shareRun) renderShareMenu("error", /encrypt/i.test(String(e)) ? tr("PDF ini terenkripsi") : e);
  }
}

const closeShareMenu = () => { shareRun++; $("#share-menu").classList.add("hidden"); };

async function shareAction(act) {
  const path = shareCache?.path;
  if (!path) return;
  const name = path.split(/[\\/]/).pop();
  if (act === "native") {
    closeShareMenu();
    const r = $("#btn-share").getBoundingClientRect();
    // macOS draws the picker in the (flipped) web view: "top" there means just below this point.
    invoke("plugin:sharekit|share_file", {
      url: path, mimeType: "application/pdf", title: name,
      position: { x: r.left + r.width / 2, y: r.bottom, preferredEdge: "top" },
    }).catch((e) => {
      if (!/cancel/i.test(String(e))) toast(tr("Jendela Bagikan tidak bisa dibuka. Coba “Salin file PDF”."), true, 5000);
    });
  } else if (act === "copy") {
    closeShareMenu();
    try {
      await invoke("share_copy", { path });
      toast(tr("{name} disalin", { name }), false, 3000);
    } catch (e) {
      console.error(e);
      toast(tr("Tidak bisa menyalin file. Coba “Seret ke aplikasi lain”."), true, 5000);
    }
  } else if (act === "email") {
    closeShareMenu();
    try {
      await invoke("share_email", { path });
      toast(tr("Membuka aplikasi email…"), false, 3000);
    } catch (e) {
      console.error(e);
      toast(tr("Aplikasi email tidak bisa dibuka. Coba “Salin file PDF”."), true, 5000);
    }
  } else if (act === "drag") {
    toast(tr("Tahan item ini, lalu tarik ke jendela aplikasi tujuan."), false, 4000);
  } else if (act === "image" || act === "back") {
    renderShareMenu("ready", shareCache, act === "image" ? "image" : "main");
  } else if (act.startsWith("img-")) {
    const c = copyImageChoices();
    closeShareMenu();
    copyAsImages({ "img-cur": [c.cur], "img-sel": c.sel, "img-all": c.all }[act]);
  }
}

$("#btn-share").addEventListener("click", (e) => { e.stopPropagation(); openShareMenu(); });
$("#share-menu").addEventListener("click", (e) => {
  const b = e.target.closest("[data-share]");
  // switching between the main list and "Salin sebagai gambar" redraws the menu, which would
  // detach the clicked button and make the outside-click handler close the menu
  if (b && (b.dataset.share === "image" || b.dataset.share === "back")) e.stopPropagation();
  if (b && !b.disabled && !dragOut.started) shareAction(b.dataset.share);
});
// Drag out: start the system drag once the pointer moves with the button held down
// (a plain click shows a hint instead).
const dragOut = { x: 0, y: 0, armed: false, started: false };
$("#share-menu").addEventListener("pointerdown", (e) => {
  const b = e.target.closest('[data-share="drag"]');
  Object.assign(dragOut, { x: e.clientX, y: e.clientY, armed: !!b && !b.disabled && e.button === 0, started: false });
});
$("#share-menu").addEventListener("pointermove", (e) => {
  if (!dragOut.armed || !(e.buttons & 1) || Math.hypot(e.clientX - dragOut.x, e.clientY - dragOut.y) < 5) return;
  dragOut.armed = false;
  dragOut.started = true;
  invoke("share_drag", { path: shareCache.path })
    .then(() => setTimeout(closeShareMenu, 300))
    .catch((err) => {
      console.error(err);
      toast(tr("Tidak bisa menyeret file. Coba “Salin file PDF”."), true, 5000);
    });
});
document.addEventListener("pointerup", () => {
  dragOut.armed = false;
  setTimeout(() => (dragOut.started = false), 0);
});

// ---------------------------------------------------------------------------
// Compress (Kompres PDF): offline, see src-tauri/src/compress.rs
// ---------------------------------------------------------------------------
const LEVELS = [
  { id: 0, name: "Ringan", hint: "Kualitas hampir tidak berubah" },
  { id: 1, name: "Sedang", hint: "Disarankan · tajam di layar & cetak biasa", rec: true },
  { id: 2, name: "Kuat", hint: "Ukuran terkecil · untuk kirim lewat chat/email" },
];

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0).replace(".", ",")} MB`;
}

async function compressBytes(bytes, level) {
  const res = new Uint8Array(await invoke("compress_pdf", bytes, { headers: { "x-level": String(level) } }));
  const len = new DataView(res.buffer, res.byteOffset).getUint32(0, true);
  return {
    report: JSON.parse(new TextDecoder().decode(res.subarray(4, 4 + len))),
    bytes: res.slice(4 + len),
  };
}

async function openCompress() {
  if (!S.pdf) return;
  commitEditing();
  await removalQueue;
  const dlg = $("#compress-dialog");
  const list = $("#cmp-levels");
  const before = S.bytes.length;
  let chosen = 1;
  let built = null;
  const results = new Map(); // level → {bytes, report} | Error
  let closed = false;
  $("#cmp-before").textContent = fmtSize(before);
  $("#cmp-save").disabled = true;

  const paint = () => {
    list.innerHTML = LEVELS.map((l) => {
      const r = results.get(l.id);
      let res = `<span class="cmp-res wait"><i class="spin"></i>${tr("menghitung…")}</span>`;
      if (r instanceof Error) res = `<span class="cmp-res err">${tr("gagal")}</span>`;
      else if (r) {
        const pct = Math.round((1 - r.bytes.length / before) * 100);
        res = pct >= 3
          ? `<span class="cmp-res"><b>${fmtSize(r.bytes.length)}</b><em>−${pct}%</em></span>`
          : `<span class="cmp-res same"><b>${fmtSize(r.bytes.length)}</b><em>${tr("sudah optimal")}</em></span>`;
      }
      return `<label class="cmp-opt${chosen === l.id ? " on" : ""}">
        <input type="radio" name="cmp-level" value="${l.id}" ${chosen === l.id ? "checked" : ""}/>
        <span class="cmp-dot"></span>
        <span class="cmp-txt"><b>${tr(l.name)}${l.rec ? ` <small>${tr("Disarankan")}</small>` : ""}</b><span>${tr(l.hint).replace(/^(Disarankan|Recommended) · /, "")}</span></span>
        ${res}
      </label>`;
    }).join("");
    $("#cmp-save").disabled = !(results.get(chosen) && !(results.get(chosen) instanceof Error));
  };
  list.onchange = (e) => { chosen = +e.target.value; paint(); };
  paint();
  dlg.showModal();

  const done = new Promise((resolve) => {
    $("#cmp-cancel").onclick = () => dlg.close();
    $("#cmp-save").onclick = () => resolve(chosen);
    dlg.addEventListener("close", () => { closed = true; resolve(null); }, { once: true });
  });

  // Build the edited document once, then try the levels (recommended one first).
  (async () => {
    try {
      built = await buildOutput();
      const queue = [1, 0, 2];
      while (queue.length) {
        if (closed) return;
        // whatever the user picked goes next, so "Simpan" is ready as soon as possible
        const level = queue.includes(chosen) ? chosen : queue[0];
        queue.splice(queue.indexOf(level), 1);
        try {
          results.set(level, await compressBytes(built.bytes, level));
        } catch (e) {
          console.error(e);
          results.set(level, e instanceof Error ? e : new Error(String(e)));
        }
        if (!closed) paint();
      }
    } catch (e) {
      console.error(e);
      for (const l of LEVELS) results.set(l.id, new Error(String(e)));
      if (!closed) { paint(); toast(saveErrorText(e), true, 6000); }
    }
  })();

  const level = await done;
  if (level == null) return;
  const r = results.get(level);
  const base = S.path ? S.path.replace(/\.pdf$/i, "") : tr("dokumen");
  dlg.close();
  const path = await pickSavePath(`${base}-kecil.pdf`);
  if (!path) return;
  try {
    await invoke("write_file", r.bytes, { headers: { "x-path": encodeURIComponent(path), "x-packed": "1" } });
    const pct = Math.round((1 - r.bytes.length / before) * 100);
    await reportSaved(path, built, pct >= 3 ? ` · ${fmtSize(before)} → ${fmtSize(r.bytes.length)} (−${pct}%)` : "");
  } catch (e) {
    console.error(e);
    toast(saveErrorText(e), true, 6000);
  }
}

// ---------------------------------------------------------------------------
// Watermark & page numbers on screen (same layout as the saved PDF, see decor.js)
// ---------------------------------------------------------------------------
const decorKeys = new Map(); // page id → what is currently drawn, to skip needless redraws

function renderDecor(pageId, force = false) {
  const div = pageEl(pageId);
  const entry = entryOf(pageId);
  if (!div || !entry) return;
  const overlay = div.querySelector(".overlay");
  let layer = overlay.querySelector(".decor-layer");
  const cfg = { watermark: S.watermark, pageNumbers: S.pageNumbers };
  const vp = viewportOf(entry);
  const index = S.pages.indexOf(entry);
  const key = JSON.stringify([cfg, index, S.pages.length, vp.width, vp.height, S.zoom]);
  if (!force && layer && decorKeys.get(pageId) === key) return;
  decorKeys.set(pageId, key);
  if (!cfg.watermark && !cfg.pageNumbers) return layer?.remove();
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "decor-layer";
  }
  overlay.prepend(layer); // under signatures, stamps and cover boxes, like in the PDF
  layer.innerHTML = "";
  const css = FONTS.Helvetica.css, z = S.zoom;
  const items = decorItems(cfg, { W: vp.width, H: vp.height, index, total: S.pages.length }, (str, size, b) => measureCss(str, size, b, css));
  for (const it of items) {
    const el = document.createElement(it.type === "image" ? "img" : "div");
    Object.assign(el.style, {
      left: `${it.x * z}px`, top: `${it.y * z}px`, width: `${it.w * z}px`, height: `${it.h * z}px`,
      opacity: it.opacity, transform: it.angle ? `rotate(${it.angle}deg)` : "",
    });
    if (it.type === "image") el.src = S.images[it.img];
    else {
      el.textContent = it.str;
      Object.assign(el.style, { color: it.color, font: `${it.bold ? "bold " : ""}${it.size * z}px/${LINE_HEIGHT} ${css}` });
    }
    layer.appendChild(el);
  }
}
const renderAllDecor = () => S.pages.forEach((p) => renderDecor(p.id));

async function editWatermark() {
  if (!S.pdf) return;
  commitEditing();
  const res = await watermarkDialog(S.watermark, { images: S.images, pickImage: pickWatermarkImage });
  if (res == null) return;
  pushUndo();
  S.watermark = res === "remove" ? null : res;
  renderAllDecor();
  toast(res === "remove" ? tr("Watermark dihapus.") : tr("Watermark diterapkan ke semua halaman."));
}

async function editPageNumbers() {
  if (!S.pdf) return;
  commitEditing();
  const res = await pageNumberDialog(S.pageNumbers, S.pages.length);
  if (res == null) return;
  pushUndo();
  S.pageNumbers = res === "remove" ? null : res;
  renderAllDecor();
  toast(res === "remove" ? tr("Nomor halaman dihapus.") : tr("Nomor halaman ditambahkan. Ikut menyesuaikan saat halaman diurutkan atau dihapus."), false, 4000);
}

/** A logo for the watermark: decoded by the webview (so phone photos are upright), kept as PNG. */
async function pickWatermarkImage() {
  const path = await openDialog({ filters: [{ name: tr("Gambar"), extensions: ["png", "jpg", "jpeg", "PNG", "JPG", "JPEG"] }] });
  if (!path) return null;
  try {
    const bytes = new Uint8Array(await invoke("read_image", { path }));
    const url = URL.createObjectURL(new Blob([bytes]));
    const img = new Image();
    img.src = url;
    await img.decode();
    URL.revokeObjectURL(url);
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const id = newId("img");
    S.images[id] = c.toDataURL("image/png");
    return { id, ratio: c.height / c.width };
  } catch (e) {
    toast(tr("Gambar tidak bisa dibuka: {e}", { e: tErr(e) }), true, 5000);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Split, password, images to PDF
// ---------------------------------------------------------------------------
const baseName = () => (S.name || tr("dokumen")).replace(/\.pdf$/i, "");

async function splitPdf() {
  if (!S.pdf) return;
  commitEditing();
  await removalQueue;
  const ranges = await splitDialog(S.pages.length);
  if (!ranges) return;
  const dir = await openDialog({ directory: true, title: tr("Pilih folder untuk menyimpan hasil pisah"), defaultPath: (await saveDir()) ?? (S.path ? dirname(S.path) : undefined) });
  if (!dir || Array.isArray(dir)) return;
  const files = ranges.map(([a, b]) => ({ a, b, path: joinPath(dir, `${baseName()}-hal-${a === b ? a : `${a}-${b}`}.pdf`) }));
  const exist = await invoke("existing_paths", { paths: files.map((f) => f.path) });
  if (exist.length && !(await ask(tr("{n} file dengan nama yang sama sudah ada di folder itu dan akan ditimpa. Lanjutkan?", { n: exist.length }), { title: "PDFee", kind: "warning" }))) return;
  const cache = {};
  let out = null;
  try {
    for (let i = 0; i < files.length; i++) {
      toast(tr("Memisah… {i} / {n}", { i: i + 1, n: files.length }), false, 60000);
      const ids = S.pages.slice(files[i].a - 1, files[i].b).map((p) => p.id);
      out = await buildOutput(ids, cache);
      await invoke("write_file", out.bytes, { headers: { "x-path": encodeURIComponent(files[i].path) } });
    }
  } catch (e) {
    console.error(e);
    return toast(saveErrorText(e), true, 6000);
  }
  await reportSaved(dir, out, " · " + tr("{n} file PDF", { n: files.length }));
}

/**
 * "Simpan sebagai gambar": one JPG/PNG per page. The pictures are drawn from the finished
 * output (buildOutput), so signatures, stamps, watermark and redactions look exactly as in
 * the saved PDF and nothing under a "Tutup Area" box ends up in the image.
 */
async function saveAsImages() {
  if (!S.pdf) return;
  commitEditing();
  await removalQueue;
  const current = Math.max(1, S.pages.findIndex((p) => p.id === S.currentPage) + 1);
  const opt = await exportImagesDialog(S.pages.length, current);
  if (!opt) return;
  const ext = opt.format;
  let files, where;
  if (opt.pages.length === 1) {
    const n = opt.pages[0];
    const name = `${baseName()}-hal-${n}.${ext}`;
    const dir = await saveDir();
    const target = await saveDialog({
      defaultPath: dir ? joinPath(dir, name) : name,
      filters: [{ name: ext.toUpperCase(), extensions: ext === "jpg" ? ["jpg", "jpeg"] : ["png"] }],
    });
    if (!target) return;
    const path = new RegExp(ext === "jpg" ? "\\.jpe?g$" : "\\.png$", "i").test(target) ? target : `${target}.${ext}`;
    files = [{ n, path }];
    where = path;
  } else {
    // Several pages: a new folder named after the document in the save folder, holding
    // 1.jpg, 2.jpg… (original page numbers). Made only once the output is ready, see below.
    files = opt.pages.map((n) => ({ n, path: null }));
  }
  try {
    toast(tr("Menyiapkan…"), false, 60000);
    const out = await buildOutput(files.map((f) => S.pages[f.n - 1].id));
    if (!where) {
      where = await invoke("new_save_folder", { name: baseName() });
      for (const f of files) f.path = joinPath(where, `${f.n}.${ext}`);
    }
    await renderPageImages(out.bytes, files.map((_, i) => i), opt, async (i, bytes) => {
      toast(tr("Menyimpan gambar… {i} / {n}", { i: i + 1, n: files.length }), false, 60000);
      await invoke("write_image", bytes, { headers: { "x-path": encodeURIComponent(files[i].path) } });
    });
    await reportSaved(where, out, files.length > 1 ? " · " + tr("{n} gambar {ext} di {dir}", { n: files.length, ext: ext.toUpperCase(), dir: dirname(where).split(/[\\/]/).slice(-2).join("/") }) : "");
  } catch (e) {
    console.error(e);
    toast(saveErrorText(e), true, 6000);
  }
}

/**
 * Draw pages of an output PDF (`bytes`, kept intact) as pictures, one after another.
 * `indices`: 0-based pages of that PDF. `each(i, bytes)` gets the i-th picture's file bytes.
 */
async function renderPageImages(bytes, indices, { format, dpi }, each) {
  const doc = await pdfjsLib.getDocument({ ...PDFJS_OPTS, data: bytes.slice() }).promise;
  const canvas = document.createElement("canvas");
  try {
    for (let i = 0; i < indices.length; i++) {
      const page = await doc.getPage(indices[i] + 1);
      const base = page.getViewport({ scale: 1 });
      // stay inside what a canvas can hold, also for posters and very long pages
      const scale = Math.min(dpi / 72, 12000 / Math.max(base.width, base.height), Math.sqrt(60e6 / (base.width * base.height)));
      const vp = page.getViewport({ scale });
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff"; // JPG has no transparency; PNG gets a white page too, like paper
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      // ENABLE: form fields and other annotations are painted into the picture
      await page.render({ canvasContext: ctx, viewport: vp, annotationMode: pdfjsLib.AnnotationMode.ENABLE }).promise;
      page.cleanup();
      const blob = await new Promise((res) => canvas.toBlob(res, format === "jpg" ? "image/jpeg" : "image/png", 0.92));
      if (!blob) throw new Error(tr("gambar terlalu besar"));
      await each(i, new Uint8Array(await blob.arrayBuffer()));
    }
  } finally {
    canvas.width = canvas.height = 0;
    doc.destroy();
  }
}

async function protectPdf() {
  if (!S.pdf) return;
  commitEditing();
  await removalQueue;
  const opt = await protectDialog();
  if (!opt) return;
  const path = await pickSavePath(`${baseName()}-terkunci.pdf`);
  if (!path) return;
  try {
    toast(tr("Mengunci & menyimpan…"), false, 20000);
    const out = await buildOutput();
    const locked = new Uint8Array(await invoke("protect_pdf", out.bytes, {
      headers: {
        "x-password": encodeURIComponent(opt.password),
        "x-perms": [opt.print && "print", opt.copy && "copy"].filter(Boolean).join(","),
      },
    }));
    await invoke("write_file", locked, { headers: { "x-path": encodeURIComponent(path), "x-packed": "1" } });
    await reportSaved(path, out, " · " + tr("dikunci password"));
  } catch (e) {
    console.error(e);
    toast(saveErrorText(e), true, 6000);
  }
}

// ---------------------------------------------------------------------------
// Buat pas foto (pasfoto.js): selfie -> tidy ID photo, offline
// ---------------------------------------------------------------------------
/** A page of the open PDF as a picture (longest side ~2200 px) for "Buat pas foto". */
async function pageCanvas(n) {
  const entry = S.pages[n - 1];
  const base = viewportOf(entry);
  const vp = viewportOf(entry, 2200 / Math.max(base.width, base.height));
  const c = document.createElement("canvas");
  c.width = Math.floor(vp.width);
  c.height = Math.floor(vp.height);
  const g = c.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  await S.pdfPages[entry.src].render({ canvasContext: g, viewport: vp }).promise;
  return c;
}

/** Pick a JPG/PNG and return it as a canvas (longest side at most 3000 px). */
async function photoCanvas(path = null) {
  path ??= await openDialog({ filters: [{ name: tr("Foto"), extensions: ["jpg", "jpeg", "png", "JPG", "JPEG", "PNG"] }] });
  if (!path || Array.isArray(path)) return null;
  const bytes = new Uint8Array(await invoke("read_image", { path }));
  const url = URL.createObjectURL(new Blob([bytes]));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, 3000 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    c.fileName = path.split(/[\\/]/).pop();
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Page `n` as the sidebar shows it (PDF + edits), for the page cards of "Buat pas foto". */
function pageThumb(n) {
  const frame = document.querySelectorAll("#thumbs .thumb")[n - 1]?.querySelector(".frame");
  const wrap = document.createElement("div");
  wrap.className = "pf-thumb";
  const src = frame?.querySelector("canvas");
  const c = document.createElement("canvas");
  c.width = src?.width || 300;
  c.height = src?.height || 424;
  if (src) c.getContext("2d").drawImage(src, 0, 0);
  wrap.append(c);
  const ov = frame?.querySelector(".thumb-ov");
  if (ov) {
    const copy = ov.cloneNode(true);
    Object.assign(copy.style, { left: "0px", top: "0px" });
    wrap.append(copy);
  }
  return wrap;
}

const canvasBytes = async (c, type, q) => new Uint8Array(await (await new Promise((res) => c.toBlob(res, type, q))).arrayBuffer());

async function openPasFoto() {
  commitEditing();
  let initial = null;
  if (!S.pdf) {
    try {
      initial = await photoCanvas();
    } catch (e) {
      return toast(tr("Foto tidak bisa dibuka: {e}", { e: tErr(e) }), true, 5000);
    }
    if (!initial) return;
  }
  const current = Math.max(1, S.pages.findIndex((p) => p.id === S.currentPage) + 1);
  const res = await pasFotoDialog({ pages: S.pdf ? S.pages.length : 0, current, pageThumb, renderPage: pageCanvas, pickFile: photoCanvas }, initial);
  if (!res) return;
  const label = res.label;
  try {
    if (res.action === "save") {
      const png = res.transparent; // JPG has no transparency
      const name = `${S.pdf ? baseName() : tr("foto")}-${tr("pas-foto")}-${res.cm.join("x")}.${png ? "png" : "jpg"}`;
      const dir = await saveDir();
      const filters = [png ? { name: "PNG", extensions: ["png"] } : { name: "JPG", extensions: ["jpg", "jpeg"] }];
      const target = await saveDialog({ defaultPath: dir ? joinPath(dir, name) : name, filters });
      if (!target) return;
      const path = (png ? /\.png$/i : /\.jpe?g$/i).test(target) ? target : `${target}.${png ? "png" : "jpg"}`;
      const bytes = png ? await canvasBytes(res.canvas, "image/png") : await canvasBytes(res.canvas, "image/jpeg", 0.95);
      await invoke("write_image", bytes, { headers: { "x-path": encodeURIComponent(path) } });
      toast(tr("Tersimpan: {name}", { name: path.split(/[\\/]/).pop() }), false, 4000);
    } else if (res.action === "copy") {
      await invoke("copy_image", await canvasBytes(res.canvas, "image/png"));
      toast(tr("Pas foto {size} disalin", { size: label }), false, 3000);
    } else if (res.action === "insert") {
      // real size on the page: cm -> PDF points
      const width = (res.cm[0] / 2.54) * 72;
      // keep the original photo and the framing, to make the pas foto again later without losing anything
      const src = res.source || initial;
      const photo = newId("img");
      S.images[photo] = src.toDataURL("image/jpeg", 0.9);
      startPlacement(res.canvas.toDataURL(res.transparent ? "image/png" : "image/jpeg", 0.95), res.canvas.width, res.canvas.height, { width, label: tr("pas foto {size}", { size: label }), photo: true, pasfoto: { photo, look: res.look } });
      toast(tr("Klik di halaman untuk menempatkan pas foto {size}.", { size: label }), false, 4000);
    }
  } catch (e) {
    console.error(e);
    toast(res.action === "copy" ? tr("Tidak bisa menyalin gambar.") : tr("Gagal menyimpan: {e}", { e: tErr(e) }), true, 5000);
  }
}

// ---------------------------------------------------------------------------
// Scan dokumen (scanner.js, scan.js): phone photos of papers → straight, clean scans on A4 pages
// ---------------------------------------------------------------------------
const A4 = [595.28, 841.89];

/** Photos picked by the user, as canvases (longest side at most 3000 px). */
async function pickScanPhotos(paths = null) {
  if (!paths) {
    const picked = await openDialog({ multiple: true, filters: [{ name: tr("Foto"), extensions: ["jpg", "jpeg", "png", "JPG", "JPEG", "PNG"] }] });
    paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
  }
  const out = [];
  for (const path of paths) {
    try {
      const c = await photoCanvas(path);
      if (c) out.push({ canvas: c, name: c.fileName, path });
    } catch {
      toast(tr("Foto tidak bisa dibuka: {e}", { e: path.split(/[\\/]/).pop() }), true, 4000);
    }
  }
  return out;
}

/**
 * Where scans go on A4 pages (points). "page": one per page, landscape pages for landscape scans;
 * a scan with the paper's own A4 shape fills its page, others get a margin.
 * "merge": up to 8 per portrait page, in the grid that shows them biggest.
 */
function layoutScans(sizes, layout) {
  const pages = [];
  if (layout === "page") {
    for (const [w, h] of sizes) {
      const [pw, ph] = w > h ? [A4[1], A4[0]] : A4;
      const a4ish = Math.abs((Math.max(w, h) / Math.min(w, h)) / (A4[1] / A4[0]) - 1) < 0.04;
      const m = a4ish ? 0 : 24;
      const k = Math.min((pw - 2 * m) / w, (ph - 2 * m) / h);
      pages.push({ size: [pw, ph], boxes: [{ x: (pw - w * k) / 2, y: (ph - h * k) / 2, w: w * k, h: h * k }] });
    }
    return pages;
  }
  const per = Math.ceil(sizes.length / Math.ceil(sizes.length / 8)); // spread evenly over pages
  const [pw, ph] = A4, m = 28, gap = 14;
  for (let start = 0; start < sizes.length; start += per) {
    const group = sizes.slice(start, start + per);
    let best = null;
    for (let cols = 1; cols <= group.length; cols++) {
      const rows = Math.ceil(group.length / cols);
      const cw = (pw - 2 * m - (cols - 1) * gap) / cols, ch = (ph - 2 * m - (rows - 1) * gap) / rows;
      const area = group.reduce((s, [w, h]) => s + w * h * Math.min(cw / w, ch / h) ** 2, 0);
      if (!best || area > best.area) best = { cols, rows, cw, ch, area };
    }
    const { cols, rows, cw, ch } = best;
    // the grid as a whole is centred on the page
    const gx = (pw - (cols * cw + (cols - 1) * gap)) / 2, gy = (ph - (rows * ch + (rows - 1) * gap)) / 2;
    pages.push({
      size: [pw, ph],
      boxes: group.map(([w, h], i) => {
        const k = Math.min(cw / w, ch / h), c = i % cols, r = Math.floor(i / cols);
        return { x: gx + c * (cw + gap) + (cw - w * k) / 2, y: gy + r * (ch + gap) + (ch - h * k) / 2, w: w * k, h: h * k };
      }),
    });
  }
  return pages;
}

/**
 * "Salin" / "Simpan" in the scanner: the scans as a PDF or as pictures, without opening them in
 * the editor (action: copy-pdf, copy-image, save-pdf, save-image). Pictures follow the layout:
 * one per photo, or the merged pages as pictures.
 */
async function exportScans(action, res) {
  const [how, kind] = action.split("-");
  toast(tr("Membuat hasil scan…"), false, 60000);
  await new Promise((r) => setTimeout(r, 30));
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const bw = res.mode === "bw";
  const base = tr("scan");
  try {
    const scans = [];
    for (const it of res.items) {
      scans.push(renderScan(it.canvas, { corners: it.corners, rot: it.rot, mode: res.mode }));
      await tick();
    }
    const pages = layoutScans(scans.map((c) => [c.width, c.height]), res.layout);
    if (kind === "pdf") {
      const { PDFDocument } = await import("pdf-lib");
      const doc = await PDFDocument.create();
      doc.setProducer("PDFee");
      let n = 0;
      for (const p of pages) {
        const page = doc.addPage(p.size);
        for (const b of p.boxes) {
          const c = scans[n++];
          const img = bw ? await doc.embedPng(await canvasBytes(c, "image/png")) : await doc.embedJpg(await canvasBytes(c, "image/jpeg", 0.85));
          page.drawImage(img, { x: b.x, y: p.size[1] - b.y - b.h, width: b.w, height: b.h });
        }
      }
      const bytes = await doc.save();
      const name = `${base}.pdf`;
      if (how === "copy") {
        const path = await invoke("share_prepare", bytes, { headers: { "x-name": encodeURIComponent(name) } });
        await invoke("share_copy", { path });
        return toast(tr("{name} disalin", { name }), false, 3000);
      }
      const dir = await saveDir();
      const target = await saveDialog({ defaultPath: dir ? joinPath(dir, name) : name, filters: [{ name: "PDF", extensions: ["pdf"] }] });
      if (!target) return toast("", false, 1);
      const path = /\.pdf$/i.test(target) ? target : `${target}.pdf`;
      await invoke("write_file", bytes, { headers: { "x-path": encodeURIComponent(path) } });
      return toast(tr("Tersimpan: {name}", { name: path.split(/[\\/]/).pop() }), false, 4000);
    }
    // pictures: each scan, or each merged page drawn at 200 dpi
    let pics = scans;
    if (res.layout !== "page") {
      const k = 200 / 72;
      let n = 0;
      pics = pages.map((p) => {
        const c = document.createElement("canvas");
        c.width = Math.round(p.size[0] * k);
        c.height = Math.round(p.size[1] * k);
        const g = c.getContext("2d");
        g.fillStyle = "#fff";
        g.fillRect(0, 0, c.width, c.height);
        g.imageSmoothingQuality = "high";
        for (const b of p.boxes) g.drawImage(scans[n++], b.x * k, b.y * k, b.w * k, b.h * k);
        return c;
      });
    }
    const ext = bw ? "png" : "jpg";
    const fileBytes = (c) => (bw ? canvasBytes(c, "image/png") : canvasBytes(c, "image/jpeg", 0.9));
    if (how === "copy") {
      if (pics.length === 1) {
        await invoke("copy_image", await canvasBytes(pics[0], "image/png"));
        return toast(tr("Gambar disalin, siap ditempel"), false, 3000);
      }
      const paths = [];
      for (let i = 0; i < pics.length; i++) {
        const headers = { "x-name": encodeURIComponent(`${base}-${i + 1}`) };
        if (paths.length) headers["x-dir"] = encodeURIComponent(dirname(paths[0]));
        paths.push(await invoke("share_prepare_image", await fileBytes(pics[i]), { headers }));
      }
      await invoke("share_copy_files", { paths });
      return toast(tp(paths.length, "{n} gambar disalin"), false, 3000);
    }
    if (pics.length === 1) {
      const name = `${base}.${ext}`;
      const dir = await saveDir();
      const target = await saveDialog({
        defaultPath: dir ? joinPath(dir, name) : name,
        filters: [{ name: ext.toUpperCase(), extensions: ext === "jpg" ? ["jpg", "jpeg"] : ["png"] }],
      });
      if (!target) return toast("", false, 1);
      const path = new RegExp(ext === "jpg" ? "\\.jpe?g$" : "\\.png$", "i").test(target) ? target : `${target}.${ext}`;
      await invoke("write_image", await fileBytes(pics[0]), { headers: { "x-path": encodeURIComponent(path) } });
      return toast(tr("Tersimpan: {name}", { name: path.split(/[\\/]/).pop() }), false, 4000);
    }
    // several: a new folder in the save folder holding 1.jpg, 2.jpg…
    const where = await invoke("new_save_folder", { name: base });
    for (let i = 0; i < pics.length; i++) {
      await invoke("write_image", await fileBytes(pics[i]), { headers: { "x-path": encodeURIComponent(joinPath(where, `${i + 1}.${ext}`)) } });
    }
    toast(tr("{n} gambar {ext} di {dir}", { n: pics.length, ext: ext.toUpperCase(), dir: where.split(/[\\/]/).slice(-2).join("/") }), false, 5000);
  } catch (e) {
    console.error(e);
    toast(how === "copy" ? tr("Tidak bisa menyalin file.") : saveErrorText(e), true, 6000);
  }
}

async function openScanner(paths = null, { at = null } = {}) {
  commitEditing();
  const photos = await pickScanPhotos(paths);
  if (!photos.length) return;
  toast(tr("Mendeteksi kertas…"), false, 2000);
  await new Promise((r) => setTimeout(r, 30)); // let the toast show before the work
  const items = photos.map((p) => newScanItem(p.canvas, p.name));
  const insert = at != null && !!S.pdf;
  const res = await scannerDialog({ hasDoc: !!S.pdf, insert, pickPhotos: () => pickScanPhotos(), exportScans }, items);
  $("#toast").parentElement !== document.body && document.body.append($("#toast"));
  if (!res) return;
  const toNew = !insert && (res.target === "new" || !S.pdf);
  if (toNew && S.pdf && !(await confirmDiscard())) return;
  toast(tr("Membuat hasil scan…"), false, 60000);
  await new Promise((r) => setTimeout(r, 30));
  try {
    // the finished scans: JPEG (B/W as PNG, which keeps it sharp and small)
    const scans = [];
    for (const it of res.items) {
      const c = renderScan(it.canvas, { corners: it.corners, rot: it.rot, mode: res.mode });
      scans.push({
        url: res.mode === "bw" ? c.toDataURL("image/png") : c.toDataURL("image/jpeg", 0.85),
        size: [c.width, c.height],
        photo: it.canvas.toDataURL("image/jpeg", 0.9),
        meta: { corners: it.corners, rot: it.rot, mode: res.mode },
      });
      await new Promise((r) => setTimeout(r, 0));
    }
    const pages = layoutScans(scans.map((s) => s.size), res.layout);
    let entries;
    if (toNew) {
      const { PDFDocument } = await import("pdf-lib");
      const doc = await PDFDocument.create();
      doc.setProducer("PDFee");
      for (const p of pages) doc.addPage(p.size);
      const dir = photos[0].path ? dirname(photos[0].path) : "";
      if (!(await loadPdf(await doc.save(), dir ? joinPath(dir, `${tr("scan")}.pdf`) : `${tr("scan")}.pdf`))) return;
      S.isNew = true;
      entries = S.pages.slice();
    } else {
      pushUndo();
      const srcs = await appendToDocument(async (base) => { for (const p of pages) base.addPage(p.size); });
      entries = srcs.map((src) => ({ id: newId("p"), src, rot: 0 }));
      if (insert) S.pages.splice(Math.min(at, S.pages.length), 0, ...entries);
      else S.pages.push(...entries);
    }
    // each scan is a picture on its page: it can still be moved, resized or turned
    let n = 0;
    pages.forEach((p, pi) => p.boxes.forEach((b) => {
      const sc = scans[n++];
      const img = newId("img"), photo = newId("img");
      S.images[img] = sc.url;
      S.images[photo] = sc.photo;
      S.objects.push({ id: newId("o"), page: entries[pi].id, type: "image", img, x: b.x, y: b.y, w: b.w, h: b.h, scan: { photo, ...sc.meta } });
    }));
    buildPages();
    setDirty(true);
    pageEl(entries[0].id)?.scrollIntoView({ behavior: toNew ? "auto" : "smooth", block: "start" });
    toast(tp(scans.length, "{n} hasil scan ditambahkan. Jangan lupa Simpan PDF."), false, 4000);
  } catch (e) {
    console.error(e);
    toast(tr("Gagal membuat hasil scan: {e}", { e: tErr(e) }), true, 6000);
  }
}

/** A picture of S.images as a canvas. */
async function imageCanvas(imgId) {
  const img = new Image();
  img.src = S.images[imgId];
  await img.decode();
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  c.getContext("2d").drawImage(img, 0, 0);
  return c;
}

/** Swap the picture of an image object; the new one fits inside the old box, centred. */
function replacePicture(o, url, w, h, extra = {}) {
  const k = Math.min(o.w / w, o.h / h);
  const nw = w * k, nh = h * k;
  applyProp((x) => {
    const img = newId("img");
    S.images[img] = url;
    Object.assign(x, { img, x: x.x + (x.w - nw) / 2, y: x.y + (x.h - nh) / 2, w: nw, h: nh }, extra);
    for (const k in extra) if (extra[k] === undefined) delete x[k];
    keepOnPage(x);
  });
}

/** "Scan" on a picture: open it in the scanner (again, with the corners used last time). */
async function rescanImage(o) {
  commitEditing();
  // the original photo: kept by an earlier scan, else the picture itself
  const photoId = o.scan?.photo || o.pasfoto?.photo || o.img;
  let canvas;
  try { canvas = await imageCanvas(photoId); } catch { return toast(tr("Gambar tidak bisa dibuka."), true); }
  const item = newScanItem(canvas, "", o.scan ? { corners: o.scan.corners, rot: o.scan.rot } : null);
  const res = await scannerDialog({ hasDoc: true, edit: true, mode: o.scan?.mode }, [item]);
  if (!res) return;
  const it = res.items[0];
  const c = renderScan(it.canvas, { corners: it.corners, rot: it.rot, mode: res.mode });
  const url = res.mode === "bw" ? c.toDataURL("image/png") : c.toDataURL("image/jpeg", 0.85);
  replacePicture(o, url, c.width, c.height, { scan: { photo: photoId, corners: it.corners, rot: it.rot, mode: res.mode }, photo: true, pasfoto: undefined });
}

/** "Pas foto" on a picture: make an ID photo of it, which takes its place at its real size. */
async function pasFotoImage(o) {
  commitEditing();
  // always from the original photo (never the cropped result), with last time's framing
  const photoId = o.pasfoto?.photo || o.scan?.photo || o.img;
  let canvas;
  try { canvas = await imageCanvas(photoId); } catch { return toast(tr("Gambar tidak bisa dibuka."), true); }
  canvas.fileName = tr("Gambar di halaman");
  const res = await pasFotoDialog({ pages: 0, current: 1, pageThumb, renderPage: pageCanvas, pickFile: photoCanvas }, canvas, { replace: true, look: o.pasfoto?.look });
  if (!res) return;
  if (res.action === "copy") {
    try { await invoke("copy_image", await canvasBytes(res.canvas, "image/png")); toast(tr("Pas foto {size} disalin", { size: res.label }), false, 3000); } catch { toast(tr("Tidak bisa menyalin gambar."), true); }
    return;
  }
  const url = res.transparent ? res.canvas.toDataURL("image/png") : res.canvas.toDataURL("image/jpeg", 0.95);
  // its real size (cm → points), centred where the picture was
  const w = (res.cm[0] / 2.54) * 72, h = (res.cm[1] / 2.54) * 72;
  // another photo picked in the dialog becomes the original
  let source = photoId;
  if (res.source) { source = newId("img"); S.images[source] = res.source.toDataURL("image/jpeg", 0.9); }
  applyProp((x) => {
    const img = newId("img");
    S.images[img] = url;
    Object.assign(x, { img, x: x.x + (x.w - w) / 2, y: x.y + (x.h - h) / 2, w, h, photo: true, pasfoto: { photo: source, look: res.look } });
    delete x.scan;
    keepOnPage(x);
  });
}

// ---------------------------------------------------------------------------
// Paste from other apps (Ctrl+V): copied text → a text box, a copied picture or picture files →
// an image on the page. An object copied inside PDFee is pasted while nothing newer was copied.
// ---------------------------------------------------------------------------
let pointerAt = null; // last mouse position (client px): pasting goes under the mouse
document.addEventListener("pointermove", (e) => (pointerAt = { x: e.clientX, y: e.clientY }), { passive: true });

async function readClipboard() {
  const b = new Uint8Array(await invoke("read_clipboard"));
  return { kind: ["none", "text", "image", "files"][b[0]] || "none", data: b.subarray(1), sig: `${b.length}-${fnv(b)}` };
}

/** A blank A4 document, for pasting when no PDF is open. */
async function newBlankDoc() {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  doc.setProducer("PDFee");
  doc.addPage(A4);
  const dir = await saveDir().catch(() => "");
  const name = `${tr("dokumen")}.pdf`;
  if (!(await loadPdf(await doc.save(), dir ? joinPath(dir, name) : name))) return false;
  S.isNew = true;
  setDirty(true);
  return true;
}

/** Where pasted things go: under the mouse if it is over a page, else the middle of what is visible. */
function pasteSpot() {
  const over = pointerAt && document.elementFromPoint(pointerAt.x, pointerAt.y)?.closest(".page[data-id]");
  if (over) {
    const r = over.getBoundingClientRect();
    return { pageId: over.dataset.id, x: (pointerAt.x - r.left) / S.zoom, y: (pointerAt.y - r.top) / S.zoom, centered: false };
  }
  const page = pageEl(S.currentPage) || $(".page[data-id]");
  const r = page.getBoundingClientRect(), v = $("#viewer").getBoundingClientRect();
  const mid = (Math.max(r.top, v.top) + Math.min(r.bottom, v.bottom)) / 2;
  return { pageId: page.dataset.id, x: r.width / 2 / S.zoom, y: Math.max(0, mid - r.top) / S.zoom, centered: true };
}

/** Keep an object inside its page. */
function keepOnPage(o) {
  const vp = viewportOf(entryOf(o.page));
  o.x = Math.max(0, Math.min(vp.width - o.w, o.x));
  o.y = Math.max(0, Math.min(vp.height - o.h, o.y));
}

/** Break lines longer than `maxW` (points) at spaces, like a word processor would. */
function wrapLines(str, st, maxW) {
  const g = (wrapLines.g ??= document.createElement("canvas").getContext("2d"));
  g.font = `${st.italic ? "italic " : ""}${st.bold ? "bold " : ""}${st.size}px ${fontOf(st).css}`;
  return str.split("\n").map((line) => {
    if (g.measureText(line).width <= maxW) return line;
    const out = [];
    let cur = "";
    for (const w of line.split(/(\s+)/)) {
      if (cur.trim() && w.trim() && g.measureText(cur + w).width > maxW) { out.push(cur.trimEnd()); cur = w; } else cur += w;
    }
    if (cur) out.push(cur.trimEnd());
    return out.join("\n");
  }).join("\n");
}

function pasteText(raw) {
  let str = raw.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(/[ \u00a0]+$/gm, "").replace(/^\n+|\n+$/g, "").slice(0, 5000);
  if (!str.trim()) return;
  const spot = pasteSpot();
  const st = S.style;
  str = wrapLines(str, st, viewportOf(entryOf(spot.pageId)).width * 0.8);
  pushUndo();
  const o = {
    id: newId("o"), page: spot.pageId, type: "text", x: spot.x, y: spot.y,
    str, size: st.size, font: st.font, bold: st.bold, italic: st.italic, color: st.color, align: st.align || "left", w: 0, h: 0,
  };
  S.objects.push(o);
  renderObjects(o.page); // measures the box
  if (spot.centered) { o.x -= o.w / 2; o.y -= o.h / 2; }
  keepOnPage(o);
  renderObjects(o.page);
  select(o.id);
}

/** A picture as a data URL: PNG (sharp screenshots, transparency) or, for big photos, JPEG. */
function pictureUrl(c, keepPng) {
  if (!keepPng && c.width * c.height > 1.5e6) return c.toDataURL("image/jpeg", 0.9);
  if (!keepPng) {
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let opaque = true;
    for (let i = 3; i < d.length; i += 4 * 7) if (d[i] < 255) { opaque = false; break; }
    if (opaque && c.width * c.height > 4e5) return c.toDataURL("image/jpeg", 0.9);
  }
  return c.toDataURL("image/png");
}

/** Put pictures (canvases) on the page, each at its natural size (96 dpi) but at most ~60% of the page. */
function pastePictures(list) {
  if (!list.length) return;
  const spot = pasteSpot();
  const vp = viewportOf(entryOf(spot.pageId));
  pushUndo();
  let last = null;
  list.forEach(({ canvas, png }, i) => {
    const k = Math.min(0.75, (vp.width * 0.6) / canvas.width, (vp.height * 0.6) / canvas.height);
    const w = canvas.width * k, h = canvas.height * k;
    const img = newId("img");
    S.images[img] = pictureUrl(canvas, png);
    const off = i * 16; // several at once: fanned out a little
    last = { id: newId("o"), page: spot.pageId, type: "image", img, w, h, photo: true,
      x: (spot.centered ? spot.x - w / 2 : spot.x) + off, y: (spot.centered ? spot.y - h / 2 : spot.y) + off };
    keepOnPage(last);
    S.objects.push(last);
  });
  renderObjects(spot.pageId);
  select(last.id);
}

async function pasteFromClipboard() {
  commitEditing();
  let clip = { kind: "none" };
  try { clip = await readClipboard(); } catch (e) { console.error(e); }
  // an object copied in PDFee, and nothing copied elsewhere since
  if (S.clipboard && S.pdf && (clip.kind === "none" || clip.sig === S.clipboardSig)) {
    const target = entryOf(S.clipboard.page) ? S.clipboard : { ...S.clipboard, page: S.pages[0].id };
    return duplicate(target, 16, 16);
  }
  if (clip.kind === "none") return;
  let pictures = [];
  if (clip.kind === "files") {
    const paths = new TextDecoder().decode(clip.data).split("\n").filter(Boolean);
    const imgs = paths.filter((p) => IMAGE_RE.test(p));
    if (!imgs.length) return toast(tr("Hanya teks dan gambar yang bisa ditempel."), true);
    for (const p of imgs) {
      try { pictures.push({ canvas: await photoCanvas(p), png: /\.png$/i.test(p) }); } catch { /* unreadable file: skipped */ }
    }
    if (!pictures.length) return toast(tr("Hanya teks dan gambar yang bisa ditempel."), true);
  } else if (clip.kind === "image") {
    const url = URL.createObjectURL(new Blob([clip.data], { type: "image/png" }));
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);
      pictures = [{ canvas: c, png: false }];
    } catch {
      return toast(tr("Gambar di clipboard tidak bisa dibaca."), true);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (!S.pdf && !(await newBlankDoc())) return;
  if (clip.kind === "text") pasteText(new TextDecoder().decode(clip.data));
  else pastePictures(pictures);
}

const IMAGE_RE = /\.(jpe?g|png)$/i;

async function imagesToPdf(paths = null) {
  if (!paths) {
    const picked = await openDialog({ multiple: true, filters: [{ name: tr("Gambar"), extensions: ["jpg", "jpeg", "png", "JPG", "JPEG", "PNG"] }] });
    paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
  }
  if (!paths.length) return;
  commitEditing();
  const opts = await imagesDialog(paths.length, !!S.pdf);
  if (!opts) return;
  const toNew = opts.target === "new" || !S.pdf;
  if (toNew && S.pdf && !(await confirmDiscard())) return;
  toast(tr("Membuat PDF dari gambar…"), false, 30000);
  const files = [];
  const failed = [];
  for (const path of paths) {
    const name = path.split(/[\\/]/).pop();
    try {
      files.push({ name, bytes: new Uint8Array(await invoke("read_image", { path })) });
    } catch {
      failed.push(name);
    }
  }
  try {
    if (toNew) {
      const { PDFDocument } = await import("pdf-lib");
      const doc = await PDFDocument.create();
      doc.setProducer("PDFee");
      failed.push(...(await addImagePages(doc, files, opts)));
      if (!doc.getPageCount()) return toast(tr("Tidak ada gambar yang bisa dipakai."), true, 5000);
      const dir = dirname(paths[0]);
      const name = paths.length === 1 ? paths[0].split(/[\\/]/).pop().replace(/\.[^.]+$/, "") : tr("gambar");
      if (!(await loadPdf(await doc.save(), joinPath(dir, `${name}.pdf`)))) return;
      S.isNew = true;
      setDirty(true);
    } else {
      pushUndo();
      let bad = [];
      const srcs = await appendToDocument(async (base) => { bad = await addImagePages(base, files, opts); });
      failed.push(...bad);
      if (!srcs.length) {
        S.undo.pop();
        return toast(tr("Tidak ada gambar yang bisa dipakai."), true, 5000);
      }
      const entries = srcs.map((src) => ({ id: newId("p"), src, rot: 0 }));
      S.pages.push(...entries);
      buildPages();
      pageEl(entries[0].id)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  } catch (e) {
    console.error(e);
    return toast(tr("Gagal membuat PDF: {e}", { e: tErr(e) }), true, 6000);
  }
  if (failed.length) toast(tr("{n} gambar dilewati (format tidak didukung): {names}", { n: failed.length, names: failed.slice(0, 3).join(", ") + (failed.length > 3 ? "…" : "") }), true, 6000);
  else toast(tp(files.length, "{n} gambar jadi halaman PDF. Jangan lupa Simpan PDF."), false, 4000);
}

// ---------------------------------------------------------------------------
// Search (Ctrl+F): the PDF's own text plus text added in the editor
// ---------------------------------------------------------------------------
const SR = { open: false, hits: [], cur: -1, gen: 0 };

function openSearch() {
  if (!S.pdf) return;
  SR.open = true;
  $("#search-bar").classList.remove("hidden");
  const input = $("#search-input");
  input.focus();
  input.select();
  if (input.value.trim()) runSearch();
}

function closeSearch() {
  SR.open = false;
  SR.gen++;
  SR.hits = [];
  SR.cur = -1;
  $("#search-bar").classList.add("hidden");
  $$(".search-layer").forEach((el) => el.remove());
}

/** Box of characters a..b of a text run, measured with the matching screen font. */
function partRect(it, a, b) {
  const css = fontOf(it).css;
  const full = measureCss(it.str, it.size, it.bold, css) || 1;
  const k = it.w / full;
  const x0 = it.x + measureCss(it.str.slice(0, a), it.size, it.bold, css) * k;
  const x1 = it.x + measureCss(it.str.slice(0, b), it.size, it.bold, css) * k;
  return { x: x0, y: it.baseline - it.size * 0.9, w: Math.max(2, x1 - x0), h: it.size * 1.15 };
}

async function runSearch() {
  const gen = ++SR.gen;
  const q = $("#search-input").value.trim().toLowerCase();
  SR.hits = [];
  SR.cur = -1;
  if (!q) {
    paintSearch();
    return;
  }
  const removed = new Set(S.removals.map((r) => r.key));
  const replaced = new Set(S.objects.map((o) => o.fromText).filter(Boolean));
  for (const entry of S.pages) {
    const items = (await getTextItems(entry)).filter((it) => !removed.has(it.key) && !replaced.has(it.key));
    if (gen !== SR.gen) return;
    // the page's text as one string, so words split over several runs are still found
    let text = "";
    const segs = [];
    for (const it of items) {
      if (text && !/\s$/.test(text) && !/^\s/.test(it.str)) text += " ";
      segs.push({ it, start: text.length });
      text += it.str;
    }
    const low = text.toLowerCase();
    for (let i = low.indexOf(q); i >= 0; i = low.indexOf(q, i + q.length)) {
      const rects = [];
      for (const sg of segs) {
        const a = Math.max(i, sg.start), b = Math.min(i + q.length, sg.start + sg.it.str.length);
        if (a < b) rects.push(partRect(sg.it, a - sg.start, b - sg.start));
      }
      if (rects.length) SR.hits.push({ page: entry.id, rects });
    }
    for (const o of S.objects) {
      if (o.page === entry.id && o.type === "text" && o.str.toLowerCase().includes(q)) {
        SR.hits.push({ page: entry.id, rects: [{ x: o.x, y: o.y, w: o.w, h: o.h }], angle: o.angle || 0 });
      }
    }
  }
  paintSearch();
  if (SR.hits.length) goToHit(0);
}

function paintSearch() {
  $$(".search-layer").forEach((el) => el.remove());
  const q = $("#search-input").value.trim();
  const count = $("#search-count");
  count.classList.toggle("none", !!q && !SR.hits.length);
  count.textContent = !q ? "" : SR.hits.length ? `${SR.cur + 1} / ${SR.hits.length}` : tr("Tidak ditemukan");
  $("#search-prev").disabled = $("#search-next").disabled = SR.hits.length < 2;
  const z = S.zoom;
  SR.hits.forEach((h, i) => {
    const div = pageEl(h.page);
    if (!div) return;
    const overlay = div.querySelector(".overlay");
    let layer = overlay.querySelector(".search-layer");
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "search-layer";
      overlay.appendChild(layer);
    }
    for (const r of h.rects) {
      const el = document.createElement("i");
      el.className = `hit${i === SR.cur ? " cur" : ""}`;
      el.dataset.hit = i;
      Object.assign(el.style, {
        left: `${r.x * z - 1}px`, top: `${r.y * z - 1}px`, width: `${r.w * z + 2}px`, height: `${r.h * z + 2}px`,
        transform: h.angle ? `rotate(${h.angle}deg)` : "",
      });
      layer.appendChild(el);
    }
  });
}

function goToHit(i) {
  if (!SR.hits.length) return;
  SR.cur = (i + SR.hits.length) % SR.hits.length;
  $$(".search-layer .hit").forEach((el) => el.classList.toggle("cur", +el.dataset.hit === SR.cur));
  $("#search-count").textContent = `${SR.cur + 1} / ${SR.hits.length}`;
  document.querySelector(`.search-layer .hit[data-hit="${SR.cur}"]`)?.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
}

let searchTimer;
$("#search-input").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 160);
});
$("#search-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    clearTimeout(searchTimer);
    if (SR.gen && SR.hits.length) goToHit(SR.cur + (e.shiftKey ? -1 : 1));
    else runSearch();
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeSearch();
  }
});
$("#search-prev").addEventListener("click", () => goToHit(SR.cur - 1));
$("#search-next").addEventListener("click", () => goToHit(SR.cur + 1));
$("#search-close").addEventListener("click", closeSearch);

// ---------------------------------------------------------------------------
// "Alat" menu
// ---------------------------------------------------------------------------
$("#btn-tools").addEventListener("click", (e) => {
  e.stopPropagation();
  const menu = $("#tools-menu");
  menu.querySelectorAll("[data-need-doc]").forEach((b) => (b.disabled = !S.pdf));
  menu.classList.toggle("hidden");
});
// Update check: only when "Cek update" is clicked in Tentang PDFee. It asks GitHub for the number
// of the latest release (the only internet connection the app can make, see connect-src in
// tauri.conf.json); nothing about the user or their documents is sent.
async function checkUpdate() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetch("https://api.github.com/repos/otnansirk/pdfee/releases/latest", {
      headers: { Accept: "application/vnd.github+json" }, signal: ctl.signal, credentials: "omit", referrerPolicy: "no-referrer",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const latest = String((await res.json()).tag_name || "").replace(/^v/, "");
    const num = (v) => v.split(/[.-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
    const [a, b] = [num(latest), num(__APP_VERSION__)];
    const newer = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    return { latest, newer: newer > 0 };
  } finally {
    clearTimeout(timer);
  }
}
const openDownload = () => openUrl("https://pdfee.kirimna.com/#unduh").catch(() => {});

// Interface language: the ID | EN switch in the Alat menu (the menu stays open to show the result)
const showLangSwitch = () => $$("#lang-switch [data-lang]").forEach((b) => b.classList.toggle("on", b.dataset.lang === lang()));
showLangSwitch();
$("#lang-switch").addEventListener("click", (e) => {
  e.stopPropagation();
  const b = e.target.closest("[data-lang]");
  if (b) setLang(b.dataset.lang);
});
$("#tools-menu").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tool-act]");
  if (!b || b.disabled) return;
  $("#tools-menu").classList.add("hidden");
  ({ search: openSearch, compress: openCompress, watermark: editWatermark, numbers: editPageNumbers, split: splitPdf, images: () => imagesToPdf(), scan: () => openScanner(), pasfoto: openPasFoto, about: () => aboutDialog(__APP_VERSION__, { checkUpdate, openDownload }) })[b.dataset.toolAct]();
});
// "Simpan PDF" split button: the main part saves the PDF, the arrow opens the other ways.
$("#btn-save-more").addEventListener("click", (e) => {
  e.stopPropagation();
  $("#tools-menu").classList.add("hidden");
  closeShareMenu();
  $("#save-menu").classList.toggle("hidden");
});
$("#save-menu").addEventListener("click", (e) => {
  const b = e.target.closest("[data-save-act]");
  if (!b) return;
  $("#save-menu").classList.add("hidden");
  ({ pdf: () => savePdf(), images: saveAsImages, protect: protectPdf })[b.dataset.saveAct]();
});

document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".tools-wrap")) $("#tools-menu").classList.add("hidden");
  if (!e.target.closest(".save-wrap")) $("#save-menu").classList.add("hidden");
  if (!e.target.closest(".share-wrap") && !$("#share-menu").classList.contains("hidden")) closeShareMenu();
});

// ---------------------------------------------------------------------------
// Tooltips
// ---------------------------------------------------------------------------
function bindTooltips() {
  const tip = $("#tip");
  let timer;
  document.addEventListener("mouseover", (e) => {
    const t = e.target.closest("[data-tip]");
    clearTimeout(timer);
    tip.classList.remove("show");
    if (!t || t.closest("dialog")) return; // the modal sits above the tooltip layer
    timer = setTimeout(() => {
      tip.textContent = keys(t.dataset.tip);
      const r = t.getBoundingClientRect();
      tip.style.left = "0px";
      tip.classList.add("show");
      const w = tip.offsetWidth;
      tip.style.left = `${Math.max(6, Math.min(window.innerWidth - w - 6, r.left + r.width / 2 - w / 2))}px`;
      tip.style.top = `${r.bottom + 8 + 26 > window.innerHeight ? r.top - 32 : r.bottom + 8}px`;
    }, 450);
  });
  document.addEventListener("pointerdown", () => { clearTimeout(timer); tip.classList.remove("show"); });
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
hydrateIcons();
translateDom();
// load the extra text fonts ahead (small, local): text boxes then have their final size at once
setTimeout(() => {
  for (const d of Object.values(FONTS).filter((d) => d.files)) {
    for (const k of Object.keys(d.files)) document.fonts.load(`${k.includes("i") ? "italic" : "normal"} ${k.includes("b") ? "bold" : "normal"} 16px ${d.css}`).catch(() => {});
  }
}, 1500);
const macKeys = () => { if (IS_MAC) $$(".menu span").forEach((el) => (el.textContent = keys(el.textContent))); };
macKeys();
const showVersion = () => ($("#about-version").textContent = tr("Versi {v}", { v: __APP_VERSION__ }));
showVersion();
// Language switched (About dialog): rebuild what code wrote, the static markup is done by i18n.js
onLangChange(() => {
  macKeys();
  showVersion();
  showLangSwitch();
  setDirty(S.dirty);
  refreshUi();
  applyTheme();
  showDraftState(lastDraftState);
  if (S.pdf) {
    buildThumbs();
    countFormFields();
  } else renderDraftList();
});
document.addEventListener("focusout", (e) => { if (e.target.closest?.(".fld")) S.formSession = null; });
$("#flatten").addEventListener("change", (e) => {
  S.flattenForm = e.target.checked;
  setDirty(true);
});
$("#pw-toggle").addEventListener("click", () => {
  const i = $("#pw-input");
  i.type = i.type === "password" ? "text" : "password";
  i.focus();
});
$("#pw-cancel").addEventListener("click", () => $("#pw-dialog").close());
bindTooltips();
bindCtxbar();

const signature = setupSignatureDialog(startPlacement);
// ---- Stempel custom: the office's own stamps, uploaded once (src-tauri/src/stamps.rs)
const MAX_STAMPS = 20; // same limit as stamps.rs
const myStamps = []; // { id, opacity, w, h, url } (older ones also have a name)
const toDataUrl = (bytes) => new Promise((resolve, reject) => {
  const fr = new FileReader();
  fr.onload = () => resolve(fr.result);
  fr.onerror = reject;
  fr.readAsDataURL(new Blob([bytes], { type: "image/png" }));
});

async function loadMyStamps() {
  try {
    for (const json of await invoke("stamp_list")) {
      const meta = JSON.parse(json);
      try {
        myStamps.push({ ...meta, url: await toDataUrl(await invoke("stamp_read", { id: meta.id })) });
      } catch (e) {
        console.error(e);
      }
    }
  } catch (e) {
    console.error(e);
  }
}

/** A photo or scan of a stamp, scaled to at most 1400 px. */
async function pickStampImage() {
  const path = await openDialog({ filters: [{ name: tr("Gambar"), extensions: ["png", "jpg", "jpeg", "PNG", "JPG", "JPEG"] }] });
  if (!path) return null;
  try {
    const bytes = new Uint8Array(await invoke("read_image", { path }));
    const url = URL.createObjectURL(new Blob([bytes]));
    const img = new Image();
    img.src = url;
    await img.decode();
    URL.revokeObjectURL(url);
    const k = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.naturalWidth * k);
    canvas.height = Math.round(img.naturalHeight * k);
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return { canvas };
  } catch (e) {
    console.error(e);
    toast(tr("Gambar tidak bisa dibuka. Gunakan file JPG atau PNG."), true);
    return null;
  }
}

/** The "Stempel custom" dialog: place a saved stamp, or upload a new one (saved unless unticked). */
async function openCustomStamp() {
  const res = await customStampDialog({ saved: myStamps, max: MAX_STAMPS, pickImage: pickStampImage, remove: removeMyStamp });
  if (!res) return;
  if (res.saved) return placeMyStamp(res.saved);
  const st = { opacity: res.opacity, w: res.w, h: res.h, url: res.url };
  if (res.remember) {
    const id = `st${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const meta = { opacity: st.opacity, w: st.w, h: st.h };
    try {
      const png = Uint8Array.from(atob(st.url.split(",")[1]), (c) => c.charCodeAt(0));
      await invoke("stamp_save", png, { headers: { "x-id": id, "x-meta": encodeURIComponent(JSON.stringify(meta)) } });
      myStamps.push({ id, ...st });
    } catch (e) {
      console.error(e);
      toast(tr("Stempel tidak bisa disimpan, tapi tetap bisa ditempatkan: {e}", { e: tErr(e) }), true, 5000);
    }
  }
  placeMyStamp(st);
}

/** Delete a saved stamp (no question asked, like saved signatures; placed copies stay). */
async function removeMyStamp(id) {
  const st = myStamps.find((x) => x.id === id);
  if (!st) return false;
  try {
    await invoke("stamp_delete", { id });
  } catch (e) {
    console.error(e);
    toast(tr("Stempel tidak bisa dihapus."), true);
    return false;
  }
  myStamps.splice(myStamps.indexOf(st), 1);
  return true;
}

function placeMyStamp(st) {
  commitEditing();
  const { width, height } = customStampSize(st);
  startPlacement(st.url, width, height, { width, label: tr("stempel custom"), opacity: st.opacity });
}

const stampMenu = setupStampMenu($("#stamp-menu"), (def) => {
  commitEditing();
  if (def.kind === "image") {
    return startPlacement(def.url, def.width, def.height, { width: def.width, label: def.label, opacity: def.opacity });
  }
  // text marks (✓ ✗ ● dates) become ordinary text objects: crisp and editable
  startPlacement(def.url, def.width, def.height, {
    width: def.width,
    label: def.label,
    make: (x, y) => ({
      type: "text", x, y, str: def.str, size: def.size, font: "Helvetica",
      bold: def.bold, italic: false, color: def.color, w: def.width, h: def.height,
    }),
  });
}, openCustomStamp);
loadMyStamps();
$("#btn-stamp").addEventListener("click", (e) => {
  e.stopPropagation();
  if (!S.pdf) return;
  stampMenu.toggle();
});
document.addEventListener("pointerdown", (e) => { if (!e.target.closest(".stamp-wrap")) stampMenu.close(); });
window.addEventListener("pointermove", movePlacementGhost);
document.addEventListener("mouseleave", () => $("#place-ghost").classList.add("hidden"));

/** Close the open document and go back to the start screen (unsaved work: draft or discard first). */
async function closeDocument({ discard = false } = {}) {
  if (!S.pdf) return;
  commitEditing();
  if (discard) {
    setDirty(false); // stop the autosave from writing it again
    await discardDraft();
  } else if (!(await confirmDiscard())) return;
  if (SR.open) closeSearch();
  closePageMenu();
  setTool("select");
  S.selected = null;
  S.editing = null;
  renderGen++;
  observer?.disconnect();
  const pages = $("#pages");
  pages.querySelectorAll(".page").forEach((d) => d._task?.cancel());
  pages.querySelectorAll("canvas").forEach((c) => { c.width = c.height = 0; });
  pages.innerHTML = "";
  $("#thumbs").querySelectorAll("canvas").forEach((c) => { c.width = c.height = 0; });
  $("#thumbs").innerHTML = "";
  if (S.pdf !== S.origDoc) S.pdf.destroy();
  S.origDoc?.destroy();
  Object.assign(S, {
    bytes: null, workBytes: null, origPages: [], origDoc: null, pdf: null, srcVersion: [], pdfPages: [],
    path: null, name: "", pages: [], objects: [], removals: [], images: {}, pending: null,
    formValues: {}, watermark: null, pageNumbers: null, isNew: false, flattenForm: false,
    widgets: new Map(), formSession: null, selAnchor: null, currentPage: null,
    draftId: null, noDraft: false, origSize: 0, origFp: "", undo: [], redo: [],
  });
  S.selPages.clear();
  S.textCache.clear();
  shownPictures.clear();
  appliedKeys = new Map();
  decorKeys.clear();
  draftLast = "";
  draftBytesRef = null;
  showDraftState(null);
  document.body.classList.add("no-doc");
  setDirty(false);
  refreshUi();
  updateZoomUi();
  $("#viewer").scrollTop = 0;
  renderDraftList();
}

/** A PDF can't have zero pages: deleting the last one(s) closes the document, after asking. */
async function deleteLastPage(n = 1) {
  const msg = n > 1
    ? tr("Semua halaman akan dihapus dan dokumen ditutup. Ini tidak bisa dibatalkan.")
    : tr("Ini halaman terakhir. Dokumen akan ditutup dan tidak bisa dibatalkan.");
  const ok = await ask(msg, { title: tr(n > 1 ? "Hapus semua halaman?" : "Hapus halaman terakhir?"), kind: "warning", okLabel: tr("Hapus & tutup"), cancelLabel: tr("Batal") });
  if (ok) await closeDocument({ discard: true });
}

/** Open PDFs; pictures (JPG/PNG) become PDF pages, like dropping them on the window. */
async function pickFile() {
  const picked = await openDialog({
    multiple: true,
    filters: [{ name: tr("PDF & gambar"), extensions: ["pdf", "PDF", "jpg", "JPG", "jpeg", "JPEG", "png", "PNG"] }],
  });
  const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
  const pdfs = paths.filter((p) => /\.pdf$/i.test(p));
  const imgs = paths.filter((p) => IMAGE_RE.test(p));
  if (pdfs.length) await openPaths(pdfs);
  if (imgs.length) await imagesToPdf(imgs);
}

/** Small choice dialog. Resolves to the chosen option id, or null. */
function choose({ title, message, options }) {
  const dlg = $("#choice-dialog");
  $("#choice-title").textContent = title;
  $("#choice-msg").textContent = message || "";
  const box = $("#choice-options");
  box.innerHTML = "";
  return new Promise((resolve) => {
    let result = null;
    for (const o of options) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "choice";
      b.innerHTML = `${ICONS[o.icon] || ""}<div><b>${o.label}</b><span>${o.hint || ""}</span></div>`;
      b.addEventListener("click", () => { result = o.id; dlg.close(); });
      box.appendChild(b);
    }
    dlg.querySelector("[data-close]").onclick = () => dlg.close();
    dlg.addEventListener("close", () => resolve(result), { once: true });
    dlg.showModal();
    box.querySelector("button")?.focus();
  });
}

function compactRanges(nums) {
  const out = [];
  for (let i = 0; i < nums.length; i++) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    out.push(j > i ? `${nums[i]}-${nums[j]}` : `${nums[i]}`);
    i = j;
  }
  return out.join("_");
}

// Sidebar page tools
$("#btn-add-page").addEventListener("click", (e) => {
  e.stopPropagation();
  $("#add-menu").classList.toggle("hidden");
});
$("#add-menu").addEventListener("click", (e) => {
  const b = e.target.closest("[data-add]");
  if (!b) return;
  $("#add-menu").classList.add("hidden");
  if (b.dataset.add === "blank") insertBlank();
  else if (b.dataset.add === "image") insertImages();
  else if (b.dataset.add === "scan") openScanner(null, { at: insertIndex() });
  else pickFilesToInsert();
});
document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".add-wrap")) $("#add-menu").classList.add("hidden");
  if (!e.target.closest("#sel-bar")) $("#sel-share-menu").classList.add("hidden");
  if (!e.target.closest("#sidebar")) S.sidebarActive = false;
});
$("#sel-bar").addEventListener("click", (e) => {
  const opt = e.target.closest("[data-selshare]");
  if (opt) return shareSelected(opt.dataset.selshare);
  const b = e.target.closest("[data-bulk]");
  if (b?.dataset.bulk === "share") {
    const m = $("#sel-share-menu");
    if (m.classList.contains("hidden")) renderSelShareMenu();
    return m.classList.toggle("hidden");
  }
  if (b) bulkAction(b.dataset.bulk);
});
$("#btn-open").addEventListener("click", pickFile);
$("#btn-open-empty").addEventListener("click", pickFile);
$("#btn-scan-empty").addEventListener("click", () => openScanner());
$("#btn-save").addEventListener("click", savePdf);
$("#btn-undo").addEventListener("click", undo);
$("#btn-redo").addEventListener("click", redo);
$("#btn-zoom-in").addEventListener("click", () => setZoom(S.zoom + 0.1));
$("#btn-zoom-out").addEventListener("click", () => setZoom(S.zoom - 0.1));
$("#btn-fit").addEventListener("click", () => setZoom(fitZoom()));
$("#zoom-range").addEventListener("input", (e) => {
  $("#zoom-label").textContent = `${e.target.value}%`;
});
$("#zoom-range").addEventListener("change", (e) => setZoom(e.target.value / 100));
$$("#tools [data-tool]").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.tool)));
$("#btn-sign").addEventListener("click", () => {
  if (!S.pdf) return;
  commitEditing();
  signature.open();
});

$("#viewer").addEventListener("scroll", () => requestAnimationFrame(() => { updateCurrentPage(); positionCtxbar(); }));
window.addEventListener("resize", () => positionCtxbar());
$("#viewer").addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  const r = $("#viewer").getBoundingClientRect();
  setZoom(S.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), { x: e.clientX - r.left, y: e.clientY - r.top });
}, { passive: false });

window.addEventListener("keydown", (e) => {
  const inField = e.target.matches("input, select, textarea") || e.target.isContentEditable;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && k === "s") { e.preventDefault(); return savePdf(); }
  if (mod && k === "o") { e.preventDefault(); return pickFile(); }
  if (mod && k === "w") { e.preventDefault(); return closeDocument(); }
  if (mod && k === "f") { e.preventDefault(); return openSearch(); }
  if (mod && (k === "=" || k === "+")) { e.preventDefault(); return setZoom(S.zoom + 0.1); }
  if (mod && k === "-") { e.preventDefault(); return setZoom(S.zoom - 0.1); }
  if (mod && k === "0") { e.preventDefault(); return setZoom(fitZoom()); }
  if (mod && k === "v" && !inField && !document.querySelector("dialog[open]")) { e.preventDefault(); return pasteFromClipboard(); }
  if (e.key === "Escape") {
    if ($("#sign-dialog").open) return;
    const openMenu = ["#save-menu", "#tools-menu"].map((m) => $(m)).find((m) => !m.classList.contains("hidden"));
    if (openMenu) return openMenu.classList.add("hidden");
    if (SR.open && !S.selected && !S.editing) return closeSearch();
    if (S.editing) commitEditing();
    else if (S.selected) select(null);
    else if (S.selPages.size) clearPageSelection();
    else if (S.tool !== "select") setTool("select");
    return;
  }
  if (inField || !S.pdf || $("#sign-dialog").open) return;
  const o = S.selected && objById(S.selected);
  if (mod && k === "z") { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if (mod && k === "y") { e.preventDefault(); return redo(); }
  if (mod && k === "d" && o) { e.preventDefault(); return duplicate(o); }
  if (mod && k === "d" && S.sidebarActive && S.selPages.size) { e.preventDefault(); return bulkAction("dup"); }
  if (mod && k === "c" && o) {
    S.clipboard = structuredClone(o);
    // what the system clipboard holds now: pasting gives this object until something else is copied
    S.clipboardSig = null;
    readClipboard().then((c) => (S.clipboardSig = c.sig)).catch(() => {});
    return toast(tr("Disalin"));
  }
  if (e.key === "Delete" || e.key === "Backspace") {
    e.preventDefault();
    if (S.sidebarActive && S.selPages.size && !o) return bulkAction("del");
    return deleteSelected();
  }
  if (e.key === "Enter" && o?.type === "text") { e.preventDefault(); return startEditing(o.id); }
  const step = e.shiftKey ? 10 : 1;
  const dirs = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
  if (o && dirs[e.key]) {
    e.preventDefault();
    if (!e.repeat) pushUndo();
    o.x += dirs[e.key][0];
    o.y += dirs[e.key][1];
    return updateObj(o);
  }
  if (mod) return;
  // 1–6 follow the order of the toolbar
  const tools = { 1: "select", 2: "text", 3: "edittext", 4: "draw", 5: "highlight", 6: "rect" };
  if (tools[e.key]) { e.preventDefault(); return setTool(tools[e.key]); }
  if (e.key === "7") { e.preventDefault(); return stampMenu.toggle(); }
  if (e.key === "8") { e.preventDefault(); return signature.open(); }
});

// Drag & drop a PDF from the file manager (Tauri gives real local paths).
// Dropping on the sidebar inserts at that spot; dropping on the page area asks what to do.
let dropLine = null;
function dropTarget(pos) {
  if (!pos) return { overSidebar: false };
  const x = pos.x / window.devicePixelRatio, y = pos.y / window.devicePixelRatio;
  const el = document.elementFromPoint(x, y);
  const overSidebar = !!el?.closest("#sidebar") && S.pdf;
  return { overSidebar, idx: overSidebar ? thumbIndexAt(y) : S.pages.length };
}
getCurrentWebview().onDragDropEvent(async (ev) => {
  const t = ev.payload.type;
  // "Buat pas foto" is open: a dropped photo goes to its upload area, nothing else happens
  // "Scan dokumen" is open: dropped photos are added to it
  const scWrap = document.querySelector("#tool-dialog[open] .sc-wrap");
  if (scWrap) {
    if (t !== "drop") return;
    const imgs = ev.payload.paths.filter((p) => IMAGE_RE.test(p));
    if (!imgs.length) return toast(tr("Hanya foto JPG/PNG yang bisa dipakai."), true);
    scWrap.closest("form").dispatchEvent(new CustomEvent("sc-files", { detail: await pickScanPhotos(imgs) }));
    return;
  }
  const pfDrop = document.querySelector("#tool-dialog[open] .pf-drop");
  if (pfDrop) {
    pfDrop.classList.toggle("over", t === "enter" || t === "over");
    if (t !== "drop") return;
    const img = ev.payload.paths.find((p) => IMAGE_RE.test(p));
    if (img) pfDrop.dispatchEvent(new CustomEvent("pf-file", { detail: img }));
    else toast(tr("Hanya foto JPG/PNG yang bisa dipakai."), true);
    return;
  }
  const target = dropTarget(ev.payload.position);
  const hovering = t === "enter" || t === "over";
  document.body.classList.toggle("dragover", hovering && !target.overSidebar);
  document.body.classList.toggle("dragover-side", hovering && target.overSidebar);
  if (hovering && target.overSidebar && S.pages.length) {
    if (!dropLine) {
      dropLine = document.createElement("div");
      dropLine.className = "drop-line";
      $("#thumbs").appendChild(dropLine);
    }
    placeDropLine(dropLine, target.idx);
  } else {
    dropLine?.remove();
    dropLine = null;
  }
  if (t !== "drop") return;
  const pdfs = ev.payload.paths.filter((p) => /\.pdf$/i.test(p));
  const imgs = ev.payload.paths.filter((p) => IMAGE_RE.test(p));
  if (!pdfs.length && imgs.length) return imagesToPdf(imgs);
  if (!pdfs.length) return toast(tr("Hanya file PDF atau gambar JPG/PNG yang bisa dibuka."), true);
  if (!S.pdf) return openPaths(pdfs);
  if (target.overSidebar) return insertFiles(pdfs, target.idx);
  const names = pdfs.length === 1 ? pdfs[0].split(/[\\/]/).pop() : tr("{n} file PDF", { n: pdfs.length });
  const choice = await choose({
    title: tr("Tambahkan {name}?", { name: names }),
    message: tr("Pilih apa yang ingin dilakukan dengan file ini."),
    options: [
      { id: "merge", icon: "merge", label: tr("Gabungkan ke dokumen ini"), hint: tr("Halamannya ditambahkan di akhir dokumen") },
      { id: "open", icon: "open", label: tr("Buka sebagai dokumen baru"), hint: tr("Dokumen yang sedang terbuka ditutup") },
    ],
  });
  if (choice === "merge") insertFiles(pdfs, S.pages.length);
  else if (choice === "open") openPaths(pdfs);
});

getCurrentWindow().onCloseRequested(async (ev) => {
  if (!(await confirmDiscard())) ev.preventDefault();
});

window.addEventListener("contextmenu", (e) => {
  if (e.target.isContentEditable) return; // the text menu (copy, paste…) while typing
  e.preventDefault();
  const page = e.target.closest("#pages .page");
  if (page && !e.target.closest("input, textarea, select") && !document.querySelector("dialog[open]")) openPageMenu(page.dataset.id, e.clientX, e.clientY);
});
$("#viewer").addEventListener("scroll", () => {
  const hovered = document.querySelector("#pages .page:hover");
  if (hovered) placePageBar(hovered);
}, { passive: true });
// while drawing or dragging on a page, the bar beside it stays out of the way
document.addEventListener("pointerdown", (e) => { if (e.button === 0 && e.target.closest("#pages .overlay")) document.body.classList.add("pointing"); }, true);
window.addEventListener("pointerup", () => document.body.classList.remove("pointing"), true);
window.addEventListener("pointercancel", () => document.body.classList.remove("pointing"), true);
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

// ---------------------------------------------------------------------------
// Light / dark theme: follows the system until the user picks one with the button.
// ---------------------------------------------------------------------------
const THEME_KEY = "pdfee.theme";
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
function applyTheme(animate = false) {
  const pref = localStorage.getItem(THEME_KEY);
  const dark = pref ? pref === "dark" : systemDark.matches;
  const root = document.documentElement;
  const swap = () => {
    // Switch everything in one frame: per-element colour transitions made text flicker
    // (nested elements inherit the colour and each restarts its own transition).
    root.classList.add("no-anim");
    root.dataset.theme = dark ? "dark" : "light";
    const btn = $("#btn-theme");
    btn.innerHTML = `<i class="ico">${dark ? ICONS.sun : ICONS.moon}</i>`;
    btn.dataset.tip = dark ? tr("Mode terang") : tr("Mode gelap");
    void root.offsetWidth;
    requestAnimationFrame(() => root.classList.remove("no-anim"));
  };
  // A single smooth cross-fade of the whole window when the webview supports it.
  if (animate && document.startViewTransition) document.startViewTransition(swap);
  else swap();
  // the window's title bar follows too (null = follow the system)
  getCurrentWindow().setTheme(pref ? (dark ? "dark" : "light") : null).catch(() => {});
}
$("#btn-theme").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme === "dark";
  // back to "follow the system" when the choice matches it again
  if (!dark === systemDark.matches) localStorage.removeItem(THEME_KEY);
  else localStorage.setItem(THEME_KEY, dark ? "light" : "dark");
  applyTheme(true);
});
systemDark.addEventListener("change", () => { if (!localStorage.getItem(THEME_KEY)) applyTheme(true); });
applyTheme();

refreshUi();
renderDraftList();

// "Open with PDFee" from the file manager passes the PDF path as an argument.
// Until we know whether a file was passed, the start screen stays hidden, so opening a PDF
// from the file manager goes straight to the document instead of flashing the start screen.
// macOS: files opened from Finder while PDFee is already running.
listen("files-opened", async () => {
  const files = await invoke("opened_files");
  if (files.length) openPaths(files);
}).catch(() => {});
invoke("initial_files")
  .then(async (files) => { if (files.length) await openPaths(files); })
  .catch(() => {})
  .finally(() => document.body.classList.remove("booting"));
