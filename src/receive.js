// receive: camera or video file -> decode engine (workers) -> Collector -> zip download
// The camera is recorded while it is read live; if live reading does not finish the job,
// the recording is read again frame by frame, with all the time it needs.
import { unzipSync } from "fflate";
import { Collector } from "./protocol.js";
import { stats, idle, offer, warm, forget, grab, readVideo } from "./engine.js";
import { TestCard, CYCLE_MS, STEP_MS, advise, isAim } from "./testcard.js";

const $ = (id) => document.getElementById(id);
const video = $("video");
const collector = new Collector();
let card = new TestCard();
const RECORD_LIMIT = 400e6; // bytes of recording kept in memory
const SLOWER = "Choose Steady on the sending screen if this keeps happening.";
window.sharefolderStats = stats; // for test rigs

let generation = 0, stream = null, finished = false, done = null, newest = 0, first = 0;
let size_ = { pitch: [], span: [] }; // how large the codes were in the pictures
let tally = { frames: 0, codes: 0, aspect: 0 }; // pictures read and codes found in them

const say = (text) => { $("status").textContent = text; };

function progress(share = collector.total ? collector.count / collector.total : 0) {
  const percent = Math.min(100, Math.floor(share * 100));
  if ($("percent").value !== percent + "%") {
    $("bar").value = percent;
    $("percent").value = percent + "%";
  }
}

/** Takes the codes read from one picture. */
function sink(codes) {
  if (codes.picture) tally.frames++;
  if (codes.present) seenAt = Date.now(); // codes still showing, already read
  tally.codes += codes.length;
  if (codes.aspect) tally.aspect = codes.aspect;
  if (codes.pitch) { size_.pitch.push(codes.pitch); size_.span.push(codes.span); }
  for (const bytes of codes) {
    seenAt = Date.now();
    if (isAim(bytes)) { aimed = seenAt; continue; }
    if (card.add(bytes)) continue;
    const before = collector.count;
    collector.add(bytes);
    if (collector.count !== before) { newest = Date.now(); if (!before) first = newest; }
  }
}

/** Stop whatever is running and return the token of the new run. */
function halt() {
  generation++;
  done = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  video.pause();
  video.srcObject = null;
  $("finish").hidden = true;
  return generation;
}

async function finish(run) {
  progress(1);
  stream?.getTracks().forEach((t) => t.stop());
  video.pause();
  try {
    const zip = await collector.zip();
    if (run !== generation) return;
    // list the names without inflating anything: a small zip can unpack to gigabytes
    const paths = [], sizes = new Map();
    unzipSync(zip, { filter: (entry) => { if (!entry.name.endsWith("/")) { paths.push(entry.name); sizes.set(entry.name, entry.originalSize); } return false; } });
    const top = paths[0]?.includes("/") ? paths[0].split("/")[0] : "";
    const name = top && paths.every((p) => p.startsWith(top + "/")) ? top : "sharefolder";
    halt();
    finished = true;
    $("download").href = URL.createObjectURL(new Blob([zip], { type: "application/zip" }));
    $("download").download = name + ".zip";
    // how much arrived, how long it took from the first code read to the last, and the speed
    const seconds = Math.max(0.1, (newest - first) / 1000), kb = zip.length / 1000;
    const amount = kb < 1000 ? (kb < 10 ? kb.toFixed(1) : Math.round(kb)) + " KB" : (kb / 1000).toFixed(1) + " MB";
    const rate = kb / seconds, speed = rate < 1000 ? (rate < 10 ? rate.toFixed(1) : Math.round(rate)) + " KB/s" : (rate / 1000).toFixed(2) + " MB/s";
    $("facts").textContent = (name === "sharefolder" ? "" : name + " · ") + paths.length + (paths.length === 1 ? " file" : " files")
      + " · " + amount + " in " + (seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)) + " s · " + speed;
    list(zip, paths, sizes, top && name === top ? top + "/" : "");
    offerShare(zip, paths, sizes, name);
    $("pick").hidden = $("scan").hidden = true;
    $("done").hidden = false;
    say("");
    report();
    $("download").focus();
  } catch {
    collector.reset();
    fail("The folder did not arrive intact. Please try again.");
  }
}

