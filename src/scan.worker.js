// scan.worker.js: one zxing instance. Takes a video frame, returns the bytes of every QR code it can get out of it.
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";

// the whole-picture search is done at most this large (a recording is read at its full size)
const SEARCH_SIDE = 1920, DEEP_SIDE = 3840;
const CROP_SIDE = 1400;   // a single code never needs more
const options = { formats: ["QRCode"], tryHarder: true, tryRotate: false, tryInvert: false };
let tracked = []; // where codes were last seen: {x, y, w, h, misses}
let since = 0, turn = 0, looks = 0;
let region = null; // where the picture was last found, with room to spare: searching only that is sharper and quicker

const canvas = new OffscreenCanvas(1, 1);
const context = canvas.getContext("2d", { willReadFrequently: true });

function grab(frame, x, y, w, h, scale) {
  const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  context.drawImage(frame, x, y, w, h, 0, 0, width, height);
  return context.getImageData(0, 0, width, height);
}

/** Grey, stretched to full contrast and sharpened: helps soft or washed-out captures. */
function sharpen(image) {
  const { width: w, height: h, data } = image;
  const grey = new Uint8Array(w * h), count = new Uint32Array(256);
  for (let i = 0, p = 0; i < grey.length; i++, p += 4) count[(grey[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8)]++;
  let low = 0, high = 255;
  for (let n = 0; low < 255 && (n += count[low]) < grey.length * 0.02; low++);
  for (let n = 0; high > 0 && (n += count[high]) < grey.length * 0.02; high--);
  const k = 255 / Math.max(1, high - low);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, c = grey[i];
    const around = x && y && x < w - 1 && y < h - 1 ? (grey[i - 1] + grey[i + 1] + grey[i - w] + grey[i + w]) / 4 : c;
    const v = (c + 1.2 * (c - around) - low) * k;
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return image;
}

function box({ position: p }, scale, x, y) {
  const xs = [p.topLeft.x, p.topRight.x, p.bottomLeft.x, p.bottomRight.x], ys = [p.topLeft.y, p.topRight.y, p.bottomLeft.y, p.bottomRight.y];
  const left = Math.min(...xs) / scale + x, top = Math.min(...ys) / scale + y;
  return { x: left, y: top, w: Math.max(...xs) / scale + x - left, h: Math.max(...ys) / scale + y - top, misses: 0 };
}
/** Camera pixels per module of a code just read. */
function pitch(hit, spot) {
  const version = Number.parseInt(hit.version, 10);
  return version ? Math.min(spot.w, spot.h) / (17 + 4 * version) : 0;
}
const same = (a, b) => Math.abs(a.x + a.w / 2 - b.x - b.w / 2) < a.w / 2 && Math.abs(a.y + a.h / 2 - b.y - b.h / 2) < a.h / 2;

/** A recording is read frame by frame, with all the time it needs. */
async function scan(frame) {
  const W = frame.displayWidth || frame.width, H = frame.displayHeight || frame.height;
  const found = [];
  const already = new Set(); // a code can be read both in its crop and in the whole-picture search
  const keep = (hit, spot) => {
    const id = hit.bytes.slice(0, 32).join();
    if (already.has(id)) return;
    already.add(id);
    found.push(hit.bytes);
    seen.push({ ...spot, pitch: pitch(hit, spot) });
  };
  const seen = [];
  // 1. look where the codes were last time, one small picture each
  const failed = [];
  for (const spot of tracked) {
    const pad = Math.max(spot.w, spot.h) * 0.12;
    const x = Math.max(0, spot.x - pad), y = Math.max(0, spot.y - pad);
    const w = Math.min(W - x, spot.w + 2 * pad), h = Math.min(H - y, spot.h + 2 * pad);
    if (w < 20 || h < 20) { spot.misses = 9; continue; }
    const scale = Math.min(1, CROP_SIDE / Math.max(w, h));
    const [hit] = await readBarcodes(grab(frame, x, y, w, h, scale), { ...options, maxNumberOfSymbols: 1 });
    if (hit) { Object.assign(spot, box(hit, scale, x, y)); keep(hit, spot); }
    else { spot.misses++; failed.push({ spot, x, y, w, h }); }
  }
  // 2. search the whole picture when a known code failed, or now and then for new ones
  // With many codes a few always fail; searching everything again for one would double the work.
  if (!tracked.length || failed.length > tracked.length / 4 || ++since >= 8) {
    since = 0;
    const scale = Math.min(1, DEEP_SIDE / Math.max(W, H));
    let used = scale, ox = 0, oy = 0, hits = [];
    // every fourth search looks everywhere, so a moved camera or a partly found picture is picked up
    if (region && region.of === W + "x" + H && ++looks % 4) {
      const near = Math.min(1, DEEP_SIDE / Math.max(region.w, region.h));
      hits = await readBarcodes(grab(frame, region.x, region.y, region.w, region.h, near), { ...options, maxNumberOfSymbols: 32 });
      if (hits.length) { used = near; ox = region.x; oy = region.y; }
    }
    if (!hits.length) hits = await readBarcodes(grab(frame, 0, 0, W, H, scale), { ...options, maxNumberOfSymbols: 32 });
    // A large code filmed off a screen often fails at full size (pixel grid, moire) and reads
    // when shrunk. Shrink too when nothing at all was found.
    if (!hits.length && !found.length) {
      for (const smaller of [0.5, 0.33, 0.25]) {
        hits = await readBarcodes(grab(frame, 0, 0, W, H, scale * smaller), { ...options, maxNumberOfSymbols: 32 });
        if (hits.length) { used = scale * smaller; break; }
      }
      if (!hits.length) hits = await readBarcodes(sharpen(grab(frame, 0, 0, W, H, scale)), { ...options, maxNumberOfSymbols: 32 });
    }
    for (const hit of hits) {
      const here = box(hit, used, ox, oy), spot = tracked.find((s) => same(s, here));
      if (spot) { Object.assign(spot, here); const i = failed.findIndex((f) => f.spot === spot); if (i >= 0) failed.splice(i, 1); }
      else tracked.push(here);
      keep(hit, here);
    }
  }
  // 3. spend more time on the codes that would not read
  for (const { spot, x, y, w, h } of failed) {
    const near = Math.min(2, CROP_SIDE / Math.max(w, h));
    const tries = [
      () => [grab(frame, x, y, w, h, near), {}],
      () => [sharpen(grab(frame, x, y, w, h, near)), {}],
      () => [sharpen(grab(frame, x, y, w, h, near)), { binarizer: "GlobalHistogram" }],
      () => [grab(frame, x, y, w, h, Math.min(1, near)), { binarizer: "GlobalHistogram", tryHarder: false }],
      () => [grab(frame, x, y, w, h, Math.min(1, 500 / Math.max(w, h))), {}],
      () => [grab(frame, x, y, w, h, Math.min(1, 300 / Math.max(w, h))), {}],
    ];
    for (const attempt of tries) {
      const [image, extra] = attempt();
      const [hit] = await readBarcodes(image, { ...options, maxNumberOfSymbols: 1, ...extra });
      if (hit) { spot.misses = 0; keep(hit, spot); break; }
    }
  }
  tracked = tracked.filter((s) => s.misses < 4).slice(-32);
  // how large the codes are in this picture: pixels per module, and the share of the frame they span
  let pitches = seen.map((s) => s.pitch).filter(Boolean).sort((p, q) => p - q), span = 0, aspect = 0;
  if (seen.length) {
    const wide = Math.max(...seen.map((s) => s.x + s.w)) - Math.min(...seen.map((s) => s.x));
    const tall = Math.max(...seen.map((s) => s.y + s.h)) - Math.min(...seen.map((s) => s.y));
    span = Math.max(wide, tall) / Math.min(W, H);
    aspect = wide / tall;
    if (seen.length > 1) {
      const x = Math.max(0, Math.min(...seen.map((s) => s.x)) - wide * 0.15), y = Math.max(0, Math.min(...seen.map((s) => s.y)) - tall * 0.15);
      region = { x, y, w: Math.min(W - x, wide * 1.3), h: Math.min(H - y, tall * 1.3), of: W + "x" + H };
    }
  }
  return { codes: found, pitch: pitches[pitches.length >> 1] || 0, span, aspect };
}

// ---- live reading ----
// The main thread keeps track of where the codes are and hands each worker a few of them. A worker
// reads the pixels of just that part of the picture once, skips codes that have not changed since it
// last read them, and looks harder only when a quick look fails.

/** The brightness of a part of the frame, as the RGBA picture the reader wants: straight from the
 *  camera's own brightness plane where the browser gives it, else by way of a canvas. */
let via = ""; // how the last pixels were read, for the diagnostics
async function pixels(frame, x, y, w, h) {
  const format = frame.format;
  if (frame.copyTo && !frame.rotation && !frame.flip && (format === "I420" || format === "NV12") &&
      frame.visibleRect?.width === frame.displayWidth && frame.visibleRect.height === frame.displayHeight) {
    try {
      // planes of half size need even edges
      x &= ~1; y &= ~1;
      w = Math.min(frame.displayWidth - x, (w + 1) & ~1);
      h = Math.min(frame.displayHeight - y, (h + 1) & ~1);
      const rect = { x: x + frame.visibleRect.x, y: y + frame.visibleRect.y, width: w, height: h };
      const bytes = new Uint8Array(frame.allocationSize({ rect }));
      const [{ offset, stride }] = await frame.copyTo(bytes, { rect });
      const data = new Uint8ClampedArray(w * h * 4), out = new Uint32Array(data.buffer);
      for (let row = 0, i = 0; row < h; row++)
        for (let p = offset + row * stride, end = p + w; p < end; p++) out[i++] = 0xff000000 | (bytes[p] * 0x010101);
      via = "copyTo";
      return { data, width: w, height: h, x, y };
    } catch { /* the canvas, then */ }
  }
  via = "canvas";
  const image = grab(frame, x, y, w, h, 1);
  return { data: image.data, width: image.width, height: image.height, x, y };
}

/** A part of those pixels, shrunk by the whole number k (averaged). */
function cut({ data, width }, x, y, w, h, k = 1) {
  const cw = Math.floor(w / k), ch = Math.floor(h / k), out = new Uint8ClampedArray(cw * ch * 4);
  if (k === 1) {
    for (let row = 0; row < ch; row++) out.set(data.subarray(((y + row) * width + x) * 4, ((y + row) * width + x + cw) * 4), row * cw * 4);
  } else {
    for (let row = 0; row < ch; row++) for (let col = 0; col < cw; col++) {
      let sum = 0;
      for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) sum += data[((y + row * k + dy) * width + x + col * k + dx) * 4 + 1];
      const i = (row * cw + col) * 4;
      out[i] = out[i + 1] = out[i + 2] = sum / (k * k);
      out[i + 3] = 255;
    }
  }
  return { data: out, width: cw, height: ch };
}

