// "Buat pas foto": turn a selfie (often sent as a PDF) into a tidy ID photo, fully offline.
//   1. find the face (YuNet) and level the eyes;
//   2. frame head and shoulders at 3:4 (or 2:3);
//   3. separate the person from the background (MODNet) once per photo, clean the edges;
//   4. any background colour, brightness, size, position and rotation are then instant.
// The models run in a worker (pasfoto-worker.js); this file does the pictures and the dialog.
import { modal, seg, bindSeg, swatches, bindSwatches } from "./tools.js";
import { t } from "./i18n.js";

/** Pas foto sizes in cm (width x height); "custom" uses the cm the user types. */
const PAS_SIZES = { "2x3": [2, 3], "3x3": [3, 3], "3x4": [3, 4], "4x6": [4, 6] };
const DPI = 300;
const pasPixels = ([w, h]) => [Math.round((w / 2.54) * DPI), Math.round((h / 2.54) * DPI)];
const cmLabel = ([w, h]) => `${String(w).replace(".", ",")}×${String(h).replace(".", ",")}`;

const BG_COLORS = ["#d11a2a", "#1c64c4", "#ffffff"]; // merah, biru, putih
const MAX_REGION = 1400; // px: the area around the person that gets separated
const canvasOf = (w, h) => Object.assign(document.createElement("canvas"), { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) });

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------
let worker = null, seq = 0;
const waiting = new Map();

function call(op, payload = {}, transfer = []) {
  if (!worker) {
    worker = new Worker(new URL("./pasfoto-worker.js", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }) => {
      const w = waiting.get(data.id);
      if (!w) return;
      waiting.delete(data.id);
      data.ok ? w.resolve(data.res) : w.reject(new Error(data.error));
    };
    worker.onerror = (e) => {
      for (const w of waiting.values()) w.reject(new Error(e.message || t("worker gagal dimuat")));
      waiting.clear();
      worker = null;
    };
  }
  const id = ++seq;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, op, ...payload }, transfer);
  });
}

// ---------------------------------------------------------------------------
// 1. Face: YuNet 2023mar, 640x640, BGR 0..255
// ---------------------------------------------------------------------------
/** Faces in `src` (or in its part `rect`), in `src` coordinates. */
async function findFaces(src, rect = { x: 0, y: 0, w: src.width, h: src.height }) {
  const S = 640;
  const k = Math.min(S / rect.w, S / rect.h);
  const c = canvasOf(S, S), g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(src, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w * k, rect.h * k); // top-left, rest black
  const px = g.getImageData(0, 0, S, S).data;
  const input = new Float32Array(3 * S * S);
  for (let i = 0; i < S * S; i++) { input[i] = px[i * 4 + 2]; input[S * S + i] = px[i * 4 + 1]; input[2 * S * S + i] = px[i * 4]; }
  const out = await call("face", { input }, [input.buffer]);
  const faces = [];
  for (const st of [8, 16, 32]) {
    const cls = out[`cls_${st}`], obj = out[`obj_${st}`], box = out[`bbox_${st}`], kps = out[`kps_${st}`];
    const cols = S / st;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
      if (score < 0.6) continue;
      const col = i % cols, row = Math.floor(i / cols);
      const cx = (col + box[i * 4]) * st, cy = (row + box[i * 4 + 1]) * st;
      const w = Math.exp(box[i * 4 + 2]) * st, h = Math.exp(box[i * 4 + 3]) * st;
      const pts = [];
      for (let n = 0; n < 5; n++) pts.push([rect.x + ((kps[i * 10 + 2 * n] + col) * st) / k, rect.y + ((kps[i * 10 + 2 * n + 1] + row) * st) / k]);
      faces.push({ score, x: rect.x + (cx - w / 2) / k, y: rect.y + (cy - h / 2) / k, w: w / k, h: h / k, pts });
    }
  }
  if (!faces.length) return null;
  const best = Math.max(...faces.map((f) => f.score));
  // the biggest confident face: the person in the selfie, not someone far behind
  return faces.filter((f) => f.score > best - 0.15).sort((a, b) => b.w * b.h - a.w * a.h)[0];
}

/**
 * The face (box + right eye, left eye, nose, mouth corners). A photo inside a PDF page is small
 * once the page is shrunk to 640 px, which makes the eye points rough; so look again, closely,
 * at the area around the face found first.
 */