// ---- hand the files to another app on this phone (WhatsApp, mail, ...) ----
// Chrome on Android only passes on file kinds it knows, by both name and type; anything else it refuses,
// zips included. So text of any other kind goes as .txt, and a file that is neither is left to the zip.
const SHARE_TYPES = { txt: "text/plain", csv: "text/csv", html: "text/html", htm: "text/html", css: "text/css", pdf: "application/pdf",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
  mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4" };
const SHARE_FILES = 10, SHARE_BYTES = 50_000_000;
const isText = (bytes) => { try { new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, 65536)); return !bytes.subarray(0, 65536).includes(0); } catch { return false; } };
/** Shows Share when this browser can pass the files on: the files themselves when it accepts them, else the zip. */
function offerShare(zip, paths, sizes, name) {
  const button = $("share");
  button.hidden = true;
  if (!navigator.canShare) return;
  const sets = [];
  try {
    if (paths.length <= SHARE_FILES && paths.reduce((sum, p) => sum + sizes.get(p), 0) <= SHARE_BYTES) {
      const inside = unzipSync(zip);
      const files = paths.map((p) => {
        const base = p.split("/").pop(), type = SHARE_TYPES[base.split(".").pop().toLowerCase()];
        if (type) return new File([inside[p]], base, { type });
        return isText(inside[p]) ? new File([inside[p]], base + ".txt", { type: "text/plain" }) : null;
      });
      if (files.every(Boolean)) sets.push(files);
    }
  } catch { /* the zip alone, then */ }
  sets.push([new File([zip], name + ".zip", { type: "application/zip" })]);
  const files = sets.find((set) => navigator.canShare({ files: set }));
  if (!files) return;
  button.hidden = false;
  button.onclick = async () => {
    try { await navigator.share({ files }); }
    catch (e) { if (e.name !== "AbortError") say("This phone would not share it (" + e.name + "). Use Save folder instead."); }
  };
}

// ---- look inside before saving ----
// SVG is deliberately not previewed: it is active content from an untrusted archive.
const IMAGES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", ico: "image/x-icon", avif: "image/avif" };
const PREVIEW_MAX = 5_000_000, TEXT_MAX = 200_000;
const size = (n) => n < 1000 ? n + " bytes" : n < 1e6 ? Math.round(n / 1000) + " KB" : (n / 1e6).toFixed(1) + " MB";
let shown = null;

function list(zip, paths, sizes, prefix) {
  const ul = $("files");
  ul.replaceChildren();
  for (const path of [...paths].sort()) {
    const li = document.createElement("li"), button = document.createElement("button"), meta = document.createElement("span");
    button.type = "button";
    button.textContent = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    meta.textContent = size(sizes.get(path));
    button.onclick = () => {
      ul.querySelector("[aria-current]")?.removeAttribute("aria-current");
      button.setAttribute("aria-current", "true");
      preview(zip, path, sizes.get(path), button.firstChild.textContent); // not the size span
    };
    button.append(meta);
    li.append(button);
    ul.append(li);
  }
}

function preview(zip, path, bytes, label) {
  const image = $("previewImage"), text = $("previewText"), note = $("previewNote");
  image.hidden = text.hidden = note.hidden = true;
  if (shown) URL.revokeObjectURL(shown);
  shown = null;
  $("previewName").textContent = label + " · " + size(bytes);
  $("preview").hidden = false;
  const tell = (message) => { note.textContent = message; note.hidden = false; };
  // on a phone the preview starts below the fold: bring it into view
  const reveal = () => $("preview").scrollIntoView({ block: "nearest" });
  requestAnimationFrame(reveal);
  if (bytes > PREVIEW_MAX) return tell("Too large to show here. Save the folder to open it.");
  if (bytes === 0) return tell("This file is empty.");
  let data;
  try { data = unzipSync(zip, { filter: (entry) => entry.name === path })[path]; } catch { return tell("This file could not be opened."); }
  const type = IMAGES[path.split(".").pop().toLowerCase()];
  if (type) {
    shown = URL.createObjectURL(new Blob([data], { type }));
    image.onload = reveal;
    image.src = shown; image.alt = label; image.hidden = false;
    return;
  }
  try {
    // stream: a character cut in half at the limit is held back, not taken for binary
    const content = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, TEXT_MAX), { stream: data.length > TEXT_MAX });
    if (content.includes("\0")) throw new Error("binary");
    text.textContent = content + (data.length > TEXT_MAX ? "\n…" : "");
    text.scrollTop = 0;
    text.hidden = false;
  } catch { tell("This kind of file cannot be shown here. Save the folder to open it."); }
}

