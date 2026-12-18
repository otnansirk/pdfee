// Dialogs for the "Alat" menu: watermark, page numbers, split, password, images to PDF.
// One <dialog id="tool-dialog"> is filled per use. Each function resolves to the user's
// choices, or null when cancelled.
import { ICONS } from "./icons.js";
import { WM_DEFAULT, PN_DEFAULT, PN_FORMATS, decorItems, measureCss } from "./decor.js";
import { FONTS } from "./fonts.js";
import { removeWhite, trimToCanvas } from "./signature.js";
import { t, tp } from "./i18n.js";

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** t() for a word with two meanings: the dictionary holds it as "<id>|<context>". */
const tc = (id, ctx) => {
  const s = t(`${id}|${ctx}`);
  return s === `${id}|${ctx}` ? id : s;
};
const WM_COLORS = ["#c0262d", "#1a3fb0", "#137a3a", "#5b6273", "#111111"];

/** Show the tool dialog; `setup(body, done)` wires it. Resolves with what done() got. */
function modal({ icon, title, sub = "", body, okLabel, okIcon = "", danger = null, wide = false, foot = "" }, setup) {
  const dlg = $("#tool-dialog");
  dlg.classList.toggle("wide", wide);
  dlg.innerHTML = `
    <form class="tool-wrap" method="dialog">
      <div class="tool-head">
        <div class="tool-icon">${ICONS[icon] || ""}</div>
        <div><h3>${title}</h3>${sub ? `<p class="dlg-sub">${sub}</p>` : ""}</div>
      </div>
      <div class="tool-body">${body}</div>
      <p class="tool-error hidden"></p>
      <div class="dlg-foot">
        ${danger ? `<button type="button" class="ghost danger-text" data-act="danger">${danger}</button>` : ""}
        ${foot}
        <span class="spacer"></span>
        <button type="button" class="ghost" data-act="cancel">${t("Batal")}</button>
        <button type="submit" class="primary" data-act="ok">${okIcon ? ICONS[okIcon] : ""}<span>${okLabel}</span></button>
      </div>
    </form>`;
  return new Promise((resolve) => {
    let result = null;
    const form = $("form", dlg);
    const done = (v) => { result = v; dlg.close(); };
    const error = (msg) => {
      const e = $(".tool-error", dlg);
      e.textContent = msg || "";
      e.classList.toggle("hidden", !msg);
    };
    const api = setup(form, { done, error }) || {};
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const v = api.submit ? api.submit() : true;
      if (v != null) done(v);
    });
    $('[data-act="cancel"]', dlg).onclick = () => dlg.close();
    const d = $('[data-act="danger"]', dlg);
    if (d) d.onclick = () => done("remove");
    dlg.addEventListener("close", () => resolve(result), { once: true });
    dlg.showModal();
    const first = form.querySelector("input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]), select");
    first?.focus();
    // No visible text field to start in: focus the form itself, not the first button (which
    // showModal picks and draws a focus ring around, e.g. the first choice of a seg row).
    if (document.activeElement !== first && !form.querySelector("[autofocus]")) {
      form.tabIndex = -1;
      form.focus();
    }
  });
}

const seg = (name, options, value) => `
  <div class="seg-row" data-seg="${name}">${options.map(([v, label]) => `
    <button type="button" class="${String(v) === String(value) ? "on" : ""}" data-v="${v}">${label}</button>`).join("")}
  </div>`;
function bindSeg(root, name, onPick) {
  const row = $(`[data-seg="${name}"]`, root);
  row.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-v]");
    if (!b) return;
    row.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    onPick(b.dataset.v);
  });
}
const swatches = (name, colors, value) => `
  <div class="tool-swatches" data-sw="${name}">${colors.map((c) => `
    <button type="button" style="--c:${c}" class="${c === value ? "on" : ""}" data-c="${c}" aria-label="${c}"></button>`).join("")}
  </div>`;
function bindSwatches(root, name, onPick) {
  const row = $(`[data-sw="${name}"]`, root);
  row.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-c]");
    if (!b) return;
    row.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    onPick(b.dataset.c);
  });
}