/** Which of 32 x 32 points of a code are dark: enough to tell that the same code is still showing. */
function signature({ data, width, height }, x, y, w, h) {
  const values = new Uint8Array(1024);
  let sum = 0;
  for (let i = 0; i < 1024; i++) {
    const px = Math.min(width - 1, Math.max(0, Math.round(x + (((i & 31) + 0.5) * w) / 32)));
    const py = Math.min(height - 1, Math.max(0, Math.round(y + (((i >> 5) + 0.5) * h) / 32)));
    sum += values[i] = data[(py * width + px) * 4 + 1];
  }
  const mean = sum / 1024;
  return values.map((v) => (v > mean ? 1 : 0));
}
// two different codes differ at about half the points; the same one, filmed again, at a few
const unchanged = (a, b) => {
  let n = 0;
  for (let i = 0; i < a.length; i++) n += a[i] ^ b[i];
  return n < a.length * 0.12;
};

const quick = { ...options, tryHarder: false, maxNumberOfSymbols: 1 };
const harder = { ...options, maxNumberOfSymbols: 1 };

/** Reads the codes at these spots of the frame. */
async function readSpots(frame, spots) {
  const W = frame.displayWidth || frame.width, H = frame.displayHeight || frame.height;
  const areas = spots.map((s) => {
    const pad = Math.max(s.w, s.h) * 0.12, x = Math.max(0, Math.floor(s.x - pad)), y = Math.max(0, Math.floor(s.y - pad));
    return { x, y, w: Math.min(W - x, Math.ceil(s.w + 2 * pad)), h: Math.min(H - y, Math.ceil(s.h + 2 * pad)) };
  });
  const left = Math.min(...areas.map((a) => a.x)), top = Math.min(...areas.map((a) => a.y));
  const right = Math.max(...areas.map((a) => a.x + a.w)), bottom = Math.max(...areas.map((a) => a.y + a.h));
  // one reading of the camera's pixels for all of them
  const all = await pixels(frame, left, top, right - left, bottom - top);
  const results = [];
  for (const [i, spot] of spots.entries()) {
    const a = areas[i];
    const x = a.x - all.x, y = a.y - all.y, w = Math.min(a.w, all.width - x), h = Math.min(a.h, all.height - y);
    if (w < 20 || h < 20 || x < 0 || y < 0) { results.push({ id: spot.id }); continue; }
    const now = signature(all, spot.x - all.x, spot.y - all.y, spot.w, spot.h);
    if (spot.sig && unchanged(spot.sig, now)) { results.push({ id: spot.id, same: true }); continue; }
    const k = Math.ceil(Math.max(w, h) / CROP_SIDE), image = cut(all, x, y, w, h, k);
    let [hit] = await readBarcodes(image, quick);
    // looking harder costs several times as much: only for a code that keeps failing
    if (!hit && spot.misses >= 2) [hit] = await readBarcodes(image, harder);
    if (!hit) { results.push({ id: spot.id }); continue; }
    const here = box(hit, 1 / k, a.x, a.y);
    results.push({ id: spot.id, bytes: hit.bytes, box: here, pitch: pitch(hit, here), sig: signature(all, here.x - all.x, here.y - all.y, here.w, here.h) });
  }
  return results;
}

