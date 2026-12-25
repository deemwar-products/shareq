#!/usr/bin/env node
// send.mjs: stream a folder or file as a QR video. ffmpeg does the video part.
import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import QRCode from "qrcode";
import { checkNames, MAX_INPUT } from "./receive.mjs";
import { encode, FRAME_MS, QR_LEVEL, TILES } from "../src/protocol.js";

const USAGE = `usage: send.mjs <folder|file> [--out video.mp4|-|udp://..|tcp://..] [--tiles 1|4|6|9] [--frames-factor F] [--size px] [--verbose]
  --out            default sharefolder.mp4; "-" = live MPEG-TS on stdout; udp/tcp URL = live stream
  --tiles          QR codes per picture, default ${TILES}
  --frames-factor  frames sent / blocks needed; default 2 for a file, endless for a live stream
  --size           video height in pixels, default 1080`;
const QUIET = 4; // modules of white around the code

/**
 * { "root/rel/path": Uint8Array }; the folder (or file) name is the zip root; symlinks are skipped, as
 * are the output video and any earlier sharefolder.mp4. Size and names are checked before reading.
 */
export async function loadFiles(input, { out, limit = MAX_INPUT } = {}) {
  const abs = path.resolve(input);
  const root = path.basename(abs) || "root";
  const output = out && (await stat(out).catch(() => null));
  const isOutput = (s) => output && s.dev === output.dev && s.ino === output.ino;
  const list = [];
  let total = 0;
  const add = (key, p, size) => {
    total += size;
    if (total > limit) throw new Error(`too large: more than ${limit} bytes of files`);
    list.push([key, p]);
  };
  const walk = async (dir, prefix) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(dir, e.name), key = `${prefix}/${e.name}`;
      if (e.isDirectory()) await walk(p, key);
      else if (e.isFile()) {
        const s = await stat(p);
        if (isOutput(s) || e.name.toLowerCase() === "sharefolder.mp4") console.error("not sending the video " + key);
        else add(key, p, s.size);
      }
    }
  };
  const top = await stat(abs);
  if (top.isDirectory()) await walk(abs, root);
  else if (isOutput(top)) throw new Error("--out would overwrite the file being sent");
  else add(root, abs, top.size);
  if (!list.length) throw new Error("no files to send in " + input);
  checkNames(list.map(([key]) => key)); // refuse now what the receiver would refuse later
  const files = {};
  for (const [key, p] of list) files[key] = new Uint8Array(await readFile(p));
  return files;
}

/** Columns and rows for a number of codes per picture: 1x1, 2x2, 3x2, 3x3. */
export const grid = (tiles) => { const cols = Math.ceil(Math.sqrt(tiles)); return [cols, Math.ceil(tiles / cols)]; };

/** QR codes (one per byte array) as gray pixels, whole pixels per module, each centred in its own white cell. */
export function renderPicture(codes, width, height) {
  const [cols, rows] = grid(codes.length);
  const cellW = Math.floor(width / cols), cellH = Math.floor(height / rows);
  const out = Buffer.alloc(width * height, 255);
  codes.forEach((bytes, t) => {
    const { modules } = QRCode.create([{ data: bytes, mode: "byte" }], { errorCorrectionLevel: QR_LEVEL });
    const n = modules.size, scale = Math.floor(Math.min(cellW, cellH) / (n + QUIET * 2));
    if (scale < 2) throw new Error(`--size is too small for ${codes.length} codes: a code needs ${(n + QUIET * 2) * 2} pixels`);
    const x = (t % cols) * cellW + Math.floor((cellW - n * scale) / 2);
    const y = Math.floor(t / cols) * cellH + Math.floor((cellH - n * scale) / 2);
    for (let r = 0; r < n; r++) {
      const top = (y + r * scale) * width + x;
      for (let c = 0; c < n; c++) if (modules.get(r, c)) out.fill(0, top + c * scale, top + (c + 1) * scale);
      for (let i = 1; i < scale; i++) out.copyWithin(top + i * width, top, top + n * scale);
    }
  });
  return out;
}

const MIN_PICTURES = 12; // a tiny folder still gets a video long enough to point a camera at

