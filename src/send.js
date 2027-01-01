// send: folder -> protocol.encode -> an endless series of QR pictures on screen, or a saved video
import { encode } from "./protocol.js";
import { limit, SPEEDS, BORDER, qr, grid, size as sizeOf, origin, frameAt } from "./layout.js";
// experiment knob, local/disk only: never honoured on the hosted site
const localOnly = location.protocol === "file:" || location.hostname === "localhost" || location.hostname === "127.0.0.1";
if (localOnly && new URLSearchParams(location.search).has("dense")) limit.short = limit.long = Infinity; // as fine as the screen allows
import { mp4 } from "./mp4.js";
import { TEST_STEPS, AIM, receiveLink, testFrame, testStepAt } from "./testcard.js";

const $ = (id) => document.getElementById(id);
const input = $("input"), canvas = $("qr"), ctx = canvas.getContext("2d");
// The saved video has its own layout, whatever the Speed: it gets passed around in
// messaging apps, which shrink and recompress it hard. Measured: 648 pixels square at
// 5 pictures a second still reads after a 720p re-encode at 600 kbps.
const FILE = { tiles: 4, block: 340, level: "M", fps: 5, scale: 4 };
const LARGE = 1_000_000;
const INSET = 16; // css pixels between the frame and the codes, as in the stylesheet

let packed = null, name = "folder", cut = null;
let seq = 0, animation = 0, live = null, wake = null, recorder = null, job = 0, generation = 0;

// Phones cannot pick folders, so they pick files instead.
const folders = "webkitdirectory" in input && !/Android|iPhone|iPad|iPod/.test(navigator.userAgent);
input.webkitdirectory = folders;
if (!folders) {
  $("choose").textContent = "Choose files";
  input.setAttribute("aria-label", "Choose files");
  document.querySelector("#pick h1").textContent = "Send files";
  $("hint").hidden = $("files").hidden = true;
}
$("choose").onclick = () => { input.webkitdirectory = folders; input.click(); };
$("files").onclick = () => { input.webkitdirectory = false; input.click(); };
input.onchange = () => {
  prepare([...input.files].map((f) => [f.webkitRelativePath || f.name, f]));
  input.value = "";
};

// ---- drag and drop (walks dropped folders) ----
async function walk(entry, prefix, out) {
  if (entry.isFile) {
    out.push([prefix + entry.name, await new Promise((ok, no) => entry.file(ok, no))]);
    return;
  }
  const reader = entry.createReader();
  for (;;) {
    const batch = await new Promise((ok, no) => reader.readEntries(ok, no));
    if (!batch.length) return;
    for (const child of batch) await walk(child, prefix + entry.name + "/", out);
  }
}
addEventListener("dragover", (e) => { e.preventDefault(); document.body.classList.add("dragging"); });
addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dragging"); });
addEventListener("drop", async (e) => {
  e.preventDefault();
  document.body.classList.remove("dragging");
  if (!$("stage").hidden) return;
  // entries and files must be read before the first await
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  const plain = [...e.dataTransfer.files].map((f) => [f.webkitRelativePath || f.name, f]);
  if (!entries.length) return prepare(plain);
  try {
    const out = [];
    for (const entry of entries) await walk(entry, "", out);
    prepare(out);
  } catch {
    $("status").textContent = "Those files could not be read. Try choosing them instead.";
  }
});

// ---- prepare ----
const size = (n) => n < 1000 ? n + " bytes" : n < 1e6 ? Math.round(n / 1000) + " KB" : (n / 1e6).toFixed(1) + " MB";
function duration(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return s + (s === 1 ? " second" : " seconds");
  const m = Math.round(s / 60);
  if (m < 60) return m + (m === 1 ? " minute" : " minutes");
  return (m / 60).toFixed(1) + " hours";
}

