// testcard.js: the camera test. The sender steps through every speed; the receiver counts what it could read.
// A test frame looks like a transfer frame with a reserved id, so it is told apart before the Collector sees it:
// [3][0x7e x 6][step:u32][number:u32] + pseudo-random bytes. number = cycle * 65536 + position in the step.
import { HEADER, VERSION } from "./protocol.js";
import { SPEEDS } from "./layout.js";

export const STEP_MS = 3000;
export const NAMES = [...Object.keys(SPEEDS), "beyond"];
export const TEST_STEPS = [...Object.values(SPEEDS), [16, 33, 1250, "L"]];
export const CYCLE_MS = STEP_MS * TEST_STEPS.length;

/** The still code shown while the two devices are being lined up: it only says "you can see me". */
export const AIM = new Uint8Array([VERSION, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d, 0x7d]);
/** The address of the receive page, as the small code on the send page carries it: a phone's own camera opens it. */
export const receiveLink = (where = globalThis.location) =>
  (/^https?:$/.test(where?.protocol) && !/^(localhost|127\.|\[)/.test(where.host) ? where.origin : "https://sharefolder.deemwar.com") + "/receive";
const isLink = (frame) => frame.length < 200 && /^https?:\/\/[^\s/]+\/receive$/.test(String.fromCharCode(...frame));
/** The receiver is lined up when it sees the aiming code, or the send page's link to the receive page. */
export const isAim = (frame) => (frame.length === AIM.length && frame.every((x, i) => x === AIM[i])) || isLink(frame);

export function testStepAt(t) {
  const step = Math.floor((t % CYCLE_MS) / STEP_MS);
  return { step, cycle: Math.floor(t / CYCLE_MS), since: t % STEP_MS };
}

export function testFrame(step, number, block, tiles = TEST_STEPS[step][0]) {
  const out = new Uint8Array(HEADER + block), view = new DataView(out.buffer);
  out[0] = VERSION;
  out.fill(0x7e, 1, 7);
  view.setUint32(7, step + tiles * 256);
  view.setUint32(11, number);
  let a = (number * 2654435761 + step) >>> 0;
  for (let i = HEADER; i < out.length; i++) { a = (Math.imul(a, 1664525) + 1013904223) >>> 0; out[i] = a >>> 24; }
  return out;
}

/** Counts the test frames read and works out what the camera can do. */
export class TestCard {
  constructor() { this.seen = new Map(); this.tiles = []; this.first = 0; }
  /** true when the bytes were a test frame (and so none of the Collector's business). */
  add(frame) {
    if (frame.length < HEADER + 16 || frame[0] !== VERSION || !frame.subarray(1, 7).every((x) => x === 0x7e)) return false;
    const view = new DataView(frame.buffer, frame.byteOffset, frame.length);
    const step = view.getUint32(7) & 255, tiles = view.getUint32(7) >>> 8, number = view.getUint32(11);
    if (step >= TEST_STEPS.length || !tiles) return true;
    this.tiles[step] = tiles;
    const key = step + ":" + (number >>> 16);
    if (!this.seen.has(key)) this.seen.set(key, new Set());
    this.seen.get(key).add(number);
    this.first ||= Date.now();
    return true;
  }
  get started() { return this.first > 0; }
  /** Per step: how many of the tile positions were ever read, and the first..last picture seen. */
  coverage() {
    return TEST_STEPS.map(([wanted], step) => {
      const tiles = this.tiles[step] || wanted;
      const places = new Set();
      let low = Infinity, high = -1;
      for (const [key, numbers] of this.seen) if (key.startsWith(step + ":")) for (const n of numbers) {
        const at = n & 65535, picture = Math.floor(at / tiles);
        places.add(at % tiles);
        low = Math.min(low, picture);
        high = Math.max(high, picture);
      }
      return NAMES[step] + " " + places.size + "/" + tiles + (high < 0 ? "" : " " + low + "-" + high);
    });
  }

  results() {
    return TEST_STEPS.map(([wanted, ms, block], step) => {
      const tiles = this.tiles[step] || wanted;
      // the best visit to this step: a recording usually starts and ends part way through one
      let most = 0;
      for (const [key, numbers] of this.seen) if (key.startsWith(step + ":")) most = Math.max(most, numbers.size);
      const shown = tiles * Math.ceil(STEP_MS / ms);
      return { name: NAMES[step], share: Math.min(1, most / shown), rate: (most * block) / (STEP_MS / 1000) / 1000 };
    });
  }
}

/** What to tell the person, from what was read: never a speed that read nothing. */
export function advise(results) {
  const speed = (name) => name[0].toUpperCase() + name.slice(1);
  const offered = results.filter((r) => r.name !== "beyond"), fastest = (list) => [...list].sort((a, b) => b.rate - a.rate)[0];
  const reliable = fastest(offered.filter((r) => r.share >= 0.85));
  if (reliable) return "Choose " + speed(reliable.name) + " on the sending screen: this camera reads about " + Math.round(reliable.rate) + " KB/s.";
  const most = fastest(offered.filter((r) => r.share >= 0.2));
  const fix = "move closer until the codes fill the picture and test again.";
  if (!most) return "Nothing could be read reliably, so " + fix;
  return "No speed read reliably (best was " + speed(most.name) + ", about " + Math.max(1, Math.round(most.rate)) + " KB/s), so " + fix;
}
