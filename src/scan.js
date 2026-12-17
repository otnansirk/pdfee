// "Scan dokumen": a phone photo of a paper becomes a clean, straight scan. Fully offline, plain JS.
//   1. find the paper: bright, colourless area → its outline → the 4 corners (the user can move them);
//   2. straighten: map the 4 corners onto a rectangle (perspective / homography);
//   3. clean up: even out the lighting (shadows, grey paper) and set the look (document, B/W, …).
// Works on canvases; nothing leaves the computer.

const canvasOf = (w, h) => Object.assign(document.createElement("canvas"), { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) });
const ctx2d = (c) => c.getContext("2d", { willReadFrequently: true });

// ---------------------------------------------------------------------------
// 1. Finding the paper
// ---------------------------------------------------------------------------
/** Box blur (radius r) of a w x h float image, in place, horizontal + vertical. */
function boxBlur(a, w, h, r) {
  const tmp = new Float32Array(a.length);
  for (let y = 0; y < h; y++) {
    let s = 0;
    const row = y * w;
    for (let x = -r; x <= r; x++) s += a[row + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = s / (2 * r + 1);
      s += a[row + Math.min(w - 1, x + r + 1)] - a[row + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      a[y * w + x] = s / (2 * r + 1);
      s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
}

/** Otsu's threshold of values 0..255. */
function otsu(values) {
  const hist = new Float64Array(256);
  for (const v of values) hist[Math.max(0, Math.min(255, v | 0))]++;
  const total = values.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; t = i; }
  }
  return t;
}

/** Convex hull (monotone chain) of [x, y] points. */
function convexHull(pts) {
  pts = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

const quadArea = (q) => Math.abs(q.reduce((s, p, i) => { const n = q[(i + 1) % 4]; return s + p[0] * n[1] - n[0] * p[1]; }, 0)) / 2;

/** Corners in order: top-left, top-right, bottom-right, bottom-left. */
export function orderCorners(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const sorted = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  // sorted clockwise (y down) starting somewhere: start at the one nearest the top-left
  let start = 0, bestS = Infinity;
  sorted.forEach((p, i) => { const s = p[0] + p[1]; if (s < bestS) { bestS = s; start = i; } });
  return [0, 1, 2, 3].map((i) => sorted[(start + i) % 4]);
}

/** The biggest quadrilateral whose corners are hull points (paper outline → its 4 corners). */
function bestQuad(hull) {
  if (hull.length < 4) return null;
  let best = null, bestA = 0;
  // a rectangle turned by `a` has its corners furthest along the 4 diagonals a+45°, a+135°, …
  for (let a = 0; a < 90; a += 1.5) {
    const q = [45, 135, 225, 315].map((d) => {
      const r = ((a + d) * Math.PI) / 180, dx = Math.cos(r), dy = Math.sin(r);
      let bi = 0, bv = -Infinity;
      hull.forEach((p, i) => { const v = p[0] * dx + p[1] * dy; if (v > bv) { bv = v; bi = i; } });
      return bi;
    });
    if (new Set(q).size < 4) continue;
    const area = quadArea(q.map((i) => hull[i]));
    if (area > bestA) { bestA = area; best = q; }
  }
  if (!best) return null;
  // polish: move each corner along the hull while the area grows
  // (hull indexes in increasing order keep the quadrilateral's corners in outline order)
  const areaOf = (ix) => quadArea(ix.slice().sort((x, y) => x - y).map((i) => hull[i]));
  let idx = best.slice(), cur = areaOf(idx);
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (let k = 0; k < 4; k++) {
      for (const step of [-1, 1]) {
        const trial = idx.slice();
        trial[k] = (trial[k] + step + hull.length) % hull.length;
        if (new Set(trial).size < 4) continue;
        const a1 = areaOf(trial);
        if (a1 > cur + 1e-6) { idx = trial; cur = a1; moved = true; }
      }
    }
    if (!moved) break;
  }
  return idx.sort((x, y) => x - y).map((i) => hull[i]);
}

/** The whole photo, slightly inset: the starting corners when no paper is found. */
export function fullCorners(src, inset = 0) {
  const w = src.width, h = src.height, m = Math.min(w, h) * inset;
  return [[m, m], [w - m, m], [w - m, h - m], [m, h - m]];
}

/**
 * The paper's 4 corners in `src` (canvas) coordinates, or null when no clear paper is seen.
 * Paper = the biggest bright, colourless area; its convex outline gives the corners.
 */
export function detectCorners(src) {
  const k = Math.min(1, 480 / Math.max(src.width, src.height));
  const w = Math.max(8, Math.round(src.width * k)), h = Math.max(8, Math.round(src.height * k));
  const c = canvasOf(w, h), g = ctx2d(c);
  g.drawImage(src, 0, 0, w, h);
  const px = g.getImageData(0, 0, w, h).data;
  const v = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const r = px[i * 4], gg = px[i * 4 + 1], b = px[i * 4 + 2];
    const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
    v[i] = Math.max(0, (r + gg + b) / 3 - 0.9 * (mx - mn)); // white/grey paper: bright, not colourful
  }
  boxBlur(v, w, h, 2);
  const t = otsu(v);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = v[i] > t ? 1 : 0;

  // biggest connected bright area
  const label = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  let bestLabel = 0, bestSize = 0, cur = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i]) continue;
    cur++;
    let sp = 0, size = 0;
    stack[sp++] = i;
    label[i] = cur;
    while (sp) {
      const p = stack[--sp];
      size++;
      const x = p % w, y = (p - x) / w;
      if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && mask[p - w] && !label[p - w]) { label[p - w] = cur; stack[sp++] = p - w; }
      if (y < h - 1 && mask[p + w] && !label[p + w]) { label[p + w] = cur; stack[sp++] = p + w; }
    }
    if (size > bestSize) { bestSize = size; bestLabel = cur; }
  }
  if (bestSize < w * h * 0.04) return null;

  // its outline: leftmost and rightmost pixel of every row is enough for the convex hull
  const pts = [];
  for (let y = 0; y < h; y++) {
    let l = -1, r = -1;
    for (let x = 0; x < w; x++) if (label[y * w + x] === bestLabel) { if (l < 0) l = x; r = x; }
    if (l >= 0) { pts.push([l, y]); pts.push([r + 1, y]); }
  }
  const hull = convexHull(pts);
  const q = bestQuad(hull);
  if (!q) return null;
  const area = quadArea(q);
  // not a paper-like shape (e.g. a bright blob), or it is simply the whole photo
  if (area < w * h * 0.06 || bestSize < area * 0.7) return null;
  // the blur widens the bright area by ~2 px: pull the corners in by that much (no table at the edge)
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const inward = q.map(([x, y]) => {
    const dl = Math.hypot(x - cx, y - cy) || 1, m = Math.min(1.5, dl * 0.05);
    return [x + ((cx - x) / dl) * m, y + ((cy - y) / dl) * m];
  });
  return orderCorners(inward.map(([x, y]) => [Math.min(src.width, Math.max(0, x / k)), Math.min(src.height, Math.max(0, y / k))]));
}