/** Mini page preview with the decorations drawn like on the real page. */
function drawPreview(box, cfg, images, page = { W: 595, H: 842 }) {
  const k = box.clientWidth / page.W;
  box.style.height = `${page.H * k}px`;
  const layer = box.querySelector(".pv-layer");
  layer.innerHTML = "";
  const css = FONTS.Helvetica.css;
  const items = decorItems(cfg, { W: page.W, H: page.H, index: 1, total: 8 }, (s, z, b) => measureCss(s, z, b, css));
  for (const it of items) {
    const el = document.createElement(it.type === "image" ? "img" : "div");
    Object.assign(el.style, {
      left: `${it.x * k}px`, top: `${it.y * k}px`, width: `${it.w * k}px`, height: `${it.h * k}px`,
      opacity: it.opacity, transform: it.angle ? `rotate(${it.angle}deg)` : "",
    });
    if (it.type === "image") el.src = images[it.img];
    else {
      el.textContent = it.str;
      Object.assign(el.style, { color: it.color, font: `${it.bold ? "bold " : ""}${it.size * k}px/${1.2} ${css}` });
    }
    layer.appendChild(el);
  }
}
const previewHtml = `<div class="pv-page"><div class="pv-lines"><i></i><i></i><i></i><i></i><i></i><i></i><i style="width:40%"></i></div><div class="pv-layer"></div></div>`;

// ---------------------------------------------------------------------------
// Watermark
// ---------------------------------------------------------------------------
/**
 * @param {object|null} current S.watermark
 * @param {{images: object, pickImage: () => Promise<{id, ratio}|null>}} env
 * @returns {Promise<object|"remove"|null>}
 */