async function prepare(list) {
  const say = (text) => { $("status").textContent = text; };
  if (!list.length) return say("That folder is empty.");
  const run = ++generation;
  const raw = list.reduce((n, [, f]) => n + f.size, 0);
  if (raw > 200e6) return say("That is too large to send this way. Choose something smaller.");
  say("Preparing…");
  $("start").disabled = $("save").disabled = true;
  try {
    const files = Object.create(null); // "constructor" and friends are ordinary file names
    for (let [path, file] of list) {
      while (path in files) path = "copy of " + path;
      files[path] = new Uint8Array(await file.arrayBuffer());
    }
    await new Promise((r) => setTimeout(r, 30)); // let "Preparing…" paint before zipping
    const next = await encode(files);
    if (run !== generation) return;
    packed = next;
    cut = null;
    seq = 0;

    const roots = new Set(list.map(([p]) => (p.includes("/") ? p.split("/")[0] : "")));
    const [root] = roots;
    name = roots.size === 1 && root ? root : list.length === 1 ? list[0][0] : list.length + " files";
    $("name").textContent = name;
    $("facts").dataset.size = size(raw);
    estimate();
    $("pick").hidden = true;
    $("ready").hidden = false;
    $("start").disabled = $("save").disabled = false;
    say("");
    $("start").focus();
  } catch (error) {
    say(error?.message === "too large"
      ? "That is too large to send this way. Choose something smaller."
      : "Those files could not be read. Try again.");
  }
}

// ---- drawing ----
// ---- speed ----
const narrow = () => matchMedia("(orientation: portrait) and (max-width: 600px)").matches;
const query = new URLSearchParams(location.search);
function setting() {
  // ?tiles=4&ms=33&block=1700&level=L in the address overrides the menu, for experiments
  const t = Number(query.get("tiles")), ms = Number(query.get("ms")), b = Number(query.get("block")), l = query.get("level");
  const [tiles0, ms0, block0, level0] = SPEEDS[$("speed").value] || SPEEDS.normal;
  const level = ["L", "M", "Q", "H"].includes(l) ? l : level0;
  const most = { L: 2938, M: 2316, Q: 1648, H: 1258 }[level]; // what a version-40 code holds, less our header
  return {
    tiles: [1, 4, 9, 16, 25].includes(t) ? t : tiles0, ms: ms >= 16 && ms <= 2000 ? ms : ms0,
    block: Math.min(most, Number.isInteger(b) && b >= 16 ? b : block0), level,
  };
}
$("speed").value = localStorage.getItem("speed") || (narrow() ? "steady" : "normal");
if (!SPEEDS[$("speed").value]) $("speed").value = "normal";
$("speed").onchange = () => { localStorage.setItem("speed", $("speed").value); estimate(); };

/** The prepared folder cut at this block size. */
function recut(block) {
  if (cut?.block !== block) { cut = packed.block === block ? packed : packed.withBlock(block); seq = 0; }
  return cut;
}
// share of shown codes a typical phone recording still yields, allowance for the fountain code included
const SPARE = 1.6;
/** What this screen will really show: codes per picture, and milliseconds each one stays. */
function onThisScreen(transfer, { tiles, ms, level }) {
  const dpr = devicePixelRatio || 1;
  const code = qr(transfer.frame(0), level).size;
  // the inside of the frame, where the codes will be
  const frame = $("frame");
  const shown = grid(tiles, code, (frame.clientWidth - 2 * INSET) * dpr, (frame.clientHeight - 2 * INSET) * dpr);
  // a slow device cannot build them faster than this, so do not pretend to
  const start = performance.now();
  for (let n = 1; n <= 4; n++) bitmap(transfer.frame(n), level);
  const each = (performance.now() - start) / 4;
  return { tiles: shown.tiles, ms: Math.max(ms, Math.ceil(shown.tiles * each * 1.5)) };
}
function estimate() {
  if (!packed) return;
  const chosen = setting(), transfer = recut(chosen.block);
  const { tiles, ms } = onThisScreen(transfer, chosen);
  const time = duration((transfer.blocks / tiles) * SPARE * ms + 1000);
  $("facts").textContent = $("facts").dataset.size + " · the transfer takes about " + time;
  $("warning").textContent = "This is a lot for a camera. Keep both devices still for about " + time + ".";
  $("warning").hidden = packed.bytes <= LARGE;
}