// ---------------------------------------------------------------------------
// 2. Straightening
// ---------------------------------------------------------------------------
/** Homography mapping 4 points `from` to 4 points `to` (3x3, row-major, h33 = 1). */
function homography(from, to) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i], [u, v] = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  // Gaussian elimination with partial pivoting
  for (let col = 0; col < 8; col++) {
    let piv = col;
    for (let r = col + 1; r < 8; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    [A[col], A[piv]] = [A[piv], A[col]];
    [b[col], b[piv]] = [b[piv], b[col]];
    const d = A[col][col] || 1e-12;
    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const f = A[r][col] / d;
      if (!f) continue;
      for (let cc = col; cc < 8; cc++) A[r][cc] -= f * A[col][cc];
      b[r] -= f * b[col];
    }
  }
  const h = b.map((v, i) => v / (A[i][i] || 1e-12));
  return [...h, 1];
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/**
 * Size of the straightened paper (px of the photo) from its corners in a `imgW` x `imgH` photo.
 * Seen at an angle, the far side of a paper looks shorter, so the side lengths in the photo don't
 * give its real shape. The real width/height ratio comes from the perspective itself (Zhang & He,
 * "Whiteboard scanning", assuming the camera looks through the photo's centre); a ratio close to
 * a common paper size (A4, F4, Letter) is snapped to it.
 */
