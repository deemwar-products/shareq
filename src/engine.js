// engine.js: the decode engine. A pool of workers, and "read every frame of this video file".
import { demux } from "./demux.js";

// self-hosted decoder: without this the library fetches its wasm from a CDN
const wasm = new URL("zxing-wasm/reader/zxing_reader.wasm", import.meta.url).href;

export const stats = { frames: 0, jobs: 0, codes: 0, dropped: 0, ms: 0, errors: 0, workers: 0, error: "", pixels: "", handover: "" };
// Safari before 16.4 has no VideoFrame; some versions have it but cannot hand it to a worker or read it there
let bitmaps = !window.VideoFrame, framesWork = false;
let workers = null, waiters = [];
const free = [];

function start() {
  if (workers) return;
  const binary = fetch(wasm).then((r) => r.arrayBuffer());
  // every core but the one the page needs
  // (some phones report fewer cores than they have, hence at least three)
  const size = Math.max(3, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
  stats.workers = size;
  workers = Array.from({ length: size }, () => {
    const worker = new Worker(new URL("./scan.worker.js", import.meta.url));
    worker.ready = binary.then((b) => worker.postMessage({ wasm: b.slice(0) }));
    free.push(worker);
    return worker;
  });
}

export const idle = () => { start(); return free.length > 0; };
/** Resolves when a worker is free. */
export const whenIdle = () => (idle() ? Promise.resolve() : new Promise((r) => waiters.push(r)));
/** Starts the workers ahead of the first picture. */
export async function warm() {
  start();
  await Promise.all(workers.map((w) => w.ready));
}

/** Gives one worker one piece of work on a frame (given away); resolves to its answer. */
function ask(worker, message) {
  return worker.ready.then(async () => {
    let video = !!window.VideoFrame && message.frame instanceof VideoFrame;
    if (video && bitmaps) {
      const picture = await createImageBitmap(message.frame);
      message.frame.close();
      message.frame = picture;
      video = false;
    }
    stats.handover = video ? "VideoFrame" : "ImageBitmap";
    return new Promise((resolve) => {
    const failed = (text) => {
      stats.errors++;
      stats.error ||= text;
      // nothing has worked with a video frame yet: send plain pictures from now on
      if (video && !framesWork) bitmaps = true;
    };
    const done = (data) => {
      free.push(worker);
      waiters.shift()?.();
      resolve(data);
    };
    worker.onmessage = ({ data }) => {
      stats.jobs++;
      stats.ms += data.ms;
      if (data.pixels) stats.pixels = data.pixels;
      if (data.error) failed(data.error);
      else if (video) framesWork = true;
      done(data);
    };
    worker.onerror = (e) => { failed(e.message || "worker stopped"); done({}); };
    try {
      worker.postMessage(message, [message.frame]);
    } catch (e) {
      failed(String(e)); // this browser will not hand a video frame to a worker
      message.frame.close();
      done({});
    }
    });
  });
}

/** Reads all of a frame from a recording (VideoFrame or ImageBitmap, given away); resolves to the
 *  codes in it, as an array that also carries their size in the picture (.pitch, .span). */
export function scan(frame) {
  start();
  return ask(free.pop(), { frame }).then((data) => {
    const codes = data.codes || [];
    stats.frames++;
    stats.codes += codes.length;
    return Object.assign(codes, { pitch: data.pitch, span: data.span, aspect: data.aspect, picture: true });
  });
}

// ---- live reading: the codes of one picture are shared out among the workers ----
let spots = [], cursor = 0, ids = 0, searching = false, searched = 0, size = "";

const same = (a, b) => Math.abs(a.x + a.w / 2 - b.x - b.w / 2) < a.w / 2 && Math.abs(a.y + a.h / 2 - b.y - b.h / 2) < a.h / 2;

/** How large the codes are in the picture: pixels per module, the share of the frame they span, their shape. */
function measure(codes, pitches) {
  if (!spots.length) return codes;
  const left = Math.min(...spots.map((s) => s.x)), top = Math.min(...spots.map((s) => s.y));
  const wide = Math.max(...spots.map((s) => s.x + s.w)) - left, tall = Math.max(...spots.map((s) => s.y + s.h)) - top;
  const [w, h] = size.split("x").map(Number);
  pitches.sort((a, b) => a - b);
  return Object.assign(codes, { pitch: pitches[pitches.length >> 1] || 0, span: Math.max(wide, tall) / Math.min(w, h), aspect: wide / tall });
}

function takeSpots(results) {
  const codes = [], pitches = [];
  for (const r of results) {
    const spot = spots.find((s) => s.id === r.id);
    if (spot) spot.busy = false;
    if (r.same) codes.present = true;
    else if (r.bytes) {
      codes.push(r.bytes);
      pitches.push(r.pitch);
      // a code of quite another size where one was: a new picture layout, so look over all of it
      if (spot && (r.box.w < spot.w * 0.7 || r.box.w > spot.w * 1.4)) searched = 0;
      if (spot) Object.assign(spot, r.box, { sig: r.sig, misses: 0 });
    } else if (spot) spot.misses++;
  }
  spots = spots.filter((s) => s.misses < 8);
  return measure(codes, pitches);
}

function takeFound(found) {
  const codes = [], pitches = [];
  for (const f of found) {
    codes.push(f.bytes);
    pitches.push(f.pitch);
    const spot = spots.find((s) => same(s, f.box));
    if (spot) Object.assign(spot, f.box, { sig: f.sig, misses: 0 });
    else {
      spots.push({ id: ++ids, ...f.box, sig: f.sig, misses: 0 });
      searched = 0; // a search rarely finds every code at once: look again soon
    }
  }
  spots = spots.slice(-40);
  return measure(codes, pitches);
}

/**
 * A picture from the live camera. Every free worker takes a share of the codes known to be in it (and
 * now and then one looks over the whole picture for more). false: all busy, the frame is yours still.
 */
export function offer(frame, sink) {
  start();
  if (!free.length) { stats.dropped++; return false; }
  const shape = (frame.displayWidth || frame.width) + "x" + (frame.displayHeight || frame.height);
  if (shape !== size) { size = shape; spots = []; } // the phone was turned
  const jobs = [], now = performance.now();
  const failing = spots.filter((s) => s.misses >= 2).length;
  // look for codes not yet known: at once when there are none, soon when many are failing, else now and then
  if (!searching && (!spots.length || now - searched > (failing > spots.length / 4 ? 400 : 2500))) {
    searching = true;
    searched = now;
    jobs.push({ search: true });
  }
  if (spots.length) {
    // row by row, so that each worker's share is one band of the picture
    // a code one worker is still reading is not given to another: they would only do the same work
    const order = spots.filter((s) => !s.busy).sort((a, b) => Math.round((a.y - b.y) / (a.h / 2 || 1)) || a.x - b.x);
    const share = Math.ceil(spots.length / workers.length), shares = Math.ceil(order.length / share);
    for (let n = 0; n < shares && jobs.length < free.length; n++, cursor++) {
      const from = (cursor % shares) * share;
      const part = order.slice(from, from + share);
      part.forEach((s) => (s.busy = true));
      jobs.push({ spots: part.map(({ id, x, y, w, h, sig, misses }) => ({ id, x, y, w, h, sig, misses })) });
    }
  }
  if (!jobs.length) { stats.dropped++; return false; }
  stats.frames++;
  const taken = jobs.map(() => free.pop());
  dispatch(frame, jobs, taken, sink);
  return true;
}

async function dispatch(frame, jobs, taken, sink) {
  // one handle on the same picture for each worker (Safari's older path has no clone)
  const frames = [];
  for (let i = 1; i < jobs.length; i++) frames.push(frame.clone ? frame.clone() : await createImageBitmap(frame));
  frames.push(frame);
  jobs.forEach((job, i) => {
    ask(taken[i], { ...job, frame: frames[i] }).then((data) => {
      if (job.search) searching = false;
      if (!job.search) for (const { id } of job.spots) { const s = spots.find((x) => x.id === id); if (s) s.busy = false; }
      const codes = job.search ? takeFound(data.found || []) : takeSpots(data.results || []);
      stats.codes += codes.length;
      codes.picture = i === 0;
      sink(codes);
    });
  });
}

/** Forget where the codes were: a new run. */
export function forget() {
  spots = [];
  Object.assign(stats, { frames: 0, jobs: 0, codes: 0, dropped: 0, ms: 0, errors: 0, error: "", pixels: "" });
}

export async function grab(video) {
  if (!bitmaps) {
    try { return new VideoFrame(video); } catch { bitmaps = true; }
  }
  return createImageBitmap(video);
}

/**
 * Reads every frame of a video file or recording, as slowly as needed, none skipped.
 * sink(codes) takes what was read; stop() true ends early; progress(share) is 0..1.
 * Resolves to { frames, total, width, height, fps }.
 */
export async function readVideo(blob, hooks) {
  if (window.VideoDecoder) {
    try {
      const file = await demux(blob);
      if ((await VideoDecoder.isConfigSupported(file.config)).supported) {
        const info = { ...(await decodeSamples(file, hooks)), codec: file.config.codec };
        // a decoder that gave up part way must not pass for a short video: read it again, slowly
        if (!info.error || hooks.stop()) return info;
        console.warn("decoder stopped after", info.frames, "of", info.total, info.error);
        const again = await playThrough(blob, hooks).catch(() => null);
        return { ...info, again: again?.frames || 0 };
      }
    } catch (error) {
      console.warn("reading through the video element instead:", error);
    }
  }
  return { ...(await playThrough(blob, hooks)), codec: "video element" };
}

async function decodeSamples({ config, samples, read }, { sink, stop, progress }) {
  const frames = [];
  let next = 0, busy = 0, out = 0, done = 0, flushed = false, failed = null, wake = () => {};
  const decoder = new VideoDecoder({
    output: (frame) => { out++; frames.push(frame); wake(); },
    error: (e) => { failed = e; wake(); },
  });
  decoder.configure(config);
  try {
    while (!failed && !stop()) {
      while (frames.length && idle()) {
        busy++;
        scan(frames.shift()).then((codes) => { busy--; done++; sink(codes); progress(done / samples.length); wake(); });
      }
      // keep only a few decoded frames waiting: they hold the decoder's own memory
      if (next < samples.length && frames.length < 3 && decoder.decodeQueueSize < 6) {
        const s = samples[next++];
        decoder.decode(new EncodedVideoChunk({ type: s.key ? "key" : "delta", timestamp: s.time, data: await read(s) }));
        continue;
      }
      if (next === samples.length && !flushed) {
        flushed = "asked";
        decoder.flush().then(() => { flushed = true; wake(); }, (e) => { failed = e; wake(); });
      }
      if (flushed === true && !frames.length && !busy) break;
      await new Promise((r) => { wake = r; setTimeout(r, 10); });
    }
  } finally {
    frames.splice(0).forEach((f) => f.close());
    if (decoder.state !== "closed") decoder.close();
  }
  if (failed && !out) throw failed;
  while (busy) await new Promise((r) => { wake = r; setTimeout(r, 20); });
  const seconds = (samples.at(-1).time - samples[0].time) / 1e6;
  return { frames: out, total: samples.length, width: config.codedWidth, height: config.codedHeight, fps: seconds > 0 ? (samples.length - 1) / seconds : 0, error: failed ? String(failed.message || failed) : "" };
}

/** Without a usable VideoDecoder: play slowly, and hold the video while a frame is handed over. */
async function playThrough(blob, { sink, stop, progress }) {
  const video = document.createElement("video");
  video.muted = video.playsInline = true;
  const url = URL.createObjectURL(blob);
  let frames = 0, busy = 0;
  try {
    await new Promise((ok, no) => { video.onloadeddata = ok; video.onerror = no; video.src = url; video.load(); });
    video.playbackRate = 0.25;
    while (!stop() && !video.ended) {
      const shown = new Promise((r) => {
        video.onended = r;
        if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(r); else setTimeout(r, 60);
      });
      await video.play();
      await shown;
      video.pause();
      await whenIdle();
      busy++;
      frames++;
      scan(await grab(video)).then((codes) => { busy--; sink(codes); });
      if (Number.isFinite(video.duration)) progress(video.currentTime / video.duration);
    }
    while (busy) await new Promise((r) => setTimeout(r, 20));
    return { frames, total: frames, width: video.videoWidth, height: video.videoHeight, fps: 0 };
  } finally {
    URL.revokeObjectURL(url);
    video.removeAttribute("src");
  }
}
