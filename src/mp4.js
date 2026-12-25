// mp4.js: writes H.264 chunks from VideoEncoder into one MP4 with the index (moov) in front.
const bytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const u32 = (...values) => bytes(...values.map((v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]));
const u16 = (...values) => bytes(...values.map((v) => [(v >>> 8) & 255, v & 255]));
const text = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const box = (type, ...body) => { const b = bytes(...body); return bytes(u32(b.length + 8), text(type), b); };
const full = (type, flags, ...body) => box(type, u32(flags), ...body);
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

/** chunks: [{data: Uint8Array, key: boolean}], description: the avcC bytes. */
export function mp4(chunks, { width, height, fps, description }) {
  const count = chunks.length, delta = 1000, timescale = fps * delta, duration = count * delta;
  const ms = Math.round((count * 1000) / fps);
  const keys = chunks.flatMap((c, i) => (c.key ? [i + 1] : []));
  const ftyp = box("ftyp", text("isom"), u32(512), text("isomiso2avc1mp41"));
  const moov = (offset) => box("moov",
    full("mvhd", 0, u32(0, 0, 1000, ms, 0x10000), u16(0x100, 0), u32(0, 0), MATRIX, u32(0, 0, 0, 0, 0, 0, 2)),
    box("trak",
      full("tkhd", 3, u32(0, 0, 1, 0, ms, 0, 0), u16(0, 0, 0, 0), MATRIX, u32(width << 16, height << 16)),
      box("mdia",
        full("mdhd", 0, u32(0, 0, timescale, duration), u16(0x55c4, 0)),
        full("hdlr", 0, u32(0), text("vide"), u32(0, 0, 0), text("video\0")),
        box("minf",
          full("vmhd", 1, u16(0, 0, 0, 0)),
          box("dinf", full("dref", 0, u32(1), full("url ", 1))),
          box("stbl",
            full("stsd", 0, u32(1), box("avc1",
              u32(0), u16(0, 1), u32(0, 0, 0, 0), u16(width, height), u32(0x480000, 0x480000, 0), u16(1),
              new Uint8Array(32), u16(24, 0xffff), box("avcC", description))),
            full("stts", 0, u32(1, count, delta)),
            full("stss", 0, u32(keys.length, ...keys)),
            full("stsc", 0, u32(1, 1, count, 1)),
            full("stsz", 0, u32(0, count, ...chunks.map((c) => c.data.length))),
            full("stco", 0, u32(1, offset)))))));
  const offset = ftyp.length + moov(0).length + 8;
  const size = chunks.reduce((n, c) => n + c.data.length, 0);
  return new Blob([ftyp, moov(offset), u32(size + 8), text("mdat"), ...chunks.map((c) => c.data)], { type: "video/mp4" });
}
