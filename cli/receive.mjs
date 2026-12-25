#!/usr/bin/env node
// receive.mjs: decode a QR video (file, pipe, camera, stream URL) back into files.
import { spawn } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants, existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { unzipSync } from "fflate";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { Collector } from "../src/protocol.js";

const USAGE = `usage: receive.mjs <video|-|camera|url> [--out dir] [--force] [--device name] [--verbose]
  --out     where to restore, default "."
  --force   overwrite existing files
  --device  camera device (default "0" on macOS, /dev/video0 on Linux)`;

function inputArgs(source, device) {
  if (source === "-") return ["-i", "pipe:0"];
  if (source === "camera") {
    if (process.platform === "darwin") return ["-f", "avfoundation", "-framerate", "30", "-i", device ?? "0"];
    if (process.platform === "linux") return ["-f", "v4l2", "-i", device ?? "/dev/video0"];
    throw new Error("camera input needs macOS or Linux");
  }
  if (existsSync(source)) return ["-i", "file:" + path.resolve(source)];
  if (/^[a-z][a-z0-9+.-]+:/i.test(source)) return ["-i", source];
  throw new Error("no such file: " + source);
}

/** Yields {width, height, gray} from ffmpeg's yuv4mpegpipe output. */
async function* grayFrames(stream) {
  let buf = Buffer.alloc(0), width = 0, height = 0, frame = null, filled = 0;
  for await (let chunk of stream) {
    while (chunk.length) {
      if (frame) {
        const n = chunk.copy(frame, filled);
        filled += n; chunk = chunk.subarray(n);
        if (filled === frame.length) { const gray = frame; frame = null; yield { width, height, gray }; }
        continue;
      }
      // header lines: the stream header once, then "FRAME" before each picture
      const nl = chunk.indexOf(10);
      if (nl < 0) { buf = Buffer.concat([buf, chunk]); break; }
      const line = Buffer.concat([buf, chunk.subarray(0, nl)]).toString();
      buf = Buffer.alloc(0); chunk = chunk.subarray(nl + 1);
      if (line.startsWith("YUV4MPEG2")) { width = Number(/ W(\d+)/.exec(line)[1]); height = Number(/ H(\d+)/.exec(line)[1]); }
      else { frame = Buffer.allocUnsafe(width * height); filled = 0; }
    }
  }
}

/** True when the picture looks the same as the last one that decoded. */
function sameAs(a, b) {
  if (!a || a.length !== b.length) return false;
  const step = Math.max(1, Math.floor(a.length / 40000)) | 1;
  let lo = 255, hi = 0, changed = 0, n = 0;
  for (let i = 0; i < a.length; i += step) { if (a[i] < lo) lo = a[i]; if (a[i] > hi) hi = a[i]; }
  // relative to the picture's own contrast: a dim camera image may span only a few dozen levels
  const limit = (hi - lo) / 4;
  for (let i = 0; i < a.length; i += step, n++) if (Math.abs(a[i] - b[i]) > limit) changed++;
  return changed < n * 0.005;
}

