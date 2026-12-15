// Runs the two "Buat pas foto" models off the UI thread, so the window stays responsive while a
// slow laptop works for a few seconds. Everything is local: the WebAssembly runtime is bundled by
// vite (dist/assets) and the models are files of PDFee (public/models); nothing is fetched online.
import * as ort from "onnxruntime-web/wasm";

ort.env.wasm.numThreads = 1; // no cross-origin isolation in the app; one core is also what old laptops have

let yunet = null, modnet = null;

const load = async () => {
  yunet ??= await ort.InferenceSession.create("/models/yunet-2023mar.onnx", { executionProviders: ["wasm"] });
  modnet ??= await ort.InferenceSession.create("/models/modnet-fp16.onnx", { executionProviders: ["wasm"] });
};

self.onmessage = async ({ data }) => {
  const { id, op } = data;
  try {
    if (op === "refine") {
      const rgba = refine(data.rgba, data.alpha, data.w, data.h);
      return self.postMessage({ id, ok: true, res: rgba }, [rgba.buffer]);
    }
    await load();
    if (op === "init") return self.postMessage({ id, ok: true });
    if (op === "face") {
      // YuNet: [1,3,640,640] BGR 0..255 -> per stride (8/16/32) scores, boxes and 5 landmarks
      const out = await yunet.run({ [yunet.inputNames[0]]: new ort.Tensor("float32", data.input, [1, 3, 640, 640]) });
      const res = {};
      for (const k of yunet.outputNames) res[k] = out[k].data;
      return self.postMessage({ id, ok: true, res }, Object.values(res).map((a) => a.buffer));
    }
    if (op === "matte") {
      // MODNet: [1,3,h,w] in -1..1 -> alpha [1,1,h,w] in 0..1
      const { input, w, h } = data;
      const out = await modnet.run({ [modnet.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, h, w]) });
      const alpha = Float32Array.from(out[modnet.outputNames[0]].data);
      return self.postMessage({ id, ok: true, res: alpha }, [alpha.buffer]);
    }
    throw new Error(`unknown op ${op}`);
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
};

// ---------------------------------------------------------------------------
// Edges: the person as RGBA without the old background's colour in soft edges (no halo).
// ---------------------------------------------------------------------------
/** Separable box blur of `ch` interleaved channels. */
function boxBlur(src, W, H, r, ch) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length), n = 2 * r + 1;
  const cl = (v, max) => (v < 0 ? 0 : v > max ? max : v);
  for (let y = 0; y < H; y++) for (let c = 0; c < ch; c++) {
    let s = 0;
    for (let x = -r; x <= r; x++) s += src[(y * W + cl(x, W - 1)) * ch + c];
    for (let x = 0; x < W; x++) {
      tmp[(y * W + x) * ch + c] = s / n;
      s += src[(y * W + cl(x + r + 1, W - 1)) * ch + c] - src[(y * W + cl(x - r, W - 1)) * ch + c];
    }
  }
  for (let x = 0; x < W; x++) for (let c = 0; c < ch; c++) {
    let s = 0;
    for (let y = -r; y <= r; y++) s += tmp[(cl(y, H - 1) * W + x) * ch + c];
    for (let y = 0; y < H; y++) {
      out[(y * W + x) * ch + c] = s / n;
      s += tmp[(cl(y + r + 1, H - 1) * W + x) * ch + c] - tmp[(cl(y - r, H - 1) * W + x) * ch + c];
    }
  }
  return out;
}

/**
 * `rgba`: the photo region, `alpha`: MODNet's matte at the same size (0..1).
 * 1. narrow the soft band of the matte (MODNet's edge is wide, which shows as a light halo);
 * 2. estimate the old background behind each edge pixel (blur weighted by 1 - alpha) and take
 *    it out of the colour, so a new background colour doesn't shine through old colours.
 */
function refine(rgba, alpha, W, H) {
  const N = W * H;
  const wsum = new Float32Array(N * 4);
  for (let i = 0; i < N; i++) {
    const wb = 1 - alpha[i];
    wsum[i * 4] = rgba[i * 4] * wb; wsum[i * 4 + 1] = rgba[i * 4 + 1] * wb; wsum[i * 4 + 2] = rgba[i * 4 + 2] * wb; wsum[i * 4 + 3] = wb;
  }
  const r = Math.max(4, Math.round(Math.max(W, H) / 80));
  const B = boxBlur(boxBlur(wsum, W, H, r, 4), W, H, r, 4);
  const out = new Uint8ClampedArray(N * 4);
  for (let i = 0; i < N; i++) {
    const a0 = alpha[i];
    const a = Math.min(1, Math.max(0, (a0 - 0.25) / 0.6));
    for (let c = 0; c < 3; c++) {
      let F = rgba[i * 4 + c];
      if (a0 > 0.02 && a0 < 0.98 && B[i * 4 + 3] > 1e-3) F = (F - (1 - a0) * (B[i * 4 + c] / B[i * 4 + 3])) / a0;
      out[i * 4 + c] = F;
    }
    out[i * 4 + 3] = a * 255;
  }
  return out;
}