export function watermarkDialog(current, env) {
  const cfg = { ...WM_DEFAULT, text: t(WM_DEFAULT.text), ...(current || {}) };
  const body = `
    <div class="tool-grid">
      <div class="tool-fields">
        ${seg("kind", [["text", t("Teks")], ["image", t("Gambar / logo")]], cfg.kind)}
        <div class="wm-text ${cfg.kind === "text" ? "" : "hidden"}">
          <label class="fld-l">${t("Teks")}
            <input name="text" maxlength="60" value="${esc(cfg.text)}" placeholder="${esc(t("mis. RAHASIA, DRAFT, SALINAN"))}" />
          </label>
          <div class="chips" data-chips>${["RAHASIA", "DRAFT", "SALINAN", "CONTOH", "JANGAN DISEBAR"].map((w) => `<button type="button">${esc(t(w))}</button>`).join("")}</div>
          <div class="fld-l">${t("Warna")} ${swatches("color", WM_COLORS, cfg.color)}</div>
          <label class="fld-l">${t("Ukuran huruf")} <span class="val" data-val="size"></span>
            <input name="size" type="range" min="16" max="160" step="2" value="${cfg.size}" />
          </label>
        </div>
        <div class="wm-image ${cfg.kind === "image" ? "" : "hidden"}">
          <button type="button" class="ghost" data-pick>${ICONS.upload}<span>${cfg.img ? t("Ganti gambar…") : t("Pilih gambar…")}</span></button>
          <label class="fld-l">${t("Lebar")} <span class="val" data-val="imgWidth"></span>
            <input name="imgWidth" type="range" min="0.1" max="1" step="0.05" value="${cfg.imgWidth}" />
          </label>
        </div>
        <label class="fld-l">${t("Transparansi")} <span class="val" data-val="opacity"></span>
          <input name="opacity" type="range" min="0.05" max="1" step="0.05" value="${cfg.opacity}" />
        </label>
        <div class="fld-l">${t("Posisi")} ${seg("layout", [["center", t("Tengah")], ["tile", t("Berulang")]], cfg.layout)}</div>
        <div class="fld-l">${t("Kemiringan")} ${seg("angle", [[-45, t("Diagonal")], [0, t("Datar")], [45, t("Diagonal turun")]], cfg.angle)}</div>
      </div>
      <div class="tool-preview">${previewHtml}<p class="dlg-sub">${t("Pratinjau · berlaku untuk semua halaman")}</p></div>
    </div>`;
  return modal({
    icon: "watermark", title: t("Watermark"), sub: t("Teks atau logo di setiap halaman"),
    body, okLabel: current ? t("Terapkan") : t("Tambahkan"), danger: current ? t("Hapus watermark") : null, wide: true,
  }, (form, { error }) => {
    const pv = $(".pv-page", form);
    const show = () => {
      $('[data-val="size"]', form).textContent = `${cfg.size} pt`;
      $('[data-val="opacity"]', form).textContent = `${Math.round((1 - cfg.opacity) * 100)}%`;
      $('[data-val="imgWidth"]', form).textContent = `${Math.round(cfg.imgWidth * 100)}%`;
      drawPreview(pv, { watermark: cfg }, env.images);
    };
    bindSeg(form, "kind", (v) => {
      cfg.kind = v;
      $(".wm-text", form).classList.toggle("hidden", v !== "text");
      $(".wm-image", form).classList.toggle("hidden", v !== "image");
      show();
    });
    bindSeg(form, "layout", (v) => { cfg.layout = v; show(); });
    bindSeg(form, "angle", (v) => { cfg.angle = +v; show(); });
    bindSwatches(form, "color", (c) => { cfg.color = c; show(); });
    form.addEventListener("input", (e) => {
      const n = e.target.name;
      if (n === "text") cfg.text = e.target.value;
      else if (n) cfg[n] = +e.target.value;
      show();
    });
    $("[data-chips]", form).addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      cfg.text = b.textContent;
      form.elements.text.value = cfg.text;
      show();
    });
    $("[data-pick]", form).addEventListener("click", async () => {
      const img = await env.pickImage();
      if (!img) return;
      cfg.img = img.id;
      cfg.imgRatio = img.ratio;
      $("[data-pick] span", form).textContent = t("Ganti gambar…");
      error("");
      show();
    });
    requestAnimationFrame(show);
    return {
      submit() {
        if (cfg.kind === "text" && !cfg.text.trim()) { error(t("Isi teks watermark dulu.")); return null; }
        if (cfg.kind === "image" && !cfg.img) { error(t("Pilih gambar atau logo dulu.")); return null; }
        return { ...cfg, text: cfg.text.trim() };
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Page numbers
// ---------------------------------------------------------------------------
export function pageNumberDialog(current, total) {
  const cfg = { ...PN_DEFAULT, ...(current || {}) };
  const posBtns = ["tl", "tc", "tr", "bl", "bc", "br"].map((p) => `
    <button type="button" data-pos="${p}" class="${p === cfg.pos ? "on" : ""}" aria-label="${p}"><i></i></button>`).join("");
  const body = `
    <div class="tool-grid">
      <div class="tool-fields">
        <div class="fld-l">${t("Posisi")}
          <div class="pos-grid">${posBtns}</div>
        </div>
        <label class="fld-l">${t("Format")}
          <select name="format">${Object.entries(PN_FORMATS).map(([k, f]) => `<option value="${k}" ${k === cfg.format ? "selected" : ""}>${esc(f.label)}</option>`).join("")}</select>
        </label>
        <div class="row2">
          <label class="fld-l">${t("Mulai di halaman")}
            <input name="from" type="number" min="1" max="${total}" value="${cfg.from}" />
          </label>
          <label class="fld-l">${t("Nomor pertama")}
            <input name="start" type="number" min="0" max="9999" value="${cfg.start}" />
          </label>
        </div>
        <p class="dlg-sub hint-line">${t("Contoh: halaman sampul tidak diberi nomor → mulai di halaman 2, nomor pertama 1.")}</p>
        <label class="fld-l">${t("Ukuran huruf")} <span class="val" data-val="size"></span>
          <input name="size" type="range" min="7" max="20" step="1" value="${cfg.size}" />
        </label>
      </div>
      <div class="tool-preview">${previewHtml}<p class="dlg-sub">${t("Pratinjau halaman 2")}</p></div>
    </div>`;
  return modal({
    icon: "hash", title: t("Nomor halaman"), sub: tp(total, "{n} halaman"),
    body, okLabel: current ? t("Terapkan") : t("Tambahkan"), danger: current ? t("Hapus nomor") : null, wide: true,
  }, (form, { error }) => {
    const pv = $(".pv-page", form);
    const show = () => {
      $('[data-val="size"]', form).textContent = `${cfg.size} pt`;
      drawPreview(pv, { pageNumbers: { ...cfg, from: Math.min(cfg.from, 2) } }, {});
    };
    $(".pos-grid", form).addEventListener("click", (e) => {
      const b = e.target.closest("[data-pos]");
      if (!b) return;
      cfg.pos = b.dataset.pos;
      form.querySelectorAll("[data-pos]").forEach((x) => x.classList.toggle("on", x === b));
      show();
    });
    form.addEventListener("input", (e) => {
      const n = e.target.name;
      if (n === "format") cfg.format = e.target.value;
      else if (n) cfg[n] = +e.target.value;
      show();
    });
    requestAnimationFrame(show);
    return {
      submit() {
        if (!(cfg.from >= 1 && cfg.from <= total)) { error(t("\"Mulai di halaman\" harus antara 1 dan {total}.", { total })); return null; }
        if (!(cfg.start >= 0)) { error(t("Nomor pertama tidak valid.")); return null; }
        return { ...cfg, from: Math.round(cfg.from), start: Math.round(cfg.start) };
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Split
// ---------------------------------------------------------------------------
/** "1-3, 5, 7-9" → [[1,3],[5,5],[7,9]] (1-based, inclusive); throws a readable message. */
export function parseRanges(text, total) {
  const parts = text.split(/[,;\s]+/).filter(Boolean);
  if (!parts.length) throw new Error(t("Isi rentang halaman, mis. 1-3, 4-8."));
  return parts.map((p) => {
    const m = p.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) throw new Error(t("\"{p}\" bukan rentang yang valid. Contoh: 1-3, 5, 7-9", { p }));
    const a = +m[1], b = m[2] ? +m[2] : a;
    if (a < 1 || b > total || a > b) throw new Error(t("Rentang \"{p}\" di luar halaman 1–{total}.", { p, total }));
    return [a, b];
  });
}

export function splitDialog(total) {
  const st = { mode: total > 1 ? "each" : "ranges", n: 2, ranges: total > 3 ? `1-${Math.ceil(total / 2)}, ${Math.ceil(total / 2) + 1}-${total}` : "1" };
  const body = `
    <div class="tool-fields">
      ${seg("mode", [["each", t("Per halaman")], ["every", t("Setiap N halaman")], ["ranges", t("Rentang sendiri")]], st.mode)}
      <label class="fld-l mode-every hidden">${t("Jumlah halaman per file")}
        <input name="n" type="number" min="1" max="${total}" value="${st.n}" />
      </label>
      <label class="fld-l mode-ranges hidden">${t("Rentang halaman")}
        <input name="ranges" value="${st.ranges}" placeholder="${esc(t("mis. 1-3, 4-8, 9"))}" />
      </label>
      <div class="split-summary"></div>
    </div>`;
  return modal({
    icon: "split", title: t("Pisah PDF"), sub: tp(total, "{n} halaman · tiap bagian disimpan sebagai file sendiri"),
    body, okLabel: esc(t("Pilih folder & simpan…")), okIcon: "save",
  }, (form, { error }) => {
    const compute = () => {
      if (st.mode === "each") return Array.from({ length: total }, (_, i) => [i + 1, i + 1]);
      if (st.mode === "every") {
        const n = Math.max(1, Math.floor(st.n) || 1);
        const out = [];
        for (let a = 1; a <= total; a += n) out.push([a, Math.min(total, a + n - 1)]);
        return out;
      }
      return parseRanges(st.ranges, total);
    };
    const show = () => {
      form.querySelector(".mode-every").classList.toggle("hidden", st.mode !== "every");
      form.querySelector(".mode-ranges").classList.toggle("hidden", st.mode !== "ranges");
      const box = form.querySelector(".split-summary");
      try {
        const r = compute();
        error("");
        const shown = r.slice(0, 8).map(([a, b]) => `<span>${a === b ? t("hal. {a}", { a }) : t("hal. {a}–{b}", { a, b })}</span>`).join("");
        box.innerHTML = `<b>${tp(r.length, "{n} file")}</b>${shown}${r.length > 8 ? `<span>${t("+{n} lagi", { n: r.length - 8 })}</span>` : ""}`;
      } catch {
        box.innerHTML = ""; // the error is shown when the user submits
      }
    };
    bindSeg(form, "mode", (v) => { st.mode = v; show(); });
    form.addEventListener("input", (e) => {
      if (e.target.name === "n") st.n = +e.target.value;
      if (e.target.name === "ranges") st.ranges = e.target.value;
      show();
    });
    show();
    return {
      submit() {
        try {
          return compute();
        } catch (e) {
          error(e.message);
          return null;
        }
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Save as images: one picture per page
// ---------------------------------------------------------------------------
/** Pages (1-based, ascending, no repeats), format and resolution for "Simpan sebagai gambar". */
export function exportImagesDialog(total, current) {
  const st = { which: total > 1 ? "all" : "current", ranges: total > 1 ? `1-${total}` : "1", format: "jpg", dpi: 150 };
  const body = `
    <div class="tool-fields">
      <div class="fld-l">${t("Halaman")}
        ${seg("which", [["current", t("Halaman ini ({n})", { n: current })], ["all", t("Semua")], ["ranges", t("Pilih")]], st.which)}
      </div>
      <label class="fld-l which-ranges hidden">${t("Nomor halaman")}
        <input name="ranges" value="${st.ranges}" placeholder="${esc(t("mis. 1-3, 5"))}" />
      </label>
      <div class="fld-l">${t("Format")}
        ${seg("format", [["jpg", t("JPG · file kecil")], ["png", t("PNG · paling tajam")]], st.format)}
      </div>
      <div class="fld-l">${t("Kualitas")}
        ${seg("dpi", [[150, t("Standar")], [300, t("Tinggi")]], st.dpi)}
      </div>
      <div class="split-summary"></div>
    </div>`;
  return modal({
    icon: "image", title: t("Simpan sebagai gambar"), sub: tp(total, "{n} halaman · tiap halaman jadi satu file gambar"),
    body, okLabel: t("Simpan…"), okIcon: "save",
  }, (form, { error }) => {
    const compute = () => {
      if (st.which === "current") return [current];
      if (st.which === "all") return Array.from({ length: total }, (_, i) => i + 1);
      const set = new Set();
      for (const [a, b] of parseRanges(st.ranges, total)) for (let n = a; n <= b; n++) set.add(n);
      return [...set].sort((x, y) => x - y);
    };
    const show = () => {
      form.querySelector(".which-ranges").classList.toggle("hidden", st.which !== "ranges");
      const box = form.querySelector(".split-summary");
      try {
        const n = compute().length;
        error("");
        box.innerHTML = `<b>${tp(n, "{n} file {fmt}", { fmt: st.format.toUpperCase() })}</b>`;
      } catch {
        box.innerHTML = ""; // the error is shown when the user submits
      }
    };
    bindSeg(form, "which", (v) => { st.which = v; show(); });
    bindSeg(form, "format", (v) => { st.format = v; show(); });
    bindSeg(form, "dpi", (v) => { st.dpi = +v; });
    form.addEventListener("input", (e) => {
      if (e.target.name === "ranges") { st.ranges = e.target.value; show(); }
    });
    show();
    return {
      submit() {
        try {
          return { pages: compute(), format: st.format, dpi: st.dpi };
        } catch (e) {
          error(e.message);
          return null;
        }
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Password
// ---------------------------------------------------------------------------
const CREDITS = [
  ["pdf.js", "Mozilla", "Apache-2.0"],
  ["pdf-lib", "Andrew Dillon", "MIT"],
  ["fontkit", "Devon Govett {etal}", "MIT"],
  ["lopdf", "J-F-Liu {etal}", "MIT"],
  ["image (Rust)", "PistonDevelopers", "MIT / Apache-2.0"],
  ["Tauri", "Tauri Programme", "MIT / Apache-2.0"],
  ["drag", "CrabNebula", "MIT / Apache-2.0"],
  ["tauri-plugin-sharekit", "Choochmeque", "MIT"],
  ["clipboard-rs", "ChurchTao", "MIT"],
  ["DejaVu fonts", "DejaVu team", "Bitstream Vera / Public domain"],
  ["Open Sans, Crimson Text, Kalam", "Open Sans & Crimson Text Project Authors, Indian Type Foundry", "OFL-1.1"],
  ["ONNX Runtime", "Microsoft", "MIT"],
  ["MODNet ({pasfoto})", "Zhanghan Ke {etal}", "Apache-2.0"],
  ["YuNet ({pasfoto})", "Shiqi Yu {etal}", "MIT"],
];

/**
 * "Tentang PDFee": version, privacy promise, license, update check and the libraries we ship.
 * env.checkUpdate() → { latest: "1.5.0", newer: bool } (asks GitHub, only when the button is clicked);
 * env.openDownload() opens the download page in the browser.
 */
export function aboutDialog(version, env = {}) {
  const parts = () => ({
    sub: t("Versi {v}", { v: version }),
    ok: t("Tutup"),
    body: `
      <p class="about-lead">${t("Edit PDF sepenuhnya di komputer ini. Tidak ada dokumen yang dikirim ke server mana pun.")}</p>
      <p class="about-meta">${t("Perangkat lunak bebas, lisensi {license}.", { license: "<b>GPL-3.0-or-later</b>" })}<br>
        ${t("Kode sumber:")} <code>github.com/otnansirk/pdfee</code></p>
      <div class="about-update">
        <button type="button" class="ghost" data-update data-tip="${t("Hanya memeriksa nomor versi terbaru di GitHub. Dokumen tidak pernah dikirim.")}"><i class="ico">${ICONS.rotr}</i><span>${t("Cek update")}</span></button>
        <span class="about-upd-msg"></span>
      </div>
      <h4 class="about-h">${t("Dibangun dengan")}</h4>
      <table class="about-credits">${CREDITS.map(([n, a, l]) => {
        const fill = (x) => x.replace("{etal}", t("dkk.")).replace("{pasfoto}", t("pas foto"));
        return `
        <tr><td><b>${fill(n)}</b><span>${fill(a)}</span></td><td>${l}</td></tr>`;
      }).join("")}
      </table>`,
  });
  const p = parts();
  return modal({ icon: "logo", title: "PDFee — PDF Easy Editor", sub: p.sub, okLabel: p.ok, body: p.body }, (form) => {
    form.querySelector('[data-act="cancel"]').style.display = "none";
    const btn = form.querySelector("[data-update]"), msg = form.querySelector(".about-upd-msg");
    let found = null;
    btn.onclick = async () => {
      if (found) return env.openDownload?.();
      btn.disabled = true;
      msg.className = "about-upd-msg";
      msg.textContent = t("Memeriksa…");
      try {
        const r = await env.checkUpdate();
        if (r.newer) {
          found = r.latest;
          msg.classList.add("new");
          msg.textContent = t("Versi {v} tersedia.", { v: r.latest });
          btn.querySelector("span").textContent = t("Unduh");
          btn.querySelector(".ico").innerHTML = ICONS.save;
          btn.classList.replace("ghost", "primary");
        } else {
          msg.textContent = t("Anda sudah memakai versi terbaru.");
        }
      } catch {
        msg.classList.add("err");
        msg.textContent = t("Tidak bisa memeriksa. Pastikan terhubung ke internet.");
      }
      btn.disabled = false;
    };
  });
}

// ---------------------------------------------------------------------------
// Custom stamp (Stempel custom): upload the office's stamp once, reuse it
// ---------------------------------------------------------------------------
const INKS = [["", "Asli"], ["#1f4fb8", "Biru"], ["#5b2c9e", "Ungu"], ["#c0262d", "Merah"], ["#1b1f2a", "Hitam"]]; // labels go through t()

/** Paint every pixel in the ink color; how dark it was decides how much ink there is. */
function recolor(canvas, hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const ctx = canvas.getContext("2d");
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    d[i + 3] = Math.round(d[i + 3] * Math.min(1, ((255 - lum) / 255) * 1.8));
    d[i] = r; d[i + 1] = g; d[i + 2] = b;
  }
  ctx.putImageData(img, 0, 0);
}

/** The uploaded picture → a clean stamp canvas (or null if nothing is left). */
function processStamp(src, cfg) {
  const c = document.createElement("canvas");
  c.width = src.width;
  c.height = src.height;
  c.getContext("2d").drawImage(src, 0, 0);
  if (cfg.removeBg) removeWhite(c, cfg.threshold);
  if (cfg.ink) recolor(c, cfg.ink);
  return trimToCanvas(c, 2);
}

/**
 * The "Stempel custom" dialog, laid out like the signature dialog: saved stamps on top
 * (click = place, trash = delete), a new upload below.
 * @param {{saved: {id, url, opacity}[], max: number, pickImage: () => Promise<{canvas}|null>,
 *          remove: (id: string) => Promise<boolean>}} env
 * @returns {Promise<{saved: object} | {url, w, h, opacity, remember: boolean} | null>}
 */
export function customStampDialog(env) {
  let src = null;
  const cfg = { removeBg: true, threshold: 200, ink: "", opacity: 0.85 };
  const savedHtml = () => env.saved.map((st) => `
    <div class="saved-item checker" tabindex="0" data-own="${st.id}" data-tip="${esc(t("Klik untuk menempatkan"))}">
      <img src="${st.url}" alt="${esc(t("Stempel tersimpan"))}" style="opacity:${st.opacity}" />
      <button type="button" class="del" data-del="${st.id}" aria-label="${esc(t("Hapus stempel ini"))}">${ICONS.trash}</button>
    </div>`).join("");
  const body = `
    <section class="sig-section" data-saved-sec>
      <div class="sec-title">${t("Tersimpan")} <span>${t("Klik untuk langsung menempatkan")}</span></div>
      <div class="saved-grid" data-saved>${savedHtml()}</div>
    </section>
    <section class="sig-section stamp-new">
      <div class="sec-title">${t("Upload baru")}</div>
      <div class="tool-grid">
        <div class="tool-fields">
          <label class="chk"><input name="removeBg" type="checkbox" checked /> ${t("Hapus latar putih / kertas")}</label>
          <label class="fld-l" data-thr>${t("Sensitivitas")} <span class="val" data-val="threshold"></span>
            <input name="threshold" type="range" min="120" max="250" value="${cfg.threshold}" />
          </label>
          <div class="fld-l">${t("Warna tinta")} ${seg("ink", INKS.map(([v, l]) => [v, v ? `<i class="ink-dot" style="--c:${v}"></i>${t(l)}` : t(l)]), cfg.ink)}</div>
          <label class="fld-l">${t("Ketebalan tinta")} <span class="val" data-val="opacity"></span>
            <input name="opacity" type="range" min="0.3" max="1" step="0.05" value="${cfg.opacity}" />
          </label>
          <button type="button" class="ghost hidden" data-pick data-repick>${ICONS.upload}<span>${t("Ganti foto")}</span></button>
        </div>
        <div class="tool-preview">
          <button type="button" class="stamp-pv empty" data-pick autofocus aria-label="${esc(t("Pilih foto stempel"))}">
            <span class="pv-lines"><i></i><i></i><i style="width:55%"></i><i></i><i style="width:70%"></i></span>
            <img alt="" />
            <span class="stamp-pv-hint">${ICONS.upload}<span>${t("Klik untuk memilih foto / scan stempel (PNG, JPG)")}</span></span>
          </button>
          <p class="dlg-sub">${t("Pratinjau di atas kertas")}</p>
        </div>
      </div>
    </section>`;
  return modal({
    icon: "stamp", title: t("Stempel Custom"), sub: t("Pilih yang tersimpan, atau upload stempel kantor Anda."),
    body, okLabel: t("Tempatkan"), okIcon: "stamp", wide: true,
    foot: `<label class="chk"><input id="stamp-remember" type="checkbox" checked /> ${t("Simpan untuk dipakai lagi")}</label>`,
  }, (form, { done, error }) => {
    const dlg = form.closest("dialog");
    const pvBox = $(".stamp-pv", form);
    const pv = $(".stamp-pv img", form);
    const ok = $('[data-act="ok"]', dlg);
    let out = null;
    const syncSaved = () => {
      $("[data-saved-sec]", form).classList.toggle("hidden", !env.saved.length);
      $(".stamp-new", form).classList.toggle("first", !env.saved.length);
    };
    const show = () => {
      $('[data-val="threshold"]', form).textContent = cfg.threshold;
      $('[data-val="opacity"]', form).textContent = `${Math.round(cfg.opacity * 100)}%`;
      $("[data-thr]", form).classList.toggle("hidden", !cfg.removeBg);
      out = src ? processStamp(src, cfg) : null;
      pvBox.classList.toggle("empty", !src);
      $("[data-repick]", form).classList.toggle("hidden", !src);
      if (out) pv.src = out.toDataURL("image/png"); else pv.removeAttribute("src");
      pv.style.opacity = cfg.opacity;
      ok.disabled = !out;
      error(src && !out ? t("Gambar jadi kosong. Turunkan sensitivitas atau matikan “Hapus latar”.") : "");
    };
    bindSeg(form, "ink", (v) => { cfg.ink = v; show(); });
    form.addEventListener("input", (e) => {
      const n = e.target.name;
      if (n === "removeBg") cfg.removeBg = e.target.checked;
      else if (n === "threshold" || n === "opacity") cfg[n] = +e.target.value;
      else return;
      show();
    });
    form.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", async () => {
      const p = await env.pickImage();
      if (!p) return;
      src = p.canvas;
      show();
    }));
    // saved stamps: one click = place, trash = delete (like saved signatures)
    const grid = $("[data-saved]", form);
    grid.addEventListener("click", async (e) => {
      const del = e.target.closest("[data-del]");
      const item = e.target.closest("[data-own]");
      if (!item) return;
      if (!del) return done({ saved: env.saved.find((x) => x.id === item.dataset.own) });
      e.stopPropagation();
      if (!(await env.remove(del.dataset.del))) return;
      item.style.transition = "opacity .15s, transform .15s";
      item.style.opacity = "0";
      item.style.transform = "scale(.92)";
      setTimeout(() => { grid.innerHTML = savedHtml(); syncSaved(); }, 150);
    });
    grid.addEventListener("keydown", (e) => {
      const item = e.target.closest("[data-own]");
      if (item && e.key === "Enter") done({ saved: env.saved.find((x) => x.id === item.dataset.own) });
    });
    syncSaved();
    show();
    return {
      submit() {
        if (!out) { error(src ? t("Gambar jadi kosong. Turunkan sensitivitas atau matikan “Hapus latar”.") : t("Pilih foto stempel dulu.")); return null; }
        const remember = $("#stamp-remember", dlg).checked;
        if (remember && env.saved.length >= env.max) {
          error(t("Sudah ada {max} stempel tersimpan. Hapus salah satu, atau hilangkan centang “Simpan untuk dipakai lagi”.", { max: env.max }));
          return null;
        }
        return { url: out.toDataURL("image/png"), w: out.width, h: out.height, opacity: cfg.opacity, remember };
      },
    };
  });
}

export function protectDialog() {
  const body = `
    <div class="tool-fields">
      <label class="fld-l">Password
        <span class="pw-field"><input name="pw" type="password" autocomplete="new-password" placeholder="${esc(t("Minimal 4 karakter"))}" />
          <button type="button" class="icon-btn sm" data-eye aria-label="${esc(t("Tampilkan password"))}">${ICONS.eye}</button></span>
      </label>
      <label class="fld-l">${t("Ulangi password")}
        <input name="pw2" type="password" autocomplete="new-password" />
      </label>
      <div class="pw-meter"><i></i></div>
      <div class="fld-l">${t("Penerima boleh")}
        <label class="chk"><input name="print" type="checkbox" checked /> ${t("Mencetak")}</label>
        <label class="chk"><input name="copy" type="checkbox" checked /> ${t("Menyalin teks")}</label>
      </div>
      <p class="dlg-sub hint-line">${t("Simpan password ini baik-baik: file tidak bisa dibuka tanpanya, dan tidak ada cara memulihkannya.")}</p>
    </div>`;
  return modal({
    icon: "lock", title: t("Simpan dengan password"), sub: t("Salinan PDF yang hanya bisa dibuka dengan password"),
    body, okLabel: t("Simpan…"), okIcon: "save",
  }, (form, { error }) => {
    const pw = form.elements.pw, pw2 = form.elements.pw2;
    $("[data-eye]", form).onclick = () => {
      const t = pw.type === "password" ? "text" : "password";
      pw.type = t;
      pw2.type = t;
    };
    form.addEventListener("input", () => {
      const v = pw.value;
      const score = (v.length >= 8) + (v.length >= 12) + (/[A-Z]/.test(v) && /[a-z]/.test(v)) + /\d/.test(v) + /[^A-Za-z0-9]/.test(v);
      const m = $(".pw-meter", form);
      m.dataset.level = !v ? "" : score <= 1 ? "weak" : score <= 3 ? "ok" : "strong";
      m.dataset.label = !v ? "" : score <= 1 ? t("Lemah") : score <= 3 ? t("Cukup") : t("Kuat");
      error("");
    });
    return {
      submit() {
        if (pw.value.length < 4) { error(t("Password minimal 4 karakter.")); return null; }
        if (pw.value !== pw2.value) { error(t("Password tidak sama.")); return null; }
        return { password: pw.value, print: form.elements.print.checked, copy: form.elements.copy.checked };
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Images to PDF
// ---------------------------------------------------------------------------
export function imagesDialog(count, hasDoc, okLabel = t("Buat PDF")) {
  const st = { size: "a4", margin: "small", target: hasDoc ? "append" : "new" };
  const body = `
    <div class="tool-fields">
      <div class="fld-l">${t("Ukuran halaman")} ${seg("size", [["a4", "A4"], ["letter", "Letter"], ["fit", t("Sesuai gambar")]], st.size)}</div>
      <div class="fld-l">${t("Margin")} ${seg("margin", [["none", t("Tanpa")], ["small", t("Kecil")], ["big", tc("Lebar", "margin")]], st.margin)}</div>
      ${hasDoc ? `<div class="fld-l">${t("Tambahkan ke")} ${seg("target", [["append", t("Dokumen ini (di akhir)")], ["new", t("Dokumen baru")]], st.target)}</div>` : ""}
      <p class="dlg-sub hint-line">${t("Orientasi tiap halaman (tegak/mendatar) mengikuti gambarnya. Foto dari HP diputar otomatis.")}</p>
    </div>`;
  return modal({
    icon: "image", title: t("Gambar ke PDF"), sub: tp(count, "{n} gambar · satu gambar per halaman"),
    body, okLabel,
  }, (form) => {
    bindSeg(form, "size", (v) => (st.size = v));
    bindSeg(form, "margin", (v) => (st.margin = v));
    if (hasDoc) bindSeg(form, "target", (v) => (st.target = v));
    return { submit: () => ({ ...st }) };
  });
}

// Shared with the "Buat pas foto" dialog (pasfoto.js).
export { modal, seg, bindSeg, swatches, bindSwatches };