export function paperSize(c, imgW, imgH) {
  const w0 = Math.max(dist(c[0], c[1]), dist(c[3], c[2])), h0 = Math.max(dist(c[0], c[3]), dist(c[1], c[2]));
  let ratio = w0 / h0; // fallback: as seen
  if (imgW && imgH) {
    const u0 = imgW / 2, v0 = imgH / 2;
    const P = (p) => [p[0] - u0, p[1] - v0, 1];
    const [m1, m2, m4, m3] = c.map(P); // top-left, top-right, bottom-right, bottom-left
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const k2 = dot(cross(m1, m4), m3) / dot(cross(m2, m4), m3);
    const k3 = dot(cross(m1, m4), m2) / dot(cross(m3, m4), m2);
    const n2 = m2.map((v, i) => k2 * v - m1[i]), n3 = m3.map((v, i) => k3 * v - m1[i]);
    const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
    let r = null;
    if (Number.isFinite(f2) && f2 > 0 && Math.abs(n2[2] * n3[2]) > 1e-9) {
      const f = Math.sqrt(f2);
      // a believable lens only (phone cameras: roughly 0.5x to 3x the photo's longer side)
      if (f > Math.max(imgW, imgH) * 0.4 && f < Math.max(imgW, imgH) * 4) {
        r = Math.sqrt((n2[0] ** 2 + n2[1] ** 2) / f2 + n2[2] ** 2) / Math.sqrt((n3[0] ** 2 + n3[1] ** 2) / f2 + n3[2] ** 2);
      }
    } else if (Math.abs(n2[2]) < 1e-9 && Math.abs(n3[2]) < 1e-9) {
      r = Math.hypot(n2[0], n2[1]) / Math.hypot(n3[0], n3[1]); // seen straight on
    }
    if (r && Number.isFinite(r) && r > 0.1 && r < 10) ratio = r;
  }
  // snap to a common paper shape when close (portrait or landscape)
  for (const paper of [297 / 210, 330 / 215, 279.4 / 215.9]) {
    for (const want of [1 / paper, paper]) if (Math.abs(ratio / want - 1) < 0.035) ratio = want;
  }
  // keep about the photo's own resolution: the longer side as long as it looks in the photo
  const long = Math.max(w0, h0);
  return ratio >= 1 ? [long, long / ratio] : [long * ratio, long];
}

/**
 * The paper inside `corners` of `src`, straightened into a W x H canvas.
 * `src` may be a smaller copy of the photo: `scale` = its size / the photo's size.
 */
export function straighten(src, corners, W, H, scale = 1) {
  W = Math.max(1, Math.round(W)); H = Math.max(1, Math.round(H));
  const sw = src.width, sh = src.height;
  const sp = ctx2d(src).getImageData(0, 0, sw, sh).data;
  const quad = corners.map(([x, y]) => [x * scale, y * scale]);
  const m = homography([[0, 0], [W, 0], [W, H], [0, H]], quad); // output → photo
  const out = canvasOf(W, H), og = ctx2d(out);
  const img = og.createImageData(W, H), d = img.data;
  for (let y = 0; y < H; y++) {
    const yy = y + 0.5;
    for (let x = 0; x < W; x++) {
      const xx = x + 0.5;
      const z = m[6] * xx + m[7] * yy + 1;
      let sx = (m[0] * xx + m[1] * yy + m[2]) / z - 0.5;
      let sy = (m[3] * xx + m[4] * yy + m[5]) / z - 0.5;
      sx = Math.min(sw - 1.001, Math.max(0, sx));
      sy = Math.min(sh - 1.001, Math.max(0, sy));
      const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
      const o = (y * W + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const top = sp[i00 + ch] + (sp[i10 + ch] - sp[i00 + ch]) * fx;
        const bot = sp[i01 + ch] + (sp[i11 + ch] - sp[i01 + ch]) * fx;
        d[o + ch] = top + (bot - top) * fy;
      }
      d[o + 3] = 255;
    }
  }
  og.putImageData(img, 0, 0);
  return out;
}