async function detectFace(src) {
  const first = await findFaces(src);
  if (!first) return null;
  const side = Math.max(first.w, first.h) * 3;
  const cx = first.x + first.w / 2, cy = first.y + first.h / 2;
  const x = Math.max(0, cx - side / 2), y = Math.max(0, cy - side / 2);
  const rect = { x, y, w: Math.min(src.width - x, side), h: Math.min(src.height - y, side) };
  if (rect.w >= src.width * 0.8 && rect.h >= src.height * 0.8) return first; // already seen up close
  return (await findFaces(src, rect)) || first;
}

// ---------------------------------------------------------------------------
// 2-3. Analyse a photo: framing + the person without background
// ---------------------------------------------------------------------------
/** Framing that a face suggests: eyes level, head and shoulders, eyes at 44% from the top. */
function autoFrame(src, face) {
  if (!face) {
    const outH = Math.min(src.height, (src.width * 4) / 3);
    return { angle: 0, cx: src.width / 2, cy: src.height / 2 - 0.06 * outH, outH };
  }
  const [e1, e2] = face.pts;
  return { angle: Math.atan2(e2[1] - e1[1], e2[0] - e1[0]), cx: (e1[0] + e2[0]) / 2, cy: (e1[1] + e2[1]) / 2, outH: face.h * 2.5 };
}

/**
 * Everything the dialog needs about one photo. `onStep(text)` reports progress.
 * Returns { src, frame, face, person, region } — person = RGBA canvas of `region` (source coords).
 */
export async function analysePhoto(src, onStep = () => {}) {
  onStep(t("Mencari wajah…"));
  const face = await detectFace(src);
  const frame = autoFrame(src, face);
  // area to separate: generous around the head so moving/rotating stays inside it
  let rx = 0, ry = 0, rw = src.width, rh = src.height;
  if (face) {
    const s = face.h;
    rw = s * 4.4; rh = s * 4.8;
    rx = frame.cx - rw / 2; ry = frame.cy - s * 2.1;
  }
  const x0 = Math.max(0, Math.floor(rx)), y0 = Math.max(0, Math.floor(ry));
  const x1 = Math.min(src.width, Math.ceil(rx + rw)), y1 = Math.min(src.height, Math.ceil(ry + rh));
  const region = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  const k = Math.min(1, MAX_REGION / Math.max(region.w, region.h));
  const RW = Math.max(1, Math.round(region.w * k)), RH = Math.max(1, Math.round(region.h * k));
  const reg = canvasOf(RW, RH), rg = reg.getContext("2d", { willReadFrequently: true });
  rg.imageSmoothingQuality = "high";
  rg.drawImage(src, region.x, region.y, region.w, region.h, 0, 0, RW, RH);

  onStep(t("Memisahkan latar…"));
  // MODNet: longest side 512, both sides multiples of 32, values -1..1
  const m = 512 / Math.max(RW, RH);
  const w = Math.max(32, Math.round((RW * m) / 32) * 32), h = Math.max(32, Math.round((RH * m) / 32) * 32);
  const small = canvasOf(w, h), sg = small.getContext("2d", { willReadFrequently: true });
  sg.drawImage(reg, 0, 0, w, h);
  const px = sg.getImageData(0, 0, w, h).data;
  const input = new Float32Array(3 * w * h);
  for (let i = 0; i < w * h; i++) for (let ch = 0; ch < 3; ch++) input[ch * w * h + i] = px[i * 4 + ch] / 127.5 - 1;
  const matte = await call("matte", { input, w, h }, [input.buffer]);

  onStep(t("Merapikan tepi…"));
  // matte back to the region's size (smooth upscaling by the canvas)
  const mid = sg.createImageData(w, h);
  for (let i = 0; i < w * h; i++) mid.data[i * 4 + 3] = Math.round(Math.min(1, Math.max(0, matte[i])) * 255);
  sg.clearRect(0, 0, w, h);
  sg.putImageData(mid, 0, 0);
  const big = canvasOf(RW, RH), bg = big.getContext("2d", { willReadFrequently: true });
  bg.imageSmoothingQuality = "high";
  bg.drawImage(small, 0, 0, RW, RH);
  const a8 = bg.getImageData(0, 0, RW, RH).data;
  const alpha = new Float32Array(RW * RH);
  for (let i = 0; i < RW * RH; i++) alpha[i] = a8[i * 4 + 3] / 255;
  const rgba = rg.getImageData(0, 0, RW, RH).data;
  const out = await call("refine", { rgba, alpha, w: RW, h: RH }, [rgba.buffer, alpha.buffer]);
  const person = canvasOf(RW, RH);
  person.getContext("2d").putImageData(new ImageData(out, RW, RH), 0, 0);
  return { src, face, frame, person, region };
}