// ---- drawing ----
/** A code as a bitmap of one pixel per module. */
function bitmap(bytes, level) {
  const code = qr(bytes, level), n = code.size;
  const image = new ImageData(n, n), pixels = new Uint32Array(image.data.buffer);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) pixels[y * n + x] = code.get(y, x) ? 0xff000000 : 0xffffffff;
  const out = new OffscreenCanvas(n, n);
  out.getContext("2d").putImageData(image, 0, 0);
  return out;
}

/** Sizes a canvas for this layout at whole pixels per module; false when nothing fits. */
function fit(layout) {
  const box = $("stage").getBoundingClientRect(), dpr = devicePixelRatio || 1;
  Object.assign(layout, grid(layout.wanted, layout.modules, box.width * dpr, box.height * dpr));
  if (layout.scale < 2) return false;
  const [w, h] = sizeOf(layout.modules, layout.across, layout.down);
  canvas.width = w * layout.scale;
  canvas.height = h * layout.scale;
  canvas.style.width = canvas.width / dpr + "px";
  canvas.style.height = canvas.height / dpr + "px";
  return true;
}

function white(context) {
  context.fillStyle = "#fff";
  context.fillRect(0, 0, context.canvas.width, context.canvas.height);
  context.imageSmoothingEnabled = false;
}

/** The dark frame around the whole picture. */
function border(context, scale) {
  const { width, height } = context.canvas, t = BORDER * scale;
  context.fillStyle = "#000";
  for (const [x, y, w, h] of [[0, 0, width, t], [0, height - t, width, t], [0, 0, t, height], [width - t, 0, t, height]]) context.fillRect(x, y, w, h);
}

/** One large still code: what the other camera is lined up with. A saved video carries its own frame. */
function aimPicture(context, scale, framed) {
  white(context);
  if (framed) border(context, scale);
  const code = bitmap(AIM, "M"), { width, height } = context.canvas;
  const k = Math.floor((Math.min(width, height) * 0.6) / code.width);
  context.drawImage(code, (width - code.width * k) >> 1, (height - code.width * k) >> 1, code.width * k, code.width * k);
}

function paint(context, code, i, { modules, across, scale }) {
  const [x, y] = origin(modules, across, i);
  context.drawImage(code, x * scale, y * scale, modules * scale, modules * scale);
}

/** Shows codes until closed. source(t) gives the layout now and the frame for each tile. */
function animate(source) {
  const ready = new Map(); // frames built ahead of time, so a change never waits
  let drawn = [], layout = null, start = null;
  live = () => { layout = null; }; // the window changed: lay out again
  const tick = (now) => {
    animation = requestAnimationFrame(tick); // pictures change only between display refreshes
    start ??= now;
    const t = now - start;
    const { key, tiles: wanted, level, frame, number, label } = source(t);
    if (layout?.key !== key) {
      ready.clear();
      drawn = [];
      layout = { key, wanted, modules: qr(frame(number(t, 0, { tiles: wanted, across: 1 })), level).size };
      const fits = fit(layout);
      $("progress").textContent = fits ? label : "This window is too small for this speed. Make it bigger or choose a slower one.";
      if (!fits) { canvas.width = canvas.height = 0; return; }
      white(ctx);
    }
    if (layout.scale < 2) return;
    const get = (n) => {
      if (!ready.has(n)) ready.set(n, bitmap(frame(n), level));
      return ready.get(n);
    };
    const { tiles } = layout;
    let newest = 0;
    for (let i = 0; i < tiles; i++) {
      const n = number(t, i, layout);
      newest = Math.max(newest, n);
      if (drawn[i] === n) continue;
      paint(ctx, get(n), i, layout);
      ready.delete(drawn[i]);
      drawn[i] = n;
    }
    // build the coming frames in the time left over, a few milliseconds per refresh
    const spare = performance.now() + 6;
    for (let n = newest + 1; n <= newest + tiles && performance.now() < spare; n++) get(n);
    if (ready.size > tiles * 4) for (const n of ready.keys()) if (n <= newest - tiles) ready.delete(n); // skipped ones
  };
  animation = requestAnimationFrame(tick);
}

// ---- play and record ----
async function keepAwake() {
  try { wake = await navigator.wakeLock?.request("screen"); } catch { wake = null; }
  if ($("stage").hidden) wake?.release();
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !$("stage").hidden) keepAwake();
});
addEventListener("resize", () => { if (!$("stage").hidden) live?.(); else estimate(); });

