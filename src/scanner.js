// "Scan dokumen" dialog: phone photos → straight, clean scans (the picture work is in scan.js).
// Per photo: the paper's corners (found automatically, movable) and a quarter turn; for all photos:
// the look (document, B/W, grey, colour) and how they go into the PDF (one per page, or together).
import { modal, seg, bindSeg } from "./tools.js";
import { ICONS } from "./icons.js";
import { t, tp } from "./i18n.js";
import { detectCorners, fullCorners, renderScan, shrink } from "./scan.js";

const PREVIEW_SRC = 1000; // px: the photo copy the editor and the preview work on (fast)

/** Starting state for one photo: corners found (or the whole photo), not turned; or `preset` ones. */
export function newScanItem(canvas, name = "", preset = null) {
  const prev = shrink(canvas, PREVIEW_SRC);
  if (preset) return { canvas, name, corners: preset.corners.map((p) => p.slice()), found: true, rot: preset.rot || 0, prev };
  const found = detectCorners(canvas);
  return { canvas, name, corners: found || fullCorners(canvas, 0.03), found: !!found, rot: 0, prev };
}

/**
 * env: { hasDoc, pickPhotos() → Promise<{canvas, name}[]> } · items: from newScanItem().
 * With env.edit (one picture already on a page, env.mode its last look): no photo list, no layout.
 * env.insert: the scans go into the open document where the user is (from "Tambah halaman"): no
 * choice of target.
 * env.exportScans(action, { items, mode, layout }): "Salin"/"Simpan" straight from the dialog
 * (action: copy-pdf, copy-image, save-pdf, save-image); the dialog stays open.
 * Resolves to null or { items, mode, layout: "page" | "merge", target: "new" | "append" }.
 */