// ---------------------------------------------------------------------------
// 4. Render a pas foto
// ---------------------------------------------------------------------------
/**
 * st: { angle, cx, cy, outH (source px shown as the photo's height), bg ("asli" | "none" = transparent | #rrggbb), bright (-40..40) }.
 * The eyes sit at 44% from the top, horizontally centred.
 */
export function renderPas(a, st, W, H) {
  const layer = canvasOf(W, H), lg = layer.getContext("2d", { willReadFrequently: true });
  lg.imageSmoothingQuality = "high";
  const k = H / st.outH;
  lg.translate(W / 2, 0.44 * H);
  lg.scale(k, k);
  lg.rotate(-st.angle);
  lg.translate(-st.cx, -st.cy);
  if (st.bg === "asli" || !a.person) lg.drawImage(a.src, 0, 0);
  else lg.drawImage(a.person, a.region.x, a.region.y, a.region.w, a.region.h);
  lg.setTransform(1, 0, 0, 1, 0, 0);
  if (st.bright) {
    const id = lg.getImageData(0, 0, W, H), d = id.data, f = 1 + st.bright / 100;
    for (let i = 0; i < d.length; i += 4) { d[i] *= f; d[i + 1] *= f; d[i + 2] *= f; }
    lg.putImageData(id, 0, 0);
  }
  if (st.bg === "none" && a.person) return layer;
  const out = canvasOf(W, H), g = out.getContext("2d");
  g.fillStyle = st.bg === "asli" ? "#ffffff" : st.bg;
  g.fillRect(0, 0, W, H);
  g.drawImage(layer, 0, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------
/**
 * env: { pages: number of PDF pages (0 = no PDF open), current: page shown,
 *        pageThumb(n) → element (the page as in the sidebar, edits included),
 *        renderPage(n) → canvas, pickFile() → canvas (with .fileName) | null }.
 * `initial`: a canvas to start from (no PDF open), else the current page is used.
 * `opts.replace`: the photo is a picture on a page, and the result takes its place ("Terapkan").
 * `opts.look`: the framing and options used last time on this photo, to start from.
 * Resolves to null or { action: "save" | "copy" | "insert" | "replace", cm: [w, h], label, canvas,
 *   look, source } — `source` is the photo used when it isn't `initial` (another one was picked).
 */
export function pasFotoDialog(env, initial = null, opts = {}) {
  const hasPages = env.pages > 0;
  const body = `
    <div class="pf-wrap">
      <div class="pf-left">
        <div class="pf-box">
          <div class="pf-stage">
            <canvas class="pf-preview"></canvas>
            <div class="pf-busy"><span class="mini-spin"></span><span class="pf-step">${t("Memproses foto…")}</span></div>
          </div>
        </div>
        <p class="pf-hint">${t("Seret untuk menggeser · scroll untuk zoom")}</p>
        <label class="fld-l pf-rot">${t("Putar")} <span class="val pf-deg">0°</span>
          <input name="rot" type="range" min="-20" max="20" step="0.5" value="0" />
        </label>
        <button type="button" class="ghost pf-auto" data-auto>${t("Atur otomatis")}</button>
      </div>
      <div class="tool-fields pf-right">
        <div class="fld-l">${t("Sumber")}
          ${hasPages ? seg("src", [["page", t("Dari halaman")], ["file", t("Upload foto")]], initial ? "file" : "page") : ""}
          ${hasPages ? `<div class="pf-pages ${initial ? "hidden" : ""}" data-panel="page"></div>` : ""}
          <button type="button" class="pf-drop ${hasPages && !initial ? "hidden" : ""}" data-panel="file" data-pick>
            <i class="ico">${ICON_UPLOAD}</i>
            <b class="pf-file">${t("Pilih foto atau seret ke sini")}</b>
            <span class="pf-sub">${t("JPG atau PNG")}</span>
            <span class="pf-change"><i class="ico">${ICON_UPLOAD}</i>${t("Ganti foto")}</span>
          </button>
        </div>
        <div class="fld-l">${t("Ukuran (cm)")}
          ${seg("size", [["2x3", "2×3"], ["3x3", "3×3"], ["3x4", "3×4"], ["4x6", "4×6"], ["custom", t("Custom")]], "3x4")}
          <div class="pf-custom-size hidden">
            <input name="cw" type="number" min="1" max="20" step="0.1" value="3.5" aria-label="${t("Lebar (cm)")}" />
            <span>×</span>
            <input name="ch" type="number" min="1" max="20" step="0.1" value="4.5" aria-label="${t("Tinggi (cm)")}" />
            <span class="pf-unit">cm</span>
          </div>
        </div>
        <div class="fld-l">${t("Latar")}
          <div class="pf-bg">
            ${swatches("bg", BG_COLORS, BG_COLORS[0])}
            <label class="pf-custom" data-tip="${t("Warna lain")}"><input type="color" name="bgc" value="#3a7d44" /></label>
            <button type="button" class="pf-none" data-none data-tip="${t("Transparan")}" aria-label="${t("Transparan")}"></button>
            <button type="button" class="ghost pf-asli" data-asli>${t("Asli")}</button>
          </div>
        </div>
        <label class="fld-l">${t("Kecerahan")}
          <input name="bright" type="range" min="-40" max="40" step="1" value="0" />
        </label>
      </div>
    </div>`;
  const foot = `
    <button type="button" class="ghost" data-act="copy" disabled>${t("Salin")}</button>
    ${hasPages ? `<button type="button" class="ghost" data-act="insert" disabled>${t("Sisipkan ke PDF")}</button>` : ""}`;
  return modal({ icon: "portrait", title: t("Buat pas foto"), body, okLabel: opts.replace ? t("Terapkan") : t("Simpan JPG…"), okIcon: opts.replace ? "" : "save", wide: true, foot }, (form, { done, error }) => {
    const $ = (s) => form.querySelector(s);
    const cv = $(".pf-preview"), stage = $(".pf-stage");
    const actions = [...form.querySelectorAll('[data-act="copy"], [data-act="insert"], [data-act="ok"]')];
    let a = null, run = 0, look = opts.look || null, fromInitial = !!initial;
    const st = { angle: 0, cx: 0, cy: 0, outH: 1, bg: BG_COLORS[0], bright: 0, size: "3x4" };

    // custom size: half-typed values ("", "0", "3.") keep the last good size, so the frame doesn't jump while typing
    let lastCustom = [3.5, 4.5];
    const cm = () => {
      if (st.size !== "custom") return PAS_SIZES[st.size];
      const v = (n, i) => {
        const x = Math.round(parseFloat(form.elements[n].value) * 10) / 10;
        return x >= 1 && x <= 20 ? x : lastCustom[i];
      };
      lastCustom = [v("cw", 0), v("ch", 1)];
      return lastCustom;
    };
    // the preview keeps the photo's proportions inside a 210 x 280 px box
    const fitStage = () => {
      const [w, h] = cm();
      const k = Math.min(210 / w, 280 / h);
      stage.style.width = `${Math.round(w * k)}px`;
      stage.style.height = `${Math.round(h * k)}px`;
    };
    // Drawing: at most once per frame, into the same canvas (resizing a canvas blanks it, which
    // WebKitGTK can show for a moment), and the new picture is ready before the old one is replaced.
    let queued = 0;
    const draw = () => {
      queued = 0;
      const dpr = window.devicePixelRatio || 1;
      const W = Math.round(stage.clientWidth * dpr), H = Math.round(stage.clientHeight * dpr);
      if (!W || !H) return;
      const pic = a ? renderPas(a, st, W, H) : null;
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      const g = cv.getContext("2d");
      g.clearRect(0, 0, W, H);
      if (pic) g.drawImage(pic, 0, 0);
    };
    const paint = () => { if (!queued) queued = requestAnimationFrame(draw); };
    const setBusy = (text) => {
      stage.classList.toggle("busy", !!text);
      if (text) $(".pf-step").textContent = text;
      actions.forEach((b) => (b.disabled = !!text || !a));
    };
    const syncRot = () => {
      const deg = Math.round(((st.angle * 180) / Math.PI) * 2) / 2;
      form.elements.rot.value = String(Math.max(-20, Math.min(20, deg)));
      $(".pf-deg").textContent = `${deg}°`;
    };
    const resetFrame = () => { Object.assign(st, a.frame); syncRot(); paint(); };
    // put back the framing and options of last time (controls included)
    const restoreLook = (l) => {
      Object.assign(st, { angle: l.angle, cx: l.cx, cy: l.cy, outH: l.outH });
      syncRot();
      if (l.size === "custom") { form.elements.cw.value = l.cw; form.elements.ch.value = l.ch; }
      form.querySelector(`[data-seg="size"] [data-v="${l.size}"]`)?.click();
      form.elements.bright.value = String(l.bright || 0);
      st.bright = l.bright || 0;
      const sw = form.querySelector(`[data-sw="bg"] button[data-c="${l.bg}"]`);
      if (sw) sw.click();
      else if (l.bg === "asli" || l.bg === "none") form.querySelector(`[data-${l.bg}]`).click();
      else { form.elements.bgc.value = l.bg; pickBg(l.bg); }
      paint();
    };

    async function load(getSrc) {
      const my = ++run;
      error("");
      setBusy(t("Membuka foto…"));
      try {
        const src = await getSrc();
        if (!src) { setBusy(""); return false; }
        const res = await analysePhoto(src, (msg) => my === run && setBusy(msg));
        if (my !== run) return false;
        a = res;
        if (look) restoreLook(look); else resetFrame();
        look = null;
        if (!a.face) error(t("Wajah tidak ditemukan. Atur posisinya dengan menggeser foto."));
      } catch (e) {
        console.error(e);
        if (my === run) error(t("Foto tidak bisa diproses: {e}", { e: e.message || e }));
      }
      if (my === run) setBusy("");
      return true;
    }

    // ---- source: page cards (as they look in the sidebar) or an uploaded photo
    let pickedPage = initial ? 0 : env.current;
    const showPanel = (v) => form.querySelectorAll("[data-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== v));
    if (hasPages) {
      const grid = $(".pf-pages");
      for (let n = 1; n <= env.pages; n++) {
        const card = document.createElement("button");
        card.type = "button";
        card.className = `pf-page${n === pickedPage ? " on" : ""}`;
        card.dataset.page = n;
        card.append(env.pageThumb(n));
        card.insertAdjacentHTML("beforeend", `<span>${n}</span>`);
        grid.append(card);
      }
      grid.addEventListener("click", (e) => {
        const card = e.target.closest(".pf-page");
        if (!card) return;
        pickedPage = +card.dataset.page;
        grid.querySelectorAll(".pf-page").forEach((c) => c.classList.toggle("on", c === card));
        load(() => env.renderPage(pickedPage));
      });
      bindSeg(form, "src", (v) => {
        showPanel(v);
        if (v === "page") requestAnimationFrame(() => fitThumbs(grid));
      });
      requestAnimationFrame(() => {
        fitThumbs(grid);
        grid.querySelector(".pf-page.on")?.scrollIntoView({ block: "nearest" });
      });
    }
    const drop = $(".pf-drop");
    // once there is a photo, the source area shows it; hovering offers to change it
    const showSource = (c) => {
      const k = Math.min(1, 480 / Math.max(c.width, c.height));
      const th = document.createElement("canvas");
      th.width = Math.max(1, Math.round(c.width * k));
      th.height = Math.max(1, Math.round(c.height * k));
      th.getContext("2d").drawImage(c, 0, 0, th.width, th.height);
      th.className = "pf-src";
      drop.querySelector(".pf-src")?.remove();
      drop.prepend(th);
      drop.classList.add("has");
      drop.title = c.fileName || "";
    };
    if (initial) showSource(initial);
    const fromFile = (path) => load(async () => {
      const c = await env.pickFile(path);
      if (c) {
        fromInitial = false;
        showSource(c);
        form.querySelectorAll(".pf-page.on").forEach((x) => x.classList.remove("on"));
      }
      return c;
    });
    drop.onclick = () => fromFile();
    // files dropped on the window while this dialog is open (see onDragDropEvent in main.js)
    drop.addEventListener("pf-file", (e) => {
      if (hasPages) { form.querySelector('[data-seg="src"] [data-v="file"]').click(); }
      fromFile(e.detail);
    });

    // ---- options
    const sizeChanged = () => {
      const was = stage.style.width + stage.style.height;
      fitStage();
      if (stage.style.width + stage.style.height === was) return;
      if (queued) { cancelAnimationFrame(queued); queued = 0; }
      draw();
    };
    bindSeg(form, "size", (v) => {
      st.size = v;
      $(".pf-custom-size").classList.toggle("hidden", v !== "custom");
      sizeChanged();
    });
    form.elements.cw.addEventListener("input", sizeChanged);
    form.elements.ch.addEventListener("input", sizeChanged);
    // leaving a field with a bad value: show the size actually used
    for (const n of ["cw", "ch"]) form.elements[n].addEventListener("change", () => {
      const [w, h] = cm();
      form.elements.cw.value = w; form.elements.ch.value = h;
    });
    const pickBg = (v) => {
      st.bg = v;
      const special = v === "asli" || v === "none";
      $("[data-asli]").classList.toggle("on", v === "asli");
      $("[data-none]").classList.toggle("on", v === "none");
      if (!opts.replace) $('[data-act="ok"] span').textContent = v === "none" ? t("Simpan PNG…") : t("Simpan JPG…");
      if (special || !BG_COLORS.includes(v)) form.querySelectorAll('[data-sw="bg"] button').forEach((b) => b.classList.remove("on"));
      $(".pf-custom").classList.toggle("on", !special && !BG_COLORS.includes(v));
      paint();
    };
    bindSwatches(form, "bg", pickBg);
    form.elements.bgc.addEventListener("input", (e) => pickBg(e.target.value));
    $("[data-asli]").onclick = () => pickBg("asli");
    $("[data-none]").onclick = () => pickBg("none");
    form.elements.bright.addEventListener("input", (e) => { st.bright = +e.target.value; paint(); });
    form.elements.rot.addEventListener("input", (e) => {
      st.angle = (+e.target.value * Math.PI) / 180;
      $(".pf-deg").textContent = `${+e.target.value}°`;
      paint();
    });
    $("[data-auto]").onclick = () => a && resetFrame();

    // ---- move (drag) and zoom (wheel) the photo inside the fixed frame
    let drag = null;
    cv.addEventListener("pointerdown", (e) => {
      if (!a) return;
      cv.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, y: e.clientY };
    });
    cv.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const k = stage.clientHeight / st.outH; // css px per source px
      const dx = (e.clientX - drag.x) / k, dy = (e.clientY - drag.y) / k;
      drag = { x: e.clientX, y: e.clientY };
      const c = Math.cos(st.angle), s = Math.sin(st.angle);
      st.cx -= dx * c - dy * s;
      st.cy -= dx * s + dy * c;
      paint();
    });
    const endDrag = () => (drag = null);
    cv.addEventListener("pointerup", endDrag);
    cv.addEventListener("pointercancel", endDrag);
    cv.addEventListener("wheel", (e) => {
      if (!a) return;
      e.preventDefault();
      st.outH = Math.min(a.src.height * 3, Math.max(20, st.outH * Math.exp(e.deltaY * 0.0015)));
      paint();
    }, { passive: false });

    // ---- results
    const result = (action) => {
      const size = cm();
      const [W, H] = pasPixels(size);
      const transparent = st.bg === "none" && !!a.person;
      const look = { angle: st.angle, cx: st.cx, cy: st.cy, outH: st.outH, bg: st.bg, bright: st.bright, size: st.size, cw: size[0], ch: size[1] };
      return { action, cm: size, label: cmLabel(size), transparent, canvas: renderPas(a, st, W, H), look, source: fromInitial ? null : a.src };
    };
    form.querySelector('[data-act="copy"]').onclick = () => a && done(result("copy"));
    const ins = form.querySelector('[data-act="insert"]');
    if (ins) ins.onclick = () => a && done(result("insert"));

    fitStage();
    requestAnimationFrame(() => {
      paint();
      load(() => (initial ? initial : env.renderPage(env.current)));
    });
    return { submit: () => (a ? result(opts.replace ? "replace" : "save") : null) };
  });
}

/** Page cards hold a copy of the sidebar thumbnail; scale its edits layer to the card's size. */
function fitThumbs(grid) {
  grid.querySelectorAll(".pf-thumb").forEach((t) => {
    const c = t.querySelector("canvas"), ov = t.querySelector(".thumb-ov");
    if (ov && c.offsetWidth) ov.style.transform = `scale(${c.offsetWidth / parseFloat(ov.style.width)})`;
  });
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const ICON_UPLOAD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 21h14"/></svg>';
