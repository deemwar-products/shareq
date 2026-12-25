// protocol.js — the one definition of the wire format, shared by the web pages and the CLIs.
// folder -> zip -> K blocks of BLOCK bytes -> an endless series of binary QR frames.
// Frames 0..K-1 each carry one block. Every later frame carries the XOR of a few blocks
// chosen from its number (a fountain code), so a receiver that missed frames does not wait
// for a loop to come round: any frames it does catch, in any order, add up to the zip.
// Frame = 15-byte header + BLOCK bytes:  [3][id:6][zip length:u32][frame number:u32]
// id is the first 6 bytes of the zip's SHA-256: it names the transfer and verifies it.
import { zipSync, unzipSync } from "fflate";

export const VERSION = 3;
export const HEADER = 15;
export const BLOCK = 340;      // default; frame = 355 bytes, a version-14 QR code at level M
export const MAX_BLOCK = 2938; // frame = 2953 bytes, the most a QR code holds (version 40, level L)
export const FRAME_MS = 160;   // how long each picture stays on screen
export const TILES = 4;        // QR codes shown side by side in one picture (2 x 2)
export const QR_LEVEL = "M";
export const MAX_BYTES = 20_000_000;

const hex = (u8) => [...u8].map((x) => x.toString(16).padStart(2, "0")).join("");
async function digest6(bytes) { return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 6); }

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const cdfs = new Map();
function degreeCdf(k) { // robust soliton distribution
  if (cdfs.has(k)) return cdfs.get(k);
  const c = 0.05, delta = 0.05, s = Math.max(1, c * Math.log(k / delta) * Math.sqrt(k)), pivot = Math.min(k, Math.max(1, Math.round(k / s)));
  const p = new Float64Array(k + 1);
  let sum = 0;
  for (let d = 1; d <= k; d++) {
    p[d] = (d === 1 ? 1 / k : 1 / (d * (d - 1))) + (d < pivot ? s / (k * d) : d === pivot ? (s * Math.log(s / delta)) / k : 0);
    sum += p[d];
  }
  let acc = 0;
  for (let d = 1; d <= k; d++) { acc += p[d] / sum; p[d] = acc; }
  cdfs.set(k, p);
  return p;
}

/** Which blocks frame number seq is the XOR of. The same on both sides. */
export function blocksOf(seq, k) {
  if (seq < k) return [seq];
  const r = rng(Math.imul(seq, 2654435761) ^ k), cdf = degreeCdf(k), x = r();
  let d = 1;
  while (d < k && cdf[d] < x) d++;
  const set = new Set();
  while (set.size < d) set.add(Math.floor(r() * k));
  return [...set];
}

/** files: { "folder/a.txt": Uint8Array } -> { id, bytes, blocks, block, frame(seq) -> Uint8Array, withBlock(n) }
 *  block = bytes of data per frame: larger means fewer, denser codes. The receiver reads it off the frame. */
export async function encode(files, { block = BLOCK } = {}) {
  const zip = zipSync(files, { level: 9 });
  if (zip.length > MAX_BYTES) throw new Error("too large");
  return encoder(zip, await digest6(zip), block);
}
function encoder(zip, id, size) {
  if (!Number.isInteger(size) || size < 16 || size > MAX_BLOCK) throw new Error("bad block size");
  const BLOCK = size, k = Math.max(1, Math.ceil(zip.length / BLOCK));
  const block = (i) => zip.subarray(i * BLOCK, (i + 1) * BLOCK);
  return {
    id: hex(id), bytes: zip.length, blocks: k, block: BLOCK,
    withBlock: (n) => encoder(zip, id, n),
    frame(seq) {
      const out = new Uint8Array(HEADER + BLOCK), view = new DataView(out.buffer);
      out[0] = VERSION; out.set(id, 1); view.setUint32(7, zip.length); view.setUint32(11, seq);
      for (const i of blocksOf(seq, k)) { const b = block(i); for (let j = 0; j < b.length; j++) out[HEADER + j] ^= b[j]; }
      return out;
    },
  };
}

/** Feed it the bytes of every decoded QR code, in any order, with repeats. */
export class Collector {
  constructor() { this.reset(); }
  reset() { this.other = null; this.strikes = 0; this.id = null; this.bytes = 0; this.block = 0; this.total = 0; this.count = 0; this.done = []; this.seen = new Set(); this.waiting = new Map(); }
  get complete() { return this.total > 0 && this.count === this.total; }
  get missing() { return this.total - this.count; }
  /** true when the frame was new; foreign or malformed QR codes are ignored. */
  add(frame) {
    if (!(frame instanceof Uint8Array) || frame[0] !== VERSION) return false;
    const block = frame.length - HEADER;
    if (block < 16 || block > MAX_BLOCK) return false;
    const view = new DataView(frame.buffer, frame.byteOffset, frame.length);
    const id = hex(frame.subarray(1, 7)), bytes = view.getUint32(7), seq = view.getUint32(11);
    if (bytes < 1 || bytes > MAX_BYTES) return false;
    if (id !== this.id || bytes !== this.bytes || block !== this.block) {
      // one stray frame must not wipe progress: switch only when another transfer keeps showing up
      const key = id + ":" + bytes + ":" + block;
      this.strikes = key === this.other ? this.strikes + 1 : 1; this.other = key;
      if (this.id && this.strikes < 4) return false;
      this.reset(); this.id = id; this.bytes = bytes; this.block = block; this.total = Math.ceil(bytes / block);
    } else this.strikes = 0;
    if (this.complete || this.seen.has(seq)) return false;
    this.seen.add(seq);
    const data = frame.slice(HEADER), left = new Set();
    for (const i of blocksOf(seq, this.total)) {
      if (this.done[i]) xor(data, this.done[i]); else left.add(i);
    }
    this.#settle({ data, left });
    return true;
  }
  #settle(first) {
    const queue = [first];
    while (queue.length) {
      const eq = queue.pop();
      if (eq.left.size === 0) continue;
      if (eq.left.size > 1) {
        for (const i of eq.left) { if (!this.waiting.has(i)) this.waiting.set(i, new Set()); this.waiting.get(i).add(eq); }
        continue;
      }
      const [i] = eq.left;
      eq.left.clear();
      if (this.done[i]) continue;
      this.done[i] = eq.data; this.count++;
      const users = this.waiting.get(i);
      if (!users) continue;
      this.waiting.delete(i);
      for (const u of users) {
        if (!u.left.delete(i)) continue;
        xor(u.data, eq.data);
        if (u.left.size === 1) { const [j] = u.left; this.waiting.get(j)?.delete(u); queue.push(u); }
      }
    }
  }
  /** Joined zip bytes; throws if incomplete or the checksum does not match. */
  async zip() {
    if (!this.complete) throw new Error("incomplete: " + this.count + "/" + this.total);
    const out = new Uint8Array(this.total * this.block);
    for (let i = 0; i < this.total; i++) out.set(this.done[i], i * this.block);
    const zip = out.subarray(0, this.bytes);
    if (hex(await digest6(zip)) !== this.id) throw new Error("checksum mismatch");
    return zip;
  }
}
function xor(a, b) { for (let i = 0; i < a.length; i++) a[i] ^= b[i]; }

export const unzip = (bytes) => unzipSync(bytes);