function begin() {
  const run = halt();
  forget();
  shot = null;
  $("diag").hidden = true;
  card = new TestCard();
  $("pick").classList.add("busy");
  $("card").hidden = true;
  progress();
  return run;
}

function fail(text) {
  halt();
  $("scan").hidden = true;
  $("pick").classList.remove("busy");
  say(text);
  report();
}

function incomplete() {
  if (!collector.total) return fail("No code could be read. Hold still, fill the frame, or choose Steady on the sending screen.");
  const missing = collector.missing;
  fail(missing + " of " + collector.total + (missing === 1 ? " piece is" : " pieces are") + " still missing. Record again, or open another recording of the same transfer, to add them. " +
    (collector.count < collector.total / 5 ? "A slower speed will help this camera (that starts over)." : ""));
}

/** Reads a whole recording or file, then shows what came of it. */
async function process(run, blob, label, camera, live) {
  $("scan").hidden = false;
  video.hidden = $("viewfinder").hidden = true;
  say(label);
  progress(0);
  card = new TestCard(); // the recording holds everything the live view saw
  if (!camera) size_ = { pitch: [], span: [] };
  tally = { frames: 0, codes: 0, aspect: 0 };
  let info;
  try {
    info = await readVideo(blob, { sink, progress, stop: () => run !== generation || collector.complete });
  } catch {
    if (run !== generation) return;
    return fail("This file could not be read. Try another video.");
  }
  if (run !== generation) return;
  window.sharefolderStats.last = info;
  if (camera) Object.assign(camera, { recording: blob.type.split(";")[0] + " " + (blob.size / 1e6).toFixed(0) + " MB" });
  if (collector.complete) return finish(run);
  if (card.started) return showCard(info, camera, live);
  incomplete();
}

// ---- camera test result ----
const middle = (list) => [...list].sort((a, b) => a - b)[list.length >> 1] || 0;

/** info: the video that was read; camera and live: only when it was recorded here. */
async function showCard(info, camera, live) {
  const results = card.results(), seenLive = live?.results();
  const speed = (name) => name[0].toUpperCase() + name.slice(1);
  $("advice").textContent = advise(results);
  const row = (cells, tag) => {
    const tr = document.createElement("tr");
    for (const cell of cells) tr.append(Object.assign(document.createElement(tag), { textContent: cell }));
    return tr;
  };
  $("heads").replaceChildren(...row(["Speed", "Recording", ...(seenLive ? ["Live"] : []), "Rate"], "th").children);
  const percent = (r) => Math.round(r.share * 100) + "%";
  $("results").replaceChildren(...results.map((r, i) =>
    row([speed(r.name), percent(r), ...(seenLive ? [percent(seenLive[i])] : []), r.rate.toFixed(1) + " KB/s"], "td")));
  const read = info.frames + " of " + info.total + " recorded frames read" + (info.error ? " (decoder stopped: " + info.error + ")" : "");
  const extra = ["sharefolder test", (camera?.width || info.width) + "x" + (camera?.height || info.height), read,
    ...results.map((r, i) => r.name + " " + percent(r) + (seenLive ? " (live " + percent(seenLive[i]) + ")" : "") + " " + r.rate.toFixed(1)),
    "tiles and pictures seen: " + card.coverage().join(", ")];
  halt();
  $("scan").hidden = $("pick").hidden = true;
  $("card").hidden = false;
  say("");
  report(extra);
}

