// Document-wide decorations: watermark and page numbers.
// They are settings (S.watermark, S.pageNumbers), not objects: the same layout code here
// is used for the screen and for the saved PDF, so both always match.
//
// Coordinates are view units at zoom 1 of the page as displayed (like editor objects).

export const WM_DEFAULT = {
  kind: "text",        // "text" | "image"
  text: "RAHASIA",     // shown through t() in the dialog, so a new watermark is in the interface language
  color: "#c0262d",
  opacity: 0.18,
  size: 72,            // pt, text
  bold: true,
  angle: -45,          // degrees clockwise on screen (-45 = rising diagonal)
  layout: "center",    // "center" | "tile"
  img: null,           // image id in S.images
  imgRatio: 1,         // image height / width
  imgWidth: 0.5,       // fraction of the page width
};

export const PN_DEFAULT = {
  pos: "bc",           // t|b + l|c|r
  format: "n",         // see PN_FORMATS
  start: 1,            // number of the first numbered page
  from: 1,             // first numbered page (display position, 1-based)
  size: 10,
  color: "#444444",
  margin: 28,          // distance from the page edge (pt, ~1 cm)
};

// The text is printed into the PDF, so it does not follow the interface language: Indonesian and
// English formats are both offered. Labels are shown as they are (they are samples of the output).
export const PN_FORMATS = {
  n: { label: "1", fn: (n) => `${n}` },
  nt: { label: "1 / 10", fn: (n, t) => `${n} / ${t}` },
  hal: { label: "Halaman 1", fn: (n) => `Halaman ${n}` },
  halt: { label: "Halaman 1 dari 10", fn: (n, t) => `Halaman ${n} dari ${t}` },
  page: { label: "Page 1", fn: (n) => `Page ${n}` },
  paget: { label: "Page 1 of 10", fn: (n, t) => `Page ${n} of ${t}` },
  dash: { label: "- 1 -", fn: (n) => `- ${n} -` },
};

const LINE = 1.2;

/**
 * Everything to draw on one page.
 * @param {object} cfg {watermark, pageNumbers}
 * @param {object} page {W, H, index (0-based in the whole document), total}
 * @param {(str: string, size: number, bold: boolean) => number} measure text width in pt
 * @returns {Array} items: {type:"text", str, size, bold, color, opacity, angle, x, y, w, h}
 *                         {type:"image", img, opacity, angle, x, y, w, h}
 */
export function decorItems(cfg, { W, H, index, total }, measure) {
  const out = [];
  const wm = cfg.watermark;
  if (wm && (wm.kind === "image" ? wm.img : wm.text?.trim())) {
    let w, h, base;
    if (wm.kind === "image") {
      w = W * wm.imgWidth;
      h = w * wm.imgRatio;
      base = { type: "image", img: wm.img };
    } else {
      w = measure(wm.text, wm.size, wm.bold);
      h = wm.size * LINE;
      base = { type: "text", str: wm.text, size: wm.size, bold: wm.bold, color: wm.color };
    }
    const centers = [];
    if (wm.layout === "tile") {
      // a staggered grid; the rotated box decides the spacing
      const a = (Math.abs(wm.angle) * Math.PI) / 180;
      const bw = Math.abs(w * Math.cos(a)) + Math.abs(h * Math.sin(a));
      const bh = Math.abs(w * Math.sin(a)) + Math.abs(h * Math.cos(a));
      const sx = Math.max(bw * 1.15, 60), sy = Math.max(bh * 1.6, h * 3, 60);
      let row = 0;
      for (let cy = sy / 2; cy < H + sy; cy += sy, row++) {
        for (let cx = (row % 2 ? sx / 2 : 0); cx < W + sx; cx += sx) centers.push([cx, cy]);
      }
    } else {
      centers.push([W / 2, H / 2]);
    }
    for (const [cx, cy] of centers) {
      out.push({ ...base, opacity: wm.opacity, angle: wm.angle, x: cx - w / 2, y: cy - h / 2, w, h });
    }
  }

  const pn = cfg.pageNumbers;
  const pos = index + 1;
  if (pn && pos >= pn.from) {
    const fmt = PN_FORMATS[pn.format] || PN_FORMATS.n;
    const last = pn.start + (total - pn.from);
    const str = fmt.fn(pn.start + (pos - pn.from), last);
    const w = measure(str, pn.size, false);
    const h = pn.size * LINE;
    const m = pn.margin;
    const x = pn.pos[1] === "l" ? m : pn.pos[1] === "r" ? W - m - w : (W - w) / 2;
    const y = pn.pos[0] === "t" ? m - h * 0.2 : H - m - h * 0.8;
    out.push({ type: "text", str, size: pn.size, bold: false, color: pn.color, opacity: 1, angle: 0, x, y, w, h });
  }
  return out;
}

/** Text width on screen (Liberation Sans has the same metrics as Helvetica in the PDF). */
let ctx;
export function measureCss(str, size, bold, css) {
  ctx ??= document.createElement("canvas").getContext("2d");
  ctx.font = `${bold ? "bold " : ""}${size}px ${css}`;
  return ctx.measureText(str).width;
}
