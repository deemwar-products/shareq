// Round trip through real QR codes: files -> frames -> QR pixels -> zxing-wasm -> files.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import QRCode from "qrcode";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { encode, Collector, unzip, QR_LEVEL, HEADER, BLOCK } from "../src/protocol.js";

prepareZXingModule({ overrides: { wasmBinary: await readFile(new URL("../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm", import.meta.url)) } });

const noise = (n, salt = 1) => { let a = salt; return new Uint8Array(n).map(() => (a = (Math.imul(a, 1103515245) + 12345) >>> 0) >>> 16); };
const files = { "demo/a.txt": new TextEncoder().encode("hello தமிழ்"), "demo/sub/r.bin": noise(4000), "demo/empty": new Uint8Array() };

function image(bytes) {
  const qr = QRCode.create([{ data: bytes, mode: "byte" }], { errorCorrectionLevel: QR_LEVEL });
  const { modules } = qr, s = 4, q = 4, w = (modules.size + q * 2) * s, data = new Uint8ClampedArray(w * w * 4).fill(255);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const r = Math.floor(y / s) - q, c = Math.floor(x / s) - q;
    if (r >= 0 && c >= 0 && r < modules.size && c < modules.size && modules.get(r, c)) data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3);
  }
  return { img: { data, width: w, height: w, colorSpace: "srgb" }, version: qr.version };
}

test("binary QR round trip, joined late", async () => {
  const t = await encode(files);
  assert.ok(t.blocks > 3);
  const c = new Collector();
  for (let seq = 2; !c.complete; seq++) {
    assert.ok(seq < t.blocks * 6, "did not converge");
    const { img, version } = image(t.frame(seq));
    assert.ok(version <= 14, "QR version " + version);
    const [r] = await readBarcodes(img, { formats: ["QRCode"], maxNumberOfSymbols: 1 });
    c.add(r.bytes);
  }
  assert.deepEqual(unzip(await c.zip()), files);
});

test("heavy loss costs frames, not loops", async () => {
  for (const [size, limit] of [[300, 8], [3000, 3], [60000, 1.6], [600000, 1.5]]) {
    const input = { "x.bin": noise(size, size) }, t = await encode(input), c = new Collector();
    let caught = 0, a = size;
    for (let seq = 0; !c.complete; seq++) {
      assert.ok(seq < t.blocks * 40 + 200, "did not converge at " + size);
      a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
      if (a / 4294967296 < 0.4) continue; // 40% of frames never arrive
      c.add(t.frame(seq)); caught++;
    }
    assert.deepEqual(unzip(await c.zip()), input);
    console.log(size + " bytes: " + t.blocks + " blocks, needed " + caught + " frames (" + (caught / t.blocks).toFixed(2) + "x)");
    assert.ok(caught / t.blocks <= limit, "overhead " + caught / t.blocks);
  }
});

test("block size and level are the sender's choice; the receiver reads them off the frame", async () => {
  for (const [block, level, version] of [[840, "L", 20], [1250, "L", 25], [2938, "L", 40]]) {
    const input = { "x.bin": noise(20000, block) }, t = await encode(input, { block }), c = new Collector();
    for (let seq = 0; !c.complete; seq++) {
      const qr = QRCode.create([{ data: t.frame(seq), mode: "byte" }], { errorCorrectionLevel: level });
      assert.equal(qr.version, version);
      c.add(t.frame(seq));
    }
    assert.deepEqual(unzip(await c.zip()), input);
    assert.equal(t.withBlock(340).id, t.id);
  }
});

test("junk and corruption are caught", async () => {
  const t = await encode(files), c = new Collector();
  for (const j of [new Uint8Array(0), new TextEncoder().encode("https://example.com"), new Uint8Array(HEADER + BLOCK), "text"]) assert.equal(c.add(j), false);
  for (let seq = 1; seq < t.blocks; seq++) c.add(t.frame(seq));
  assert.equal(c.missing, 1);
  await assert.rejects(c.zip(), /incomplete/);
  const stray = (await encode({ "other.txt": noise(50, 9) })).frame(0);
  assert.equal(c.add(stray), false);           // one stray frame of another transfer changes nothing
  assert.equal(c.missing, 1);
  const bad = t.frame(0); bad[HEADER + 5] ^= 1;
  c.add(bad);
  await assert.rejects(c.zip(), /checksum/);
});