// ---- what happened, for the Details line ----
let shot = null; // the camera as granted, and what it delivered
let aimed = 0, seenAt = 0; // when the aiming code, and when any code, was last read
const AGENT = navigator.userAgent;
/** The browser in two or three words. */
function browser() {
  const version = (re) => AGENT.match(re)?.[1] || "";
  if (/iPhone|iPad|iPod/.test(AGENT)) return "iOS " + version(/OS (\d+[_\d]*)/).replaceAll("_", ".") + (/CriOS/.test(AGENT) ? " Chrome " + version(/CriOS\/(\d+)/) : " Safari " + version(/Version\/([\d.]+)/));
  const name = /Firefox\//.test(AGENT) ? "Firefox " + version(/Firefox\/(\d+)/) : /Chrome\//.test(AGENT) ? "Chrome " + version(/Chrome\/(\d+)/) : "Safari " + version(/Version\/([\d.]+)/);
  return (/Android/.test(AGENT) ? "Android " : /Mac/.test(AGENT) ? "macOS " : /Windows/.test(AGENT) ? "Windows " : "") + name;
}

/** What the reader has managed so far: taken when the live reading ends, so the recording pass does not hide it. */
const figures = (seconds) => ({ seconds, pictures: stats.frames, codes: stats.codes, ms: stats.ms, dropped: stats.dropped });

/** One line that says where the time went, to paste back. */
function details(extra = []) {
  const live = shot?.live, f = live || figures(0);
  return [...extra,
    ...(shot?.width ? [
      "camera " + (shot.label || "unnamed") + (shot.others?.length > 1 ? " (of " + shot.others.join(" / ") + ")" : ""),
      shot.width + "x" + shot.height + " at " + Math.round(shot.fps || 0) + " fps, asked " + shot.asked,
      (video.requestVideoFrameCallback ? shot.received : "?") + " frames from the camera, " + shot.tried + " read live" + (live?.seconds > 0 ? ", " + (live.pictures / live.seconds).toFixed(1) + " pictures/s" : ""),
      f.dropped + " dropped",
      "record " + shot.record,
    ] : []),
    (f.codes / Math.max(1, f.pictures)).toFixed(1) + " codes read per picture",
    Math.round(f.ms / Math.max(1, f.pictures)) + " ms of reading per picture",
    stats.workers + " workers on " + (navigator.hardwareConcurrency || "?") + " cores",
    stats.handover && stats.handover + (stats.pixels ? " read by " + stats.pixels : ""),
    stats.errors && stats.errors + " reader errors (" + stats.error.slice(0, 120) + ")",
    collector.block && collector.block + " B per code",
    size_.pitch.length && middle(size_.pitch).toFixed(1) + " px per module",
    size_.span.length && "codes span " + Math.round(middle(size_.span) * 100) + "% of the frame",
    browser(),
  ].filter(Boolean).join(" | ");
}

/** Shows that line under whatever the run ended with. */
function report(extra) {
  $("how").textContent = details(extra);
  $("copy").textContent = "Copy";
  $("diag").hidden = false;
}
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("how").textContent);
    $("copy").textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($("how")); // no clipboard here: selected, ready to copy by hand
  }
};

// ---- camera ----
// 1080p at 60 opens at once and every picture is quick to read; ?cam=4k asks for the larger sizes first,
// which costs two refused tries on a phone without them, half the pictures a second, and four times the reading
const DETAIL = [
  ["4K30", { width: { min: 3000, ideal: 3840 }, height: { ideal: 2160 }, frameRate: { ideal: 30 } }],
  ["1440p30", { width: { min: 2200, ideal: 2560 }, height: { ideal: 1440 }, frameRate: { ideal: 30 } }],
];
const ASK = [
  ...(new URLSearchParams(location.search).get("cam") === "4k" ? DETAIL : []),
  ["1080p60", { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } }],
];

/** Applies a camera control where the device offers it (Android mostly); silent elsewhere. */
async function tune(track, want, extra = {}) {
  const [[name, value]] = Object.entries(want);
  if (!track?.getCapabilities?.()[name]?.includes(value)) return false;
  try { await track.applyConstraints({ advanced: [{ ...want, ...extra }] }); return true; } catch { return false; }
}

let focusing = false;
async function refocus(point) {
  const track = stream?.getVideoTracks()[0];
  if (focusing || !track) return;
  focusing = true;
  if (await tune(track, { focusMode: "single-shot" }, point ? { pointsOfInterest: [point] } : {})) {
    await new Promise((r) => setTimeout(r, 1200));
    await tune(track, { focusMode: "continuous" });
  }
  focusing = false;
}
video.onclick = (e) => {
  const box = video.getBoundingClientRect();
  refocus({ x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height });
};