/** A copy of `src` at most `max` px on its longest side, and the scale used. */
export function shrink(src, max) {
  const k = Math.min(1, max / Math.max(src.width, src.height));
  if (k === 1) return { canvas: src, scale: 1 };
  const c = canvasOf(src.width * k, src.height * k), g = ctx2d(c);
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, c.width, c.height);
  return { canvas: c, scale: c.width / src.width };
}

/** `src` turned by a multiple of 90° (clockwise). */
export function turn(src, deg) {
  deg = ((deg % 360) + 360) % 360;
  if (!deg) return src;
  const side = deg % 180 === 90;
  const c = canvasOf(side ? src.height : src.width, side ? src.width : src.height), g = ctx2d(c);
  g.translate(c.width / 2, c.height / 2);
  g.rotate((deg * Math.PI) / 180);
  g.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}

// ---------------------------------------------------------------------------
// 3. Cleaning up
// ---------------------------------------------------------------------------
/**
 * The paper's own colour at every spot, without the ink: the brightest colour in each small
 * block (text is thin, so the block's brightest pixels are paper), smoothed. Returns a sampler.
 */
function paperLight(d, W, H) {
  const B = Math.max(8, Math.round(Math.max(W, H) / 60));
  const bw = Math.ceil(W / B), bh = Math.ceil(H / B);
  const ch = [0, 1, 2].map(() => new Float32Array(bw * bh));
  const lum = new Float32Array(bw * bh);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      // a high percentile (not the max: one glare pixel would make the block too bright)
      const hist = new Uint32Array(64);
      const x0 = bx * B, y0 = by * B, x1 = Math.min(W, x0 + B), y1 = Math.min(H, y0 + B);
      let n = 0;
      for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
        const i = (y * W + x) * 4;
        hist[((d[i] + d[i + 1] + d[i + 2]) / 12) | 0]++; n++;
      }
      let want = n * 0.08, cut = 63;
      for (; cut > 0; cut--) { want -= hist[cut]; if (want <= 0) break; }
      let sr = 0, sg = 0, sb = 0, m = 0;
      for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
        const i = (y * W + x) * 4;
        if ((((d[i] + d[i + 1] + d[i + 2]) / 12) | 0) >= cut) { sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; m++; }
      }
      const j = by * bw + bx;
      ch[0][j] = sr / m; ch[1][j] = sg / m; ch[2][j] = sb / m;
      lum[j] = (ch[0][j] + ch[1][j] + ch[2][j]) / 3;
    }
  }
  // a block that is all ink (a big dark area) borrows the light of its brighter neighbours
  for (let pass = 0; pass < 2; pass++) {
    const copy = ch.map((a) => a.slice()), lc = lum.slice();
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
      const j = by * bw + bx;
      let best = j;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = bx + dx, y = by + dy;
        if (x < 0 || y < 0 || x >= bw || y >= bh) continue;
        if (lc[y * bw + x] > lc[best]) best = y * bw + x;
      }
      if (lc[best] > lc[j] * 1.25) { for (let c = 0; c < 3; c++) ch[c][j] = copy[c][best]; lum[j] = lc[best]; }
    }
  }
  for (const a of ch) boxBlur(a, bw, bh, 1);
  // bilinear lookup at pixel (x, y)
  return (x, y, out) => {
    const fx = Math.min(bw - 1, Math.max(0, x / B - 0.5)), fy = Math.min(bh - 1, Math.max(0, y / B - 0.5));
    const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(bw - 1, x0 + 1), y1 = Math.min(bh - 1, y0 + 1);
    const ax = fx - x0, ay = fy - y0;
    for (let c = 0; c < 3; c++) {
      const a = ch[c];
      const top = a[y0 * bw + x0] + (a[y0 * bw + x1] - a[y0 * bw + x0]) * ax;
      const bot = a[y1 * bw + x0] + (a[y1 * bw + x1] - a[y1 * bw + x0]) * ax;
      out[c] = Math.max(24, top + (bot - top) * ay);
    }
  };
}

