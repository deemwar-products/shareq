// layout.js: what one picture of the sender looks like. No DOM, so test rigs can share it.
import QRCode from "qrcode";

export const QUIET = 4; // modules of white around each code
export const BORDER = 3; // the dark frame around the picture, for aiming; outside the quiet zone

// [codes per picture, ms each code stays, data bytes per code, QR error-correction level]
export const SPEEDS = {
  steady:  [1, 220, 340, "M"],
  normal:  [4, 160, 340, "M"],
  quick:   [9, 125, 340, "M"],
  fast:    [16, 125, 340, "M"],
  // a phone reads a fixed number of codes a second (about 20 measured), so each code has to carry more
  faster:  [16, 80, 840, "L"],
  fastest: [16, 50, 1250, "L"],
};

// The most modules a picture may have across its short and long side: a phone camera at 1080 x 1920
// then has four of its pixels for each module. Finer than that it reads little; the grid shows fewer codes instead.
export const limit = { short: 270, long: 480 };

/** A fixed mask pattern makes a code about eight times quicker to build, and reads the same. */
export const qr = (bytes, level) => QRCode.create([{ data: bytes, mode: "byte" }], { errorCorrectionLevel: level, maskPattern: 2 }).modules;

/** Picture size in modules: neighbouring codes share one quiet zone. */
export const size = (modules, across, down) => [across * (modules + QUIET) + QUIET + 2 * BORDER, down * (modules + QUIET) + QUIET + 2 * BORDER];

/**
 * The grid that gives the largest modules in a width x height pixel area, holding `wanted`
 * codes or a few more (a wide screen takes 6 x 3 where a square would take 4 x 4). scale is whole pixels per module.
 */
export function grid(wanted, modules, width, height) {
  // a screen too small for that many shows fewer, down to one: the receiver reads any layout.
  // Three pixels per module if at all possible; a camera cannot read much less.
  for (const least of [3, 2])
    for (let n = wanted; n >= 1; n--) {
      const fit = densest(n, modules, width, height);
      if (fit && fit.scale >= least) return fit;
    }
  return densest(1, modules, width, height, true);
}

function densest(wanted, modules, width, height, any) {
  let best = null;
  for (let tiles = wanted; tiles <= Math.floor(wanted * 1.2); tiles++)
    for (let across = 1; across <= tiles; across++) {
      if (tiles % across) continue;
      const [w, h] = size(modules, across, tiles / across);
      if (!any && (Math.min(w, h) > limit.short || Math.max(w, h) > limit.long)) continue;
      const exact = Math.min(width / w, height / h), scale = Math.floor(exact);
      // how far the grid is from the shape a camera sees: a long thin row fits no camera well
      const shape = Math.abs(Math.log(w / h / Math.min(16 / 9, Math.max(9 / 16, width / height))));
      // larger whole-pixel modules first, then more codes, then the closer fit
      if (!best || scale > best.scale || (scale === best.scale && (tiles > best.tiles || (tiles === best.tiles && shape < best.shape))))
        best = { across, down: tiles / across, tiles, scale, shape };
    }
  return best;
}

/** Top left module of code i. */
export const origin = (modules, across, i) => [BORDER + QUIET + (i % across) * (modules + QUIET), BORDER + QUIET + Math.floor(i / across) * (modules + QUIET)];

/** Which frame tile i shows at time t (ms). Rows change one after another, so a torn or
 *  blurred exposure catches at most one row in the middle of a change. */
export function frameAt(t, i, tiles, ms, across) {
  const row = Math.floor(i / across), down = tiles / across;
  return Math.max(0, Math.floor((t - (row * ms) / down) / ms)) * tiles + i;
}