/** Pipe pictures of consecutive frames into ffmpeg. Resolves when ffmpeg is done or the reader left. */
export async function send(transfer, { out = "sharefolder.mp4", factor, tiles = TILES, size = 1080, frameMs = FRAME_MS, verbose = false } = {}) {
  const live = out === "-" || /^(udp|tcp):\/\//.test(out);
  factor ??= live ? Infinity : 2; // extra fountain frames make up for the ones a capture loses
  const pictures = Math.max(MIN_PICTURES, Math.ceil((transfer.blocks * factor) / tiles));
  const [cols, rows] = grid(tiles);
  const width = Math.round((size * cols) / rows / 2) * 2, height = size;
  const picture = (p) => renderPicture(Array.from({ length: tiles }, (_, t) => transfer.frame(p * tiles + t)), width, height);
  const first = picture(0); // a bad --size fails here, before ffmpeg truncates the output
  const args = ["-hide_banner", "-loglevel", "error", ...(live ? ["-re"] : ["-y"]),
    "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${width}x${height}`, "-framerate", `1000/${frameMs}`, "-i", "pipe:0",
    "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    ...(live ? ["-tune", "zerolatency", "-g", "30", "-f", "mpegts"] : ["-movflags", "+faststart"]),
    out === "-" ? "pipe:1" : live ? out : "file:" + path.resolve(out)];
  const ff = spawn("ffmpeg", args, { stdio: ["pipe", out === "-" ? "inherit" : "ignore", "pipe"] });
  let errors = "", gone = false;
  ff.stderr.on("data", (d) => { errors = (errors + d).slice(-4000); if (verbose) process.stderr.write(d); });
  const done = new Promise((resolve, reject) => {
    ff.on("error", (e) => reject(e.code === "ENOENT" ? new Error("ffmpeg not found: install it and put it on PATH") : e));
    ff.on("close", (code) => { gone = true; resolve(code); });
  });
  done.catch(() => { gone = true; });
  ff.stdin.on("error", () => { gone = true; });

  const tty = process.stderr.isTTY;
  for (let p = 0; p < pictures && !gone; p++) {
    const pixels = p ? picture(p) : first;
    // the callback fires once the pipe took the picture (or broke): one in memory at a time
    await new Promise((resolve) => ff.stdin.write(pixels, resolve));
    if (tty) process.stderr.write(`\rpicture ${p + 1}${live && factor === Infinity ? "" : "/" + pictures} `);
  }
  ff.stdin.end();
  const code = await done;
  if (tty) process.stderr.write("\n");
  const readerLeft = live && /broken pipe|connection reset/i.test(errors);
  if (code !== 0 && !readerLeft) throw new Error(`ffmpeg failed (${code}): ${errors.trim()}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" }, "frames-factor": { type: "string" }, tiles: { type: "string" }, size: { type: "string" }, verbose: { type: "boolean" }, help: { type: "boolean" } },
  });
  if (values.help) return console.error(USAGE);
  if (positionals.length !== 1) throw new Error(USAGE);
  const factor = values["frames-factor"] === undefined ? undefined : Number(values["frames-factor"]);
  const tiles = values.tiles === undefined ? TILES : Number(values.tiles);
  const size = values.size === undefined ? 1080 : Number(values.size);
  const frameMs = Number(process.env.SHAREFOLDER_FRAME_MS || FRAME_MS); // for measurements
  if (factor !== undefined && !(factor > 0 && factor < Infinity)) throw new Error("--frames-factor must be a positive number");
  if (![1, 4, 6, 9].includes(tiles)) throw new Error("--tiles must be 1, 4, 6 or 9");
  if (!(Number.isInteger(size) && size > 0 && size % 2 === 0 && size <= 4320)) throw new Error("--size must be an even number of pixels up to 4320");
  if (values.out === "-" && process.stdout.isTTY) throw new Error("--out - writes video to stdout: pipe it somewhere");

  const out = values.out ?? "sharefolder.mp4";
  const outPath = out === "-" || /^(udp|tcp):\/\//.test(out) ? undefined : out;
  if (!(frameMs > 0)) throw new Error("SHAREFOLDER_FRAME_MS must be a positive number");
  const transfer = await encode(await loadFiles(positionals[0], { out: outPath }));
  const perSecond = (tiles * 1000) / frameMs;
  console.error(`${transfer.bytes} zip bytes, ${transfer.blocks} blocks, ${Math.ceil(transfer.blocks / perSecond)}s at best, id ${transfer.id}`);
  await send(transfer, { out: values.out, factor, tiles, size, frameMs, verbose: values.verbose });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