/** Value below which `share` of the values lie (values 0..255). */
function percentile(values, share) {
  const hist = new Uint32Array(256);
  for (const v of values) hist[Math.max(0, Math.min(255, v | 0))]++;
  let want = values.length * share;
  for (let i = 0; i < 256; i++) { want -= hist[i]; if (want <= 0) return i; }
  return 255;
}

/**
 * The look of the scan, in place on `canvas`:
 *  "doc"   white paper, even light, crisp ink, colours kept (stamps, signatures);
 *  "bw"    black and white;
 *  "gray"  greyscale with even light;
 *  "color" the photo's colours, only levels stretched a little.
 */
export function enhance(canvas, mode) {
  const W = canvas.width, H = canvas.height, g = ctx2d(canvas);
  const img = g.getImageData(0, 0, W, H), d = img.data;
  const n = W * H;
  if (mode === "color") {
    for (let c = 0; c < 3; c++) {
      const vals = new Uint8Array(Math.ceil(n / 4));
      for (let i = 0, k = 0; i < n; i += 4, k++) vals[k] = d[i * 4 + c];
      const lo = Math.min(60, percentile(vals, 0.005)), hi = Math.max(180, percentile(vals, 0.995));
      for (let i = 0; i < n; i++) d[i * 4 + c] = ((d[i * 4 + c] - lo) * 255) / (hi - lo);
    }
    g.putImageData(img, 0, 0);
    return canvas;
  }
  // even out the light: divide by the paper's own colour → paper becomes white everywhere
  const light = paperLight(d, W, H);
  const bg = [0, 0, 0];
  const Y = new Uint8ClampedArray(n);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x, o = i * 4;
      light(x, y, bg);
      d[o] = (d[o] / bg[0]) * 255;
      d[o + 1] = (d[o + 1] / bg[1]) * 255;
      d[o + 2] = (d[o + 2] / bg[2]) * 255;
      Y[i] = 0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2];
    }
  }
  if (mode === "bw") {
    // threshold between ink and paper, softened over a few levels so edges stay smooth
    const t = Math.min(200, Math.max(110, otsu(Y)));
    for (let i = 0; i < n; i++) {
      const v = Math.max(0, Math.min(255, ((Y[i] - (t - 14)) * 255) / 28));
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v;
    }
  } else {
    // ink darker, paper pure white: black point from the darkest ink, white point just under paper
    const black = Math.min(110, percentile(Y, 0.01));
    const white = 228;
    const curve = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      const s = Math.max(0, Math.min(1, (v - black) / (white - black)));
      curve[v] = 255 * Math.pow(s, 1.25); // a little extra contrast for the ink
    }
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      if (mode === "gray") {
        d[o] = d[o + 1] = d[o + 2] = curve[Y[i]];
      } else {
        // keep the colour: coloured ink (blue stamps, signatures) is not darkened like black ink,
        // only its colour made a bit stronger; grey/black follows the contrast curve
        const y = Y[i];
        const chroma = Math.max(d[o], d[o + 1], d[o + 2]) - Math.min(d[o], d[o + 1], d[o + 2]);
        const keep = Math.min(1, chroma / 90);
        const ny = curve[y] * (1 - keep) + y * keep;
        for (let c = 0; c < 3; c++) d[o + c] = ny + (d[o + c] - y) * 1.25;
      }
    }
  }
  g.putImageData(img, 0, 0);
  return canvas;
}

/**
 * The finished scan of one photo: straightened, turned and cleaned, at most `max` px long.
 * @param {HTMLCanvasElement} src the photo
 * @param {{corners: number[][], rot: number, mode: string}} p
 */
export function renderScan(src, p, max = 2480, min = Math.min(1700, max)) {
  const [pw, ph] = paperSize(p.corners, src.width, src.height);
  // never bigger than `max`; small papers (a far-away receipt) a bit enlarged so the ink stays crisp
  const k = Math.min(max / Math.max(pw, ph), Math.max(1, min / Math.max(pw, ph)));
  // straighten from a copy of the photo that is not much bigger than the result (sharper, faster)
  const { canvas, scale } = shrink(src, Math.max(src.width, src.height) * Math.min(1, k * 1.25));
  const flat = straighten(canvas, p.corners, pw * k, ph * k, scale);
  return enhance(turn(flat, p.rot || 0), p.mode);
}