/** Looks over the whole picture for codes. */
async function search(frame) {
  const W = frame.displayWidth || frame.width, H = frame.displayHeight || frame.height;
  const all = await pixels(frame, 0, 0, W, H);
  // A large code filmed off a screen often fails at full size (pixel grid, moire) and reads when
  // shrunk, so when nothing is found the picture is tried smaller, a different size each time.
  let k = Math.ceil(Math.max(W, H) / SEARCH_SIDE);
  let hits = await readBarcodes(k === 1 ? all : cut(all, 0, 0, all.width, all.height, k), { ...options, maxNumberOfSymbols: 32 });
  if (!hits.length) {
    k *= 2 + (turn++ & 1);
    hits = await readBarcodes(cut(all, 0, 0, all.width, all.height, k), { ...options, maxNumberOfSymbols: 32 });
  }
  return hits.map((hit) => {
    const here = box(hit, 1 / k, 0, 0);
    return { bytes: hit.bytes, box: here, pitch: pitch(hit, here), sig: signature(all, here.x, here.y, here.w, here.h) };
  });
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  if (data.wasm) return void prepareZXingModule({ overrides: { wasmBinary: data.wasm } });
  queue = queue.then(async () => {
    const began = performance.now();
    let result = { codes: [], pitch: 0, span: 0 }, error = null;
    try {
      result = data.spots ? { results: await readSpots(data.frame, data.spots) }
        : data.search ? { found: await search(data.frame) }
        : await scan(data.frame);
    } catch (e) { error = String(e); }
    data.frame.close();
    self.postMessage({ ...result, error, pixels: via, ms: performance.now() - began });
  });
};