// The frame is phone-shaped unless the owner turns it: most receivers are phones held upright.
function shape() {
  const wide = innerWidth > innerHeight, tall = wide && localStorage.getItem("shape") !== "wide";
  document.body.classList.toggle("tall", tall);
  $("shape").hidden = !wide;
  $("shape").textContent = tall ? "Landscape" : "Portrait";
}
$("shape").onclick = () => {
  localStorage.setItem("shape", document.body.classList.contains("tall") ? "wide" : "tall");
  shape();
  if (!$("stage").hidden) live?.(); else estimate();
};
addEventListener("resize", shape);
shape();

// a small still code is always inside the frame: a phone camera that scans it opens the receive page,
// and the receive page lines itself up on the same code
function drawStill() {
  const still = $("still"), code = bitmap(new TextEncoder().encode(receiveLink()), "M"), context = still.getContext("2d");
  still.width = still.height = code.width * 10;
  context.imageSmoothingEnabled = false;
  context.drawImage(code, 0, 0, still.width, still.width);
}
drawStill();

function open() {
  $("status").textContent = "";
  $("stop").textContent = "Stop";
  $("stop").hidden = false;
  $("page").hidden = $("still").hidden = true;
  $("stage").hidden = false;
  document.body.classList.add("playing");
  keepAwake();
  $("stop").focus();
}

function close() {
  job++;
  cancelAnimationFrame(animation);
  live = null;
  if (recorder) {
    const r = recorder;
    recorder = null;
    r.onstop = null; // cancelled: nothing to save
    if (r.state !== "inactive") r.stop();
    r.stream.getTracks().forEach((t) => t.stop());
  }
  wake?.release().catch(() => {});
  wake = null;
  $("stage").hidden = $("stop").hidden = true;
  $("page").hidden = $("still").hidden = false;
  $("progress").textContent = "";
  canvas.width = canvas.height = 0;
  document.body.classList.remove("playing");
}

// back to choosing, for the next folder
$("another").onclick = () => {
  generation++; // drops a folder still being prepared
  packed = null; cut = null;
  $("ready").hidden = true;
  $("pick").hidden = false;
  $("status").textContent = "";
  $("choose").focus();
};

$("stop").onclick = () => { close(); ($("ready").hidden ? $("test") : $("start")).focus(); };
addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("stage").hidden) $("stop").click(); });

$("start").onclick = () => {
  const chosen = setting(), { tiles, level, block } = chosen;
  const transfer = recut(block), base = seq;
  const { ms } = onThisScreen(transfer, chosen);
  open();
  // frame numbers only ever go up, so every picture is useful to the receiver
  animate(() => ({
    key: "send" + tiles, tiles, level, frame: transfer.frame,
    number: (t, i, grid) => { const n = base + frameAt(t, i, grid.tiles, ms, grid.across); seq = Math.max(seq, n + 1); return n; },
    label: "Keep the frame in view",
  }));
};

// steps through every speed, so the receiving device can say which one it can read
$("test").onclick = () => {
  let shown = 1; // codes per picture on this screen, told to the receiver in every test frame
  open();
  animate((now) => {
    const { step, cycle, since } = testStepAt(now);
    const [tiles, ms, block, level] = TEST_STEPS[step];
    return {
      key: "test" + cycle + "." + step, tiles, level,
      frame: (n) => testFrame(step, n, block, shown),
      number: (t, i, grid) => { shown = grid.tiles; return cycle * 65536 + frameAt(t - now + since, i, grid.tiles, ms, grid.across); },
      label: "Camera test. Record for about 25 seconds.",
    };
  });
};

// ---- save as video ----
function download(blob, extension) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name.replace(/[^\w. -]+/g, "-") + "-sharefolder." + extension;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  close();
  $("status").textContent = "Video saved.";
}

/** Pictures in the saved video: well over what is strictly needed, so a reader can lose some. */
const pictures = (blocks) => Math.max(12, Math.ceil((blocks * 1.8) / FILE.tiles) + 4);
const saving = (n, count) => { $("progress").textContent = "Saving video… " + Math.floor((n / count) * 100) + "%. Keep this tab open."; };