export function scannerDialog(env, items) {
  const st = { mode: env.mode || "doc", layout: "page", target: env.hasDoc ? "append" : "new", cur: 0 };
  const edit = !!env.edit;
  const body = `
    <div class="sc-wrap">
      <div class="sc-left">
        <div class="sc-stage">
          <canvas class="sc-photo"></canvas>
          <svg class="sc-frame"><path class="sc-shade" fill-rule="evenodd"/><polygon class="sc-line"/></svg>
          ${[0, 1, 2, 3].map((i) => `<div class="sc-h" data-i="${i}"></div>`).join("")}
          <canvas class="sc-loupe hidden" width="120" height="120"></canvas>
          <div class="sc-empty hidden">${t("Tambahkan foto dokumen")}</div>
        </div>
        <div class="sc-tools">
          <button type="button" class="icon-btn" data-rot="-90" data-tip="${t("Putar kiri")}">${ICON.rotl}</button>
          <button type="button" class="icon-btn" data-rot="90" data-tip="${t("Putar kanan")}">${ICON.rotr}</button>
          <span class="sc-sep"></span>
          <button type="button" class="ghost sm" data-auto>${t("Deteksi otomatis")}</button>
          <button type="button" class="ghost sm" data-full>${t("Seluruh foto")}</button>
          <span class="spacer"></span>
          <span class="sc-hint">${t("Geser titik ke pojok kertas")}</span>
        </div>
        <div class="sc-strip ${edit ? "hidden" : ""}"></div>
      </div>
      <div class="tool-fields sc-right">
        <div class="sc-result-box"><canvas class="sc-result"></canvas></div>
        <div class="fld-l">${t("Mode")}
          ${seg("mode", [["doc", t("Dokumen")], ["bw", t("Hitam putih")], ["gray", t("Abu-abu")], ["color", t("Warna asli")]], st.mode)}
        </div>
        ${edit ? "" : `<div class="fld-l">${t("Susunan")}
          ${seg("layout", [["page", t("Satu per halaman")], ["merge", t("Gabung di satu halaman")]], st.layout)}
        </div>`}
        ${env.hasDoc && !edit && !env.insert ? `<div class="fld-l">${t("Tambahkan ke")}
          ${seg("target", [["append", t("Dokumen ini (di akhir)")], ["new", t("Dokumen baru")]], st.target)}</div>` : ""}
      </div>
    </div>`;
  const okLabel = () => (edit ? t("Terapkan") : st.target === "append" ? t("Tambahkan ke PDF") : t("Buat PDF"));
  const quick = !edit && env.exportScans;
  const foot = quick ? `
    <div class="sc-quick">
      <button type="button" class="ghost" data-quick="copy">${ICONS.copy}<span>${t("Salin")}</span>${ICON.down}</button>
      <button type="button" class="ghost" data-quick="save">${ICONS.save}<span>${t("Simpan")}</span>${ICON.down}</button>
      <div class="menu sc-qmenu hidden"></div>
    </div>` : "";
  return modal({ icon: "scan", title: t("Scan dokumen"), sub: edit ? "" : tp(items.length, "{n} foto"), body, okLabel: okLabel(), wide: true, foot }, (form) => {
    const $ = (s) => form.querySelector(s);
    const stage = $(".sc-stage"), photo = $(".sc-photo"), result = $(".sc-result");
    const handles = [...form.querySelectorAll(".sc-h")];
    const loupe = $(".sc-loupe");
    const okBtn = $('[data-act="ok"]');
    let view = { k: 1, ox: 0, oy: 0 }; // photo px → stage css px

    const item = () => items[st.cur];
    const setOk = () => {
      okBtn.querySelector("span").textContent = okLabel();
      okBtn.disabled = !items.length;
    };

    // ---- the photo with its corners
    function paintPhoto() {
      const it = item();
      $(".sc-empty").classList.toggle("hidden", !!it);
      [photo, $(".sc-frame"), ...handles].forEach((el) => el.classList.toggle("hidden", !it));
      if (!it) return;
      const W = stage.clientWidth, H = stage.clientHeight, pad = 16; // room for the corner dots
      const src = it.prev.canvas;
      const k = Math.min((W - 2 * pad) / it.canvas.width, (H - 2 * pad) / it.canvas.height);
      view = { k, ox: (W - it.canvas.width * k) / 2, oy: (H - it.canvas.height * k) / 2 };
      const dpr = window.devicePixelRatio || 1;
      photo.width = Math.round(it.canvas.width * k * dpr);
      photo.height = Math.round(it.canvas.height * k * dpr);
      Object.assign(photo.style, { left: `${view.ox}px`, top: `${view.oy}px`, width: `${it.canvas.width * k}px`, height: `${it.canvas.height * k}px` });
      const g = photo.getContext("2d");
      g.imageSmoothingQuality = "high";
      g.drawImage(src, 0, 0, photo.width, photo.height);
      paintFrame();
    }
    const toStage = ([x, y]) => [view.ox + x * view.k, view.oy + y * view.k];
    function paintFrame() {
      const it = item();
      if (!it) return;
      const pts = it.corners.map(toStage);
      const W = stage.clientWidth, H = stage.clientHeight;
      $(".sc-line").setAttribute("points", pts.map((p) => p.join(",")).join(" "));
      $(".sc-shade").setAttribute("d", `M0 0H${W}V${H}H0Z M${pts.map((p) => p.join(" ")).join(" L")}Z`);
      pts.forEach(([x, y], i) => Object.assign(handles[i].style, { left: `${x}px`, top: `${y}px` }));
    }

    // ---- the finished look of the current photo (small)
    let previewTimer = 0, previewRun = 0;
    function paintResult(delay = 0) {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        const it = item();
        const my = ++previewRun;
        if (!it) { result.width = result.height = 1; return; }
        requestAnimationFrame(() => {
          if (my !== previewRun) return;
          const s = it.prev.scale;
          const out = renderScan(it.prev.canvas, { corners: it.corners.map(([x, y]) => [x * s, y * s]), rot: it.rot, mode: st.mode }, 640, 640);
          const box = $(".sc-result-box");
          const k = Math.min(box.clientWidth / out.width, box.clientHeight / out.height);
          result.width = out.width; result.height = out.height;
          result.style.width = `${out.width * k}px`;
          result.style.height = `${out.height * k}px`;
          result.getContext("2d").drawImage(out, 0, 0);
        });
      }, delay);
    }

    // ---- thumbnails of all photos, plus "add"
    function paintStrip() {
      const strip = $(".sc-strip");
      strip.innerHTML = "";
      items.forEach((it, i) => {
        const b = document.createElement("div");
        b.className = `sc-thumb${i === st.cur ? " on" : ""}`;
        b.dataset.i = i;
        const c = document.createElement("canvas");
        const k = 76 / Math.max(it.prev.canvas.width, it.prev.canvas.height);
        c.width = Math.round(it.prev.canvas.width * k); c.height = Math.round(it.prev.canvas.height * k);
        c.getContext("2d").drawImage(it.prev.canvas, 0, 0, c.width, c.height);
        b.append(c);
        b.insertAdjacentHTML("beforeend", `<span class="sc-num">${i + 1}</span>
          <div class="sc-tact">
            <button type="button" data-move="-1" data-tip="${t("Geser ke kiri")}" ${i === 0 ? "disabled" : ""}>${ICON.left}</button>
            <button type="button" data-move="1" data-tip="${t("Geser ke kanan")}" ${i === items.length - 1 ? "disabled" : ""}>${ICON.right}</button>
            <button type="button" data-del data-tip="${t("Hapus foto")}">${ICON.x}</button>
          </div>`);
        strip.append(b);
      });
      strip.insertAdjacentHTML("beforeend", `<button type="button" class="sc-add" data-add>${ICON.plus}<span>${t("Tambah foto")}</span></button>`);
      const sub = form.querySelector(".tool-head .dlg-sub");
      if (sub) sub.textContent = tp(items.length, "{n} foto");
      setOk();
    }
    const select = (i) => {
      st.cur = Math.max(0, Math.min(items.length - 1, i));
      paintStrip(); paintPhoto(); paintResult();
    };

    $(".sc-strip").addEventListener("click", async (e) => {
      const th = e.target.closest(".sc-thumb");
      const mv = e.target.closest("[data-move]"), del = e.target.closest("[data-del]");
      if (mv && th) {
        const i = +th.dataset.i, j = i + +mv.dataset.move;
        [items[i], items[j]] = [items[j], items[i]];
        return select(j);
      }
      if (del && th) {
        items.splice(+th.dataset.i, 1);
        return select(Math.min(st.cur, items.length - 1));
      }
      if (e.target.closest("[data-add]")) return addPhotos(env.pickPhotos());
      if (th) select(+th.dataset.i);
    });
    async function addPhotos(promise) {
      const got = await promise;
      if (!got?.length) return;
      const first = items.length;
      for (const p of got) items.push(newScanItem(p.canvas, p.name));
      select(first);
    }
    // photos dropped on the window while the dialog is open (onDragDropEvent in main.js)
    form.addEventListener("sc-files", (e) => addPhotos(Promise.resolve(e.detail)));

    // ---- corner handles (with a magnifier while dragging)
    let drag = null;
    const paintLoupe = (i) => {
      const it = item(), [cx, cy] = it.corners[i];
      const g = loupe.getContext("2d"), z = 3 * view.k; // 3x the stage's zoom
      const sz = 120 / z;
      g.fillStyle = "#000"; g.fillRect(0, 0, 120, 120);
      const s = it.prev.scale;
      g.drawImage(it.prev.canvas, (cx - sz / 2) * s, (cy - sz / 2) * s, sz * s, sz * s, 0, 0, 120, 120);
      g.strokeStyle = "#2f6bff"; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(60, 48); g.lineTo(60, 72); g.moveTo(48, 60); g.lineTo(72, 60); g.stroke();
      // keep the magnifier away from the finger/pointer: opposite top corner
      const [hx] = toStage(it.corners[i]);
      loupe.style.left = hx < stage.clientWidth / 2 ? "" : "8px";
      loupe.style.right = hx < stage.clientWidth / 2 ? "8px" : "";
    };
    handles.forEach((h) => h.addEventListener("pointerdown", (e) => {
      if (!item()) return;
      e.preventDefault();
      h.setPointerCapture(e.pointerId);
      drag = { i: +h.dataset.i };
      loupe.classList.remove("hidden");
      paintLoupe(drag.i);
    }));
    stage.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const it = item(), r = stage.getBoundingClientRect();
      const x = (e.clientX - r.left - view.ox) / view.k, y = (e.clientY - r.top - view.oy) / view.k;
      it.corners[drag.i] = [Math.max(0, Math.min(it.canvas.width, x)), Math.max(0, Math.min(it.canvas.height, y))];
      paintFrame();
      paintLoupe(drag.i);
      paintResult(120);
    });
    const endDrag = () => {
      if (!drag) return;
      drag = null;
      loupe.classList.add("hidden");
      paintResult();
    };
    stage.addEventListener("pointerup", endDrag);
    stage.addEventListener("pointercancel", endDrag);

    // ---- per-photo tools
    form.querySelectorAll("[data-rot]").forEach((b) => (b.onclick = () => {
      if (!item()) return;
      item().rot = (item().rot + +b.dataset.rot + 360) % 360;
      paintResult();
    }));
    $("[data-auto]").onclick = () => {
      const it = item();
      if (!it) return;
      const c = detectCorners(it.canvas);
      if (c) { it.corners = c; it.found = true; } // nothing found: the dots stay where they are
      paintFrame(); paintResult();
    };
    $("[data-full]").onclick = () => {
      const it = item();
      if (!it) return;
      it.corners = fullCorners(it.canvas);
      paintFrame(); paintResult();
    };

    // ---- options for all photos
    bindSeg(form, "mode", (v) => { st.mode = v; paintResult(); });
    if (!edit) bindSeg(form, "layout", (v) => (st.layout = v));
    if (env.hasDoc && !edit && !env.insert) bindSeg(form, "target", (v) => { st.target = v; setOk(); });

    // ---- "Salin" / "Simpan" without making a PDF in the editor first
    if (quick) {
      const box = $(".sc-quick"), menu = $(".sc-qmenu");
      const imgCount = () => (st.layout === "page" ? items.length : Math.ceil(items.length / Math.ceil(items.length / 8)));
      const opt = (act, icon, title, sub) => `<button type="button" data-act-q="${act}"><i class="ico">${icon}</i><div><b>${title}</b><span>${sub}</span></div></button>`;
      const menus = {
        copy: () => opt("copy-pdf", ICONS.file, t("Salin sebagai PDF"), t("Semua hasil scan dalam satu file PDF"))
          + opt("copy-image", ICONS.image, t("Salin sebagai gambar"), imgCount() > 1 ? t("{n} file gambar", { n: imgCount() }) : t("1 gambar, siap ditempel")),
        save: () => opt("save-pdf", ICONS.file, t("Simpan sebagai PDF…"), t("Semua hasil scan dalam satu file PDF"))
          + opt("save-image", ICONS.image, t("Simpan sebagai gambar…"), imgCount() > 1 ? t("{n} file gambar", { n: imgCount() }) : t("1 file gambar")),
      };
      box.addEventListener("click", async (e) => {
        const q = e.target.closest("[data-quick]");
        if (q) {
          const open = !menu.classList.contains("hidden") && menu.dataset.for === q.dataset.quick;
          menu.classList.toggle("hidden", open);
          if (!open) {
            menu.dataset.for = q.dataset.quick;
            menu.innerHTML = menus[q.dataset.quick]();
            menu.style.left = `${q.offsetLeft}px`;
          }
          return;
        }
        const a = e.target.closest("[data-act-q]");
        if (!a || !items.length) return;
        menu.classList.add("hidden");
        const btns = [...form.querySelectorAll("[data-quick], [data-act='ok']")];
        btns.forEach((b) => (b.disabled = true));
        try { await env.exportScans(a.dataset.actQ, { items, mode: st.mode, layout: st.layout }); }
        finally { btns.forEach((b) => (b.disabled = false)); }
      });
      form.addEventListener("pointerdown", (e) => { if (!e.target.closest(".sc-quick")) menu.classList.add("hidden"); });
    }

    const ro = new ResizeObserver(() => paintPhoto());
    ro.observe(stage);
    form.closest("dialog").addEventListener("close", () => ro.disconnect(), { once: true });
    requestAnimationFrame(() => select(0));
    return {
      submit: () => {
        if (!items.length) return null;
        return { items, mode: st.mode, layout: st.layout, target: st.target };
      },
    };
  });
}

const svg = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICON = {
  rotl: ICONS.rotl,
  rotr: ICONS.rotr,
  left: svg('<path d="m15 18-6-6 6-6"/>'),
  right: svg('<path d="m9 18 6-6-6-6"/>'),
  down: svg('<path d="m6 9 6 6 6-6"/>'),
  x: ICONS.x,
  plus: ICONS.plus,
};
