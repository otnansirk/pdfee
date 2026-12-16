// Signature dialog: pick a saved signature (one click), or create a new one by drawing
// or uploading a photo (white background removed). Everything stays on this computer.
import { ICONS } from "./icons.js";
import { t } from "./i18n.js";

const STORE_KEY = "pdfee.signatures";
const OLD_KEY = "docseditor.signatures"; // before the rename to PDFee
const MAX_SAVED = 12;
const $ = (s) => document.querySelector(s);

/** Crop transparent borders; returns a PNG data URL or null if empty. */
export function trimCanvas(canvas, pad = 4) {
  return trimToCanvas(canvas, pad)?.toDataURL("image/png") ?? null;
}

/** Crop transparent borders; returns a new canvas or null if empty. */
export function trimToCanvas(canvas, pad = 4) {
  const ctx = canvas.getContext("2d");
  const { width, height } = canvas;
  const data = ctx.getImageData(0, 0, width, height).data;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
  maxX = Math.min(width - 1, maxX + pad); maxY = Math.min(height - 1, maxY + pad);
  const out = document.createElement("canvas");
  out.width = maxX - minX + 1;
  out.height = maxY - minY + 1;
  out.getContext("2d").drawImage(canvas, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

/** Turn near-white pixels transparent, with a soft edge for anti-aliased strokes. */
export function removeWhite(canvas, threshold) {
  const ctx = canvas.getContext("2d");
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  const soft = 40;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    if (lum >= threshold) d[i + 3] = 0;
    else if (lum > threshold - soft) d[i + 3] = Math.round(d[i + 3] * ((threshold - lum) / soft));
  }
  ctx.putImageData(img, 0, 0);
}

function loadSaved() {
  try {
    const old = localStorage.getItem(OLD_KEY);
    if (old && !localStorage.getItem(STORE_KEY)) localStorage.setItem(STORE_KEY, old);
    if (old) localStorage.removeItem(OLD_KEY);
    return JSON.parse(localStorage.getItem(STORE_KEY)) || [];
  } catch { return []; }
}
function storeSaved(list) {
  localStorage.setItem(STORE_KEY, JSON.stringify(list.slice(0, MAX_SAVED)));
}

/** @param {(dataUrl: string, w: number, h: number) => void} onPlace */
export function setupSignatureDialog(onPlace) {
  const dlg = $("#sign-dialog");
  const canvas = $("#sig-canvas");
  const ctx = canvas.getContext("2d");
  const useBtn = $("#sig-use");
  let mode = "draw";
  let drawn = false;
  let uploadedImg = null;
  let uploadedResult = null;
  let penColor = "#111111";

  const close = () => dlg.close();
  dlg.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); }); // click on backdrop

  function updateUseBtn() {
    useBtn.disabled = mode === "draw" ? !drawn : !uploadedResult;
  }

  // ---- mode switch (draw / upload)
  dlg.querySelectorAll("#sig-modes button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.tab)));
  function setMode(m) {
    mode = m;
    dlg.querySelectorAll("#sig-modes button").forEach((b) => b.classList.toggle("active", b.dataset.tab === m));
    dlg.querySelectorAll(".tab").forEach((el) => el.classList.toggle("hidden", el.dataset.tab !== m));
    if (m === "draw") requestAnimationFrame(fitPad);
    if (m === "upload" && !uploadedResult) $("#sig-file").click();
    updateUseBtn();
  }

  // ---- drawing pad
  dlg.querySelectorAll("#sig-colors button").forEach((b) =>
    b.addEventListener("click", () => {
      penColor = b.dataset.color;
      dlg.querySelectorAll("#sig-colors button").forEach((x) => x.classList.toggle("active", x === b));
    }));

  /** Match the canvas bitmap to its on-screen size (keeps strokes aligned with the cursor). */
  function fitPad() {
    const dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    if (!r.width) return;
    const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (canvas.width === w && canvas.height === h) return;
    canvas.width = w;
    canvas.height = h;
    clearPad();
  }
  function clearPad() {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    drawn = false;
    canvas.parentElement.classList.remove("has-ink");
    updateUseBtn();
  }

  let pts = null;
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  canvas.addEventListener("pointerdown", (e) => {
    fitPad();
    canvas.setPointerCapture(e.pointerId);
    pts = [pos(e)];
    ctx.strokeStyle = ctx.fillStyle = penColor;
    ctx.lineWidth = parseFloat($("#sig-width").value);
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
    drawn = true;
    canvas.parentElement.classList.add("has-ink");
    updateUseBtn();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!pts) return;
    for (const ce of e.getCoalescedEvents?.() || [e]) {
      pts.push(pos(ce));
      const n = pts.length;
      if (n < 3) continue;
      const [a, b, c] = [pts[n - 3], pts[n - 2], pts[n - 1]];
      ctx.beginPath();
      ctx.moveTo((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
      ctx.quadraticCurveTo(b[0], b[1], (b[0] + c[0]) / 2, (b[1] + c[1]) / 2);
      ctx.stroke();
    }
  });
  const end = () => { pts = null; };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  $("#sig-clear").addEventListener("click", clearPad);

  // ---- upload
  function processUpload() {
    if (!uploadedImg) return;
    const max = 1400;
    const s = Math.min(1, max / Math.max(uploadedImg.width, uploadedImg.height));
    const c = document.createElement("canvas");
    c.width = Math.round(uploadedImg.width * s);
    c.height = Math.round(uploadedImg.height * s);
    c.getContext("2d").drawImage(uploadedImg, 0, 0, c.width, c.height);
    if ($("#sig-removebg").checked) removeWhite(c, parseInt($("#sig-threshold").value, 10));
    uploadedResult = trimCanvas(c, 2);
    $("#sig-preview").src = uploadedResult || "";
    $("#sig-preview-box").classList.toggle("has-img", !!uploadedResult);
    $("#sig-repick").classList.toggle("hidden", !uploadedResult);
    updateUseBtn();
  }
  $("#sig-file").addEventListener("change", (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => { uploadedImg = img; processUpload(); };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
  $("#sig-repick").addEventListener("click", () => $("#sig-file").click());
  $("#sig-removebg").addEventListener("change", processUpload);
  $("#sig-threshold").addEventListener("input", processUpload);

  // ---- saved signatures: one click = place
  function renderSaved() {
    const list = loadSaved();
    const grid = $("#sig-saved");
    $("#sig-saved-section").classList.toggle("hidden", !list.length);
    grid.innerHTML = "";
    list.forEach((url) => {
      const item = document.createElement("div");
      item.className = "saved-item checker";
      item.tabIndex = 0;
      item.dataset.tip = t("Klik untuk menempatkan");
      item.innerHTML = `<img src="${url}" alt="${t("Tanda tangan tersimpan")}" />
        <button type="button" class="del" aria-label="${t("Hapus tanda tangan ini")}">${ICONS.trash}</button>`;
      const pick = () => place(url);
      item.addEventListener("click", pick);
      item.addEventListener("keydown", (e) => { if (e.key === "Enter") pick(); });
      item.querySelector(".del").addEventListener("click", (ev) => {
        ev.stopPropagation();
        storeSaved(loadSaved().filter((u) => u !== url));
        item.style.transition = "opacity .15s, transform .15s";
        item.style.opacity = "0";
        item.style.transform = "scale(.92)";
        setTimeout(renderSaved, 150);
      });
      grid.appendChild(item);
    });
  }

  function place(url) {
    close();
    const img = new Image();
    img.onload = () => onPlace(url, img.width, img.height);
    img.src = url;
  }

  useBtn.addEventListener("click", () => {
    const url = mode === "draw" ? (drawn ? trimCanvas(canvas, 6) : null) : uploadedResult;
    if (!url) return;
    if ($("#sig-remember").checked) storeSaved([url, ...loadSaved().filter((u) => u !== url)]);
    place(url);
  });

  return {
    open() {
      renderSaved();
      dlg.showModal();
      // fresh "create new" area every time
      uploadedImg = null;
      uploadedResult = null;
      $("#sig-preview").removeAttribute("src");
      $("#sig-preview-box").classList.remove("has-img");
      $("#sig-repick").classList.add("hidden");
      mode = "draw";
      dlg.querySelectorAll("#sig-modes button").forEach((b) => b.classList.toggle("active", b.dataset.tab === "draw"));
      dlg.querySelectorAll(".tab").forEach((el) => el.classList.toggle("hidden", el.dataset.tab !== "draw"));
      requestAnimationFrame(() => { canvas.width = 0; fitPad(); });
    },
  };
}