/** Picture n of the saved video: about a second of the still frame, then the codes. */
function savedPicture(context, transfer, n, layout) {
  if (n < FILE.fps) return aimPicture(context, layout.scale, true);
  white(context);
  border(context, layout.scale);
  for (let i = 0; i < FILE.tiles; i++) paint(context, bitmap(transfer.frame((n - FILE.fps) * FILE.tiles + i), FILE.level), i, layout);
}

/** Encodes picture by picture into an MP4: exact frames, and much quicker than real time. */
async function encodeMp4(transfer) {
  if (!window.VideoEncoder) return false;
  const modules = qr(transfer.frame(0), FILE.level).size;
  const layout = { modules, across: 2, scale: FILE.scale };
  const width = sizeOf(modules, 2, 2)[0] * FILE.scale; // even, so fine for 4:2:0
  const config = { codec: "avc1.640028", width, height: width, framerate: FILE.fps, bitrate: 6_000_000, avc: { format: "avc" } };
  try { if (!(await VideoEncoder.isConfigSupported(config)).supported) return false; } catch { return false; }
  const run = ++job;
  const picture = new OffscreenCanvas(width, width), context = picture.getContext("2d");
  const chunks = [];
  let description = null, failed = false;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      chunks.push({ data, key: chunk.type === "key" });
      if (meta?.decoderConfig?.description) description = new Uint8Array(meta.decoderConfig.description);
    },
    error: () => { failed = true; },
  });
  encoder.configure(config);
  const count = pictures(transfer.blocks) + FILE.fps;
  for (let n = 0; n < count && !failed && run === job; n++) {
    savedPicture(context, transfer, n, layout);
    const frame = new VideoFrame(picture, { timestamp: (n * 1e6) / FILE.fps, duration: 1e6 / FILE.fps });
    encoder.encode(frame, { keyFrame: n % FILE.fps === 0 });
    frame.close();
    if (encoder.encodeQueueSize > 4 || n % 8 === 0) { saving(n, count); await new Promise((r) => setTimeout(r)); }
    while (encoder.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 5));
  }
  if (run !== job) { encoder.close(); return true; } // cancelled
  try { await encoder.flush(); encoder.close(); } catch { failed = true; }
  if (failed || !description) return false;
  download(mp4(chunks, { width, height: width, fps: FILE.fps, description }), "mp4");
  return true;
}

const TYPES = ["video/mp4;codecs=avc1.640028", "video/mp4", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];

/** The fallback without VideoEncoder: record the canvas in real time. */
function record(transfer) {
  const type = window.MediaRecorder && canvas.captureStream && TYPES.find((t) => MediaRecorder.isTypeSupported(t));
  if (!type) { close(); $("status").textContent = "This browser cannot save video. Use Start video instead."; return; }
  const modules = qr(transfer.frame(0), FILE.level).size;
  const layout = { modules, across: 2, scale: FILE.scale };
  canvas.width = canvas.height = sizeOf(modules, 2, 2)[0] * FILE.scale;
  canvas.style.width = canvas.style.height = "min(70vmin, 100%, " + canvas.width + "px)";
  const stream = canvas.captureStream(30);
  recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 8_000_000 });
  const parts = [];
  recorder.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  recorder.onstop = () => download(new Blob(parts, { type }), type.includes("mp4") ? "mp4" : "webm");
  recorder.start(1000);
  const count = pictures(transfer.blocks) + FILE.fps, r = recorder;
  let n = 0;
  const step = () => {
    if (recorder !== r) return;
    if (n === count) return r.stop();
    savedPicture(ctx, transfer, n, layout);
    saving(n++, count);
    setTimeout(step, 1000 / FILE.fps);
  };
  step();
}

$("save").onclick = async () => {
  const transfer = packed.block === FILE.block ? packed : packed.withBlock(FILE.block);
  open();
  $("stop").textContent = "Cancel";
  canvas.width = canvas.height = 0;
  saving(0, 1);
  if (!(await encodeMp4(transfer)) && !$("stage").hidden) record(transfer);
};