/** Decode until complete or the video ends. Returns the Collector. */
export async function collect(source, { device, verbose = false, onProgress = () => {} } = {}) {
  prepareZXingModule({ overrides: { wasmBinary: await readFile(new URL(import.meta.resolve("zxing-wasm/reader/zxing_reader.wasm"))) } });
  const args = ["-hide_banner", "-loglevel", "error", ...inputArgs(source, device),
    "-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "gray", "-strict", "-1", "-f", "yuv4mpegpipe", "pipe:1"];
  const ff = spawn("ffmpeg", args, { stdio: [source === "-" ? "inherit" : "ignore", "pipe", "pipe"] });
  let errors = "", spawnError = null, stopped = false;
  ff.stderr.on("data", (d) => { errors = (errors + d).slice(-4000); if (verbose) process.stderr.write(d); });
  ff.on("error", (e) => { spawnError = e; });
  const closed = new Promise((resolve) => ff.on("close", resolve));
  const stop = () => { stopped = true; ff.kill("SIGKILL"); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  const collector = new Collector();
  let last = null, most = 0, skipped = 0, seen = 0, decoded = 0, rgba = null;
  try {
    for await (const { width, height, gray } of grayFrames(ff.stdout)) {
      seen++;
      // a long run of "same" pictures is decoded again anyway, so a wrong guess cannot stick
      if (skipped < 15 && sameAs(last, gray)) { skipped++; continue; }
      if (rgba?.length !== gray.length * 4) rgba = new Uint8ClampedArray(gray.length * 4).fill(255);
      for (let i = 0, j = 0; i < gray.length; i++, j += 4) rgba[j] = rgba[j + 1] = rgba[j + 2] = gray[i];
      const codes = await readBarcodes({ data: rgba, width, height, colorSpace: "srgb" },
        { formats: ["QRCode"], maxNumberOfSymbols: 32, tryHarder: true, tryInvert: false });
      if (!codes.length) continue;
      // only a picture that gave as many codes as the best so far is safe to skip next time
      most = Math.max(most, codes.length);
      decoded++; last = codes.length === most ? gray : null; skipped = 0;
      let news = false;
      for (const code of codes) news = collector.add(code.bytes) || news;
      if (news) onProgress(collector, seen);
      if (collector.complete) break;
    }
  } finally {
    ff.kill("SIGKILL");
    await closed;
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  if (spawnError) throw spawnError.code === "ENOENT" ? new Error("ffmpeg not found: install it and put it on PATH") : spawnError;
  if (verbose) console.error(`\n${seen} video frames, ${decoded} decodes`);
  if (!seen && !stopped) throw new Error("ffmpeg gave no video: " + errors.trim());
  return collector;
}

export const MAX_INPUT = 200_000_000; // bytes of files, the same limit the web sender has

/** Checks every name before anything is written (or sent). Returns [{ name, parts, isDir }]. */
export function checkNames(names, { windows = process.platform === "win32" } = {}) {
  const taken = new Map(); // lower-cased path -> how it is used
  return names.map((name) => {
    const isDir = name.endsWith("/");
    let parts = name.replace(/\/$/, "").split("/");
    if (/[\\\0]/.test(name) || /^(\/|[a-z]:(\/|$))/i.test(name) || parts.some((p) => p === "" || p === "." || p === "..")) {
      throw new Error("unsafe path in archive: " + JSON.stringify(name));
    }
    // Windows cannot store these characters; everywhere else names are kept as they are
    if (windows) parts = parts.map((p) => p.replace(/[<>:"|?*\x01-\x1f]|[. ]$/g, "_"));
    for (let i = 0; i < parts.length; i++) {
      const exact = parts.slice(0, i + 1).join("/"), key = exact.normalize("NFC").toLowerCase();
      const isFile = i === parts.length - 1 && !isDir, prev = taken.get(key);
      if (prev && (prev.exact !== exact || prev.isFile || isFile)) {
        throw new Error(`names collide (they differ only by case, or a file is also a folder): ${JSON.stringify(prev.exact)} and ${JSON.stringify(exact)}`);
      }
      taken.set(key, { exact, isFile });
    }
    return { name, parts, isDir };
  });
}

/** Unzip, refusing before memory is spent if the contents add up to more than the limit. */
export function inflate(zip, limit = MAX_INPUT) {
  let total = 0;
  return unzipSync(zip, {
    filter: (f) => {
      total += Math.max(f.size, f.originalSize);
      if (total > limit) throw new Error(`too large: the archive unpacks to more than ${limit} bytes`);
      return true;
    },
  });
}

/** Write { name: bytes } under dir, all or nothing: checked first, staged in a temp dir, then moved. */
export async function restore(files, dir, { force = false } = {}) {
  const root = path.resolve(dir);
  const entries = checkNames(Object.keys(files)).map((e) => ({ ...e, data: files[e.name] }));
  for (const { parts, isDir } of entries) {
    let p = root;
    for (let i = 0; i < parts.length; i++) {
      const parent = p;
      p = path.join(p, parts[i]);
      const s = await lstat(p).catch((e) => { if (e.code === "ENOENT") return null; throw e; });
      if (!s) { await access(parent, constants.W_OK).catch((e) => { if (e.code !== "ENOENT") throw e; }); break; }
      if (s.isSymbolicLink()) throw new Error("refusing to write through a symlink: " + p);
      const wantsDir = i < parts.length - 1 || isDir;
      if (wantsDir !== s.isDirectory()) throw new Error("a file and a folder collide: " + p);
      if (!wantsDir) {
        if (!force) throw new Error(`already exists (use --force): ${p}`);
        await access(parent, constants.W_OK);
      }
    }
  }
  const created = await mkdir(root, { recursive: true });
  let stage, ok = false, written = 0;
  try {
    stage = await mkdtemp(path.join(root, ".sharefolder-"));
    for (const { parts, data, isDir } of entries) {
      const target = path.join(stage, ...parts);
      await mkdir(isDir ? target : path.dirname(target), { recursive: true });
      if (!isDir) await writeFile(target, data, { flag: "wx" });
    }
    for (const { parts, isDir } of entries) {
      const target = path.join(root, ...parts);
      await mkdir(isDir ? target : path.dirname(target), { recursive: true });
      if (isDir) continue;
      await rename(path.join(stage, ...parts), target);
      written++;
    }
    ok = true;
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
    if (!ok && created && !written) await rm(created, { recursive: true, force: true });
  }
  return written;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" }, force: { type: "boolean" }, device: { type: "string" }, verbose: { type: "boolean" }, help: { type: "boolean" } },
  });
  if (values.help) return console.error(USAGE);
  if (positionals.length !== 1) throw new Error(USAGE);
  const tty = process.stderr.isTTY;
  const collector = await collect(positionals[0], {
    device: values.device,
    verbose: values.verbose,
    onProgress: (c) => { if (tty) process.stderr.write(`\rreceived ${c.count}/${c.total} blocks `); },
  });
  if (tty && collector.count) process.stderr.write("\n");
  if (!collector.total) throw new Error("no sharefolder QR frames found");
  if (!collector.complete) throw new Error(`incomplete: missing ${collector.missing}/${collector.total} blocks`);
  const out = values.out ?? ".";
  const n = await restore(inflate(await collector.zip()), out, { force: values.force });
  console.error(`verified ${collector.total}/${collector.total} blocks, restored ${n} files to ${path.resolve(out)}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