async function openCamera() {
  let failure;
  for (const [asked, video] of ASK) {
    try {
      let media = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, resizeMode: { ideal: "none" }, ...video } });
      // the cameras can only be named once one has been allowed
      const inputs = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((d) => d.kind === "videoinput");
      // ?camera=2 picks the second camera on the back, for experiments
      const wanted = Number(new URLSearchParams(location.search).get("camera"));
      const backs = inputs.filter((d) => /back|rear|environment/i.test(d.label));
      const pick = wanted > 0 && (backs.length ? backs : inputs)[wanted - 1];
      if (pick) {
        media.getTracks().forEach((t) => t.stop());
        media = await navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: { exact: pick.deviceId }, ...video } });
      }
      const track = media.getVideoTracks()[0];
      // a camera that opened slower than it can be is asked once more for 60 pictures a second
      if (track.getSettings().frameRate < 50) await track.applyConstraints({ ...video, frameRate: { min: 50, ideal: 60 } }).catch(() => {});
      for (const want of [{ focusMode: "continuous" }, { exposureMode: "continuous" }, { whiteBalanceMode: "continuous" }]) await tune(track, want);
      return { media, asked, label: track.label, others: inputs.map((d) => d.label || "unnamed") };
    } catch (error) {
      failure = error;
      if (error.name === "NotAllowedError") break;
    }
  }
  throw failure;
}
// the hardware H.264 encoder keeps up with 60 pictures a second; level 4.2 is what 1080p60 needs
const RECORD_TYPES = ["video/mp4;codecs=avc1.640033", "video/mp4;codecs=avc1.64002a", "video/mp4;codecs=avc1.640028", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"];

function recordStream(media, onFull) {
  const type = window.MediaRecorder && RECORD_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
  if (!type) return null;
  let recorder;
  try { recorder = new MediaRecorder(media, { mimeType: type, videoBitsPerSecond: media.getVideoTracks()[0].getSettings().width > 3000 || media.getVideoTracks()[0].getSettings().height > 3000 ? 45_000_000 : 30_000_000 }); } catch { return null; }
  const parts = [];
  let size = 0;
  recorder.ondataavailable = (e) => {
    if (!e.data.size) return;
    parts.push(e.data);
    if ((size += e.data.size) > RECORD_LIMIT) onFull();
  };
  try { recorder.start(1000); } catch { return null; }
  if (shot) shot.record = type.split(";")[0] + " " + (type.split("codecs=")[1] || "");
  return () => new Promise((resolve) => {
    recorder.onstop = () => resolve(new Blob(parts, { type }));
    if (recorder.state === "inactive") resolve(new Blob(parts, { type })); else recorder.stop();
  });
}

$("camera").onclick = async () => {
  if (finished) return;
  if (typeof OffscreenCanvas === "undefined") return say("This browser is too old to read codes. Update it, or use another device.");
  const run = begin();
  $("scan").hidden = false;
  video.hidden = false;
  $("viewfinder").hidden = false;
  say("Starting the camera…");
  try {
    warm().catch(() => {}); // the readers load while the camera opens
    const { media, asked, label, others } = await openCamera();
    shot = { asked, label, others, record: "none" };
    if (run !== generation) return media.getTracks().forEach((t) => t.stop());
    stream = media;
    video.srcObject = media;
    await video.play();
  } catch (error) {
    if (run !== generation) return;
    return fail(error?.name === "NotAllowedError"
      ? "Camera access was blocked. Allow it in your browser, or open a video file."
      : "No camera is available. Open a video file instead.");
  }
  say("Fit the framed picture inside these corners.");
  aimed = seenAt = 0;
  let focused = Date.now();
  const settings = stream.getVideoTracks()[0].getSettings();
  const camera = Object.assign(shot, { width: video.videoWidth, height: video.videoHeight, fps: settings.frameRate, received: 0, tried: 0 });
  tally = { frames: 0, codes: 0, aspect: 0 };
  let asked = false;
  let recording = recordStream(stream, full);
  // memory is full: while still lining up, simply start the recording afresh
  function full() {
    if (collector.count || card.started || Date.now() - aimed > 10000) { asked = true; return; }
    recording?.();
    recording = recordStream(stream, full);
  }
  done = () => { asked = true; };
  $("finish").hidden = !recording;
  const began = Date.now();
  newest = 0;
  let testing = 0, tried = 0, received = 0, firstFrame = 0, wake = null;
  try { wake = await navigator.wakeLock?.request("screen"); } catch { /* the screen may dim */ }
  size_ = { pitch: [], span: [] };
  // every picture the camera delivered, whether or not the live reader got to it
  const count = (_, meta) => {
    if (run !== generation || !video.srcObject) return;
    firstFrame ||= meta.presentedFrames;
    camera.received = received = meta.presentedFrames - firstFrame + 1;
    video.requestVideoFrameCallback(count);
  };
  video.requestVideoFrameCallback?.(count);

  // live reading: whatever the workers can keep up with, only to show progress and finish early
  while (run === generation && !collector.complete && !asked) {
    await new Promise((r) => { if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(r); else requestAnimationFrame(r); setTimeout(r, 200); });
    if (run !== generation) return;
    if (!video.videoWidth) continue;
    if (idle()) {
      const frame = await grab(video);
      if (offer(frame, (codes) => { if (run === generation) sink(codes); })) camera.tried = ++tried;
      else frame.close();
    } else stats.dropped++;
    progress();
    // a wide grid filmed by an upright phone wastes most of the picture
    const upright = video.videoHeight > video.videoWidth && tally.aspect > 1.3;
    const far = upright ? " Turn your phone sideways."
      : size_.span.length && Math.max(...size_.span.slice(-30)) < 0.5 ? " Move closer until the codes fill the picture." : "";
    $("viewfinder").classList.toggle("locked", Date.now() - seenAt < 1000);
    if (Date.now() - Math.max(seenAt, focused) > 2500) { focused = Date.now(); refocus(); }
    const aiming = Date.now() - aimed < 1500;
    const elapsed = (Date.now() - first) / 1000;
    const speed = collector.count > 1 && elapsed > 2 ? " " + ((collector.count * collector.block) / elapsed / 1000).toFixed(1) + " KB/s." : "";
    if (aiming) say("Lined up.");
    else if (card.started) {
      testing ||= Date.now();
      const left = Math.ceil((testing + CYCLE_MS + 2 * STEP_MS - Date.now()) / 1000);
      say("Recording the camera test: " + Math.max(0, left) + " seconds left. Hold still." + far);
      $("finish").hidden = true;
      if (left <= 0) break;
    } else if (newest && Date.now() - newest < 8000) say("Receiving. Hold steady." + speed + far);
    else if (Date.now() - Math.max(newest || began, aimed) > 8000) {
      say("Nothing new for a while. Keep the whole picture in view, or choose Steady on the sending screen.");
      // progress has stopped: read the recording properly
      if (newest && recording && Date.now() - newest > 20000) break;
    }
  }
  wake?.release().catch(() => {});
  if (run !== generation) return;
  camera.live = figures((Date.now() - began) / 1000);
  if (collector.complete) return finish(run);
  $("finish").hidden = true;
  done = null;
  camera.received = received;
  camera.tried = tried;
  const live = card.started ? card : null;
  if (!recording) return live ? showCard({ width: camera.width, height: camera.height, frames: tried, total: received }, camera) : incomplete();
  const blob = await recording();
  stream.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
  if (run !== generation) return;
  await process(run, blob, "Reading the recording…", camera, live);
};

$("finish").onclick = () => done?.();

// ---- video file ----
$("open").onclick = () => $("file").click();
$("file").onchange = async () => {
  const file = $("file").files[0];
  $("file").value = "";
  if (!file || finished) return;
  if (typeof OffscreenCanvas === "undefined") return say("This browser is too old to read codes. Update it, or use another device.");
  tally = { frames: 0, codes: 0, aspect: 0 };
  await process(begin(), file, "Reading the video…");
};

addEventListener("pagehide", () => stream?.getTracks().forEach((t) => t.stop()));
