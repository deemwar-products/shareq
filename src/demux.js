// demux.js: just enough MP4/MOV (also fragmented) and WebM to feed VideoDecoder.
// demux(blob) -> { config, samples: [{offset, size, time (us), key}], read(sample) -> Uint8Array }
// Rotation metadata is ignored on purpose: a QR code reads the same at any angle.

function windowed(blob, span = 4 << 20) {
  let from = 0, buffer = new Uint8Array(0);
  return async (offset, length) => {
    if (offset < from || offset + length > from + buffer.length) {
      from = offset;
      buffer = new Uint8Array(await blob.slice(offset, offset + Math.max(span, length)).arrayBuffer());
    }
    return buffer.subarray(offset - from, offset - from + length);
  };
}

const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b, o) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const hex = (n) => n.toString(16).padStart(2, "0");

export async function demux(blob) {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const read = windowed(blob);
  const file = head[0] === 0x1a && head[1] === 0x45 ? await webm(blob.size, read) : await mp4(blob.size, read);
  if (!file.samples.length) throw new Error("no video samples");
  return { ...file, read: async (s) => (await read(s.offset, s.size)).slice() };
}

// ---- MP4 / MOV ----
function boxes(b, from = 0, to = b.length) {
  const out = [];
  for (let at = from; at + 8 <= to; ) {
    let size = u32(b, at), head = 8;
    if (size === 1) { size = u64(b, at + 8); head = 16; } else if (size === 0) size = to - at;
    if (size < head) break;
    out.push({ type: fourcc(b, at + 4), start: at + head, end: Math.min(to, at + size), at });
    at += size;
  }
  return out;
}
const child = (b, box, type) => box && boxes(b, box.start, box.end).find((x) => x.type === type);
const path = (b, box, ...types) => types.reduce((x, t) => child(b, x, t), box);

function codecOf(b, entry) {
  // a visual sample entry: 78 bytes of fixed fields, then boxes
  const config = { codedWidth: (b[entry.start + 24] << 8) | b[entry.start + 25], codedHeight: (b[entry.start + 26] << 8) | b[entry.start + 27] };
  const inner = boxes(b, entry.start + 78, entry.end);
  const get = (t) => inner.find((x) => x.type === t);
  const avcC = get("avcC"), hvcC = get("hvcC"), av1C = get("av1C");
  if (avcC) {
    const d = b.slice(avcC.start, avcC.end);
    return { ...config, codec: "avc1." + hex(d[1]) + hex(d[2]) + hex(d[3]), description: d };
  }
  if (hvcC) {
    const d = b.slice(hvcC.start, hvcC.end);
    let flags = u32(d, 2), reversed = 0;
    for (let i = 0; i < 32; i++) { reversed = (reversed * 2 + (flags & 1)) >>> 0; flags >>>= 1; }
    const constraints = [...d.subarray(6, 12)];
    while (constraints.length && !constraints.at(-1)) constraints.pop();
    const codec = ["hvc1", ["", "A", "B", "C"][d[1] >> 6] + (d[1] & 31), reversed.toString(16), (d[1] & 32 ? "H" : "L") + d[12],
      ...constraints.map((x) => x.toString(16))].join(".");
    return { ...config, codec, description: d };
  }
  if (av1C) {
    const level = b[av1C.start + 1] & 31, high = b[av1C.start + 2] & 64;
    return { ...config, codec: "av01." + (b[av1C.start + 1] >> 5) + "." + String(level).padStart(2, "0") + "M." + (high ? "10" : "08") };
  }
  if (entry.type === "vp09") return { ...config, codec: "vp09.00.40.08" };
  if (entry.type === "vp08") return { ...config, codec: "vp8" };
  throw new Error("unknown video codec " + entry.type);
}

async function mp4(size, read) {
  let moov = null;
  const fragments = [];
  for (let at = 0; at + 8 <= size; ) {
    const h = await read(at, Math.min(16, size - at));
    let length = u32(h, 0);
    if (length === 1) length = u64(h, 8); else if (length === 0) length = size - at;
    if (length < 8) break;
    const type = fourcc(h, 4);
    if (type === "moov") moov = (await read(at, length)).slice();
    // a fragment cut off at the end of a recording is left out
    if (type === "moof" && at + length <= size) fragments.push({ at, data: (await read(at, length)).slice() });
    at += length;
  }
  if (!moov) throw new Error("not a video file");
  const root = boxes(moov)[0];
  const trak = boxes(moov, root.start, root.end).filter((x) => x.type === "trak")
    .find((t) => fourcc(moov, path(moov, t, "mdia", "hdlr").start + 8) === "vide");
  if (!trak) throw new Error("no video track");
  const tkhd = child(moov, trak, "tkhd"), mdhd = path(moov, trak, "mdia", "mdhd");
  const trackId = u32(moov, tkhd.start + (moov[tkhd.start] ? 20 : 12));
  const timescale = u32(moov, mdhd.start + (moov[mdhd.start] ? 20 : 12));
  const table = path(moov, trak, "mdia", "minf", "stbl");
  const stsd = child(moov, table, "stsd");
  const config = codecOf(moov, boxes(moov, stsd.start + 8, stsd.end)[0]);
  const samples = [], us = (t) => Math.round((t * 1e6) / timescale);

  const stsz = child(moov, table, "stsz");
  const count = stsz ? u32(moov, stsz.start + 8) : 0;
  if (count) {
    const fixed = u32(moov, stsz.start + 4);
    const co64 = child(moov, table, "co64"), stco = co64 || child(moov, table, "stco");
    const stsc = child(moov, table, "stsc"), stts = child(moov, table, "stts"), ctts = child(moov, table, "ctts"), stss = child(moov, table, "stss");
    const keys = stss && new Set(Array.from({ length: u32(moov, stss.start + 4) }, (_, i) => u32(moov, stss.start + 8 + i * 4)));
    const runs = (box) => (box ? Array.from({ length: u32(moov, box.start + 4) }, (_, i) => [u32(moov, box.start + 8 + i * 8), u32(moov, box.start + 12 + i * 8) | 0]) : []);
    const times = [];
    let t = 0;
    for (const [n, delta] of runs(stts)) for (let i = 0; i < n; i++, t += delta) times.push(t);
    let n = 0;
    for (const [n2, offset] of runs(ctts)) for (let i = 0; i < n2 && n < times.length; i++) times[n++] += offset;
    const chunks = u32(moov, stco.start + 4), rules = u32(moov, stsc.start + 4);
    let sample = 0, rule = 0;
    for (let c = 0; c < chunks && sample < count; c++) {
      while (rule + 1 < rules && u32(moov, stsc.start + 8 + (rule + 1) * 12) <= c + 1) rule++;
      let offset = co64 ? u64(moov, stco.start + 8 + c * 8) : u32(moov, stco.start + 8 + c * 4);
      for (let i = u32(moov, stsc.start + 12 + rule * 12); i > 0 && sample < count; i--, sample++) {
        const length = fixed || u32(moov, stsz.start + 12 + sample * 4);
        samples.push({ offset, size: length, time: us(times[sample] ?? 0), key: !keys || keys.has(sample + 1) });
        offset += length;
      }
    }
  }

  // fragmented files (what MediaRecorder writes)
  const mvex = boxes(moov, root.start, root.end).find((x) => x.type === "mvex");
  const trex = mvex && boxes(moov, mvex.start, mvex.end).find((x) => x.type === "trex" && u32(moov, x.start + 4) === trackId);
  const defaults = trex ? { duration: u32(moov, trex.start + 12), size: u32(moov, trex.start + 16), flags: u32(moov, trex.start + 20) } : {};
  let clock = 0;
  for (const { at, data } of fragments) {
    const moof = boxes(data)[0];
    for (const traf of boxes(data, moof.start, moof.end).filter((x) => x.type === "traf")) {
      const tfhd = child(data, traf, "tfhd");
      const flags = u32(data, tfhd.start) & 0xffffff;
      if (u32(data, tfhd.start + 4) !== trackId) continue;
      let p = tfhd.start + 8, base = at;
      const d = { ...defaults };
      if (flags & 1) { base = u64(data, p); p += 8; }
      if (flags & 2) p += 4;
      if (flags & 8) { d.duration = u32(data, p); p += 4; }
      if (flags & 16) { d.size = u32(data, p); p += 4; }
      if (flags & 32) d.flags = u32(data, p);
      const tfdt = child(data, traf, "tfdt");
      if (tfdt) clock = data[tfdt.start] ? u64(data, tfdt.start + 4) : u32(data, tfdt.start + 4);
      let offset = base;
      for (const trun of boxes(data, traf.start, traf.end).filter((x) => x.type === "trun")) {
        const f = u32(data, trun.start) & 0xffffff, n = u32(data, trun.start + 4);
        let q = trun.start + 8, first = null;
        if (f & 1) { offset = base + (u32(data, q) | 0); q += 4; }
        if (f & 4) { first = u32(data, q); q += 4; }
        for (let i = 0; i < n; i++) {
          let duration = d.duration, length = d.size, sflags = i === 0 && first !== null ? first : d.flags, shift = 0;
          if (f & 0x100) { duration = u32(data, q); q += 4; }
          if (f & 0x200) { length = u32(data, q); q += 4; }
          if (f & 0x400) { sflags = u32(data, q); q += 4; }
          if (f & 0x800) { shift = u32(data, q) | 0; q += 4; }
          if (offset + length <= size) samples.push({ offset, size: length, time: us(clock + shift), key: !(sflags & 0x10000) });
          offset += length;
          clock += duration;
        }
      }
    }
  }
  return { config, samples };
}

// ---- WebM ----
// Segment, Cluster, BlockGroup, Tracks and TrackEntry are walked into, so unknown sizes do not matter.
const INSIDE = new Set([0x18538067, 0x1f43b675, 0xa0, 0x1654ae6b, 0xae, 0x1549a966, 0xe0]);

async function webm(size, read) {
  const samples = [], tracks = [];
  let scale = 1e6, cluster = 0, track = null, grouped = null;
  const number = (b) => b.reduce((n, x) => n * 256 + x, 0);
  for (let at = 0; at + 2 <= size; ) {
    const h = await read(at, Math.min(12, size - at));
    const idLength = Math.clz32(h[0]) - 23;
    if (idLength < 1 || idLength > 4) break;
    const id = number(h.subarray(0, idLength));
    const first = h[idLength], sizeLength = Math.clz32(first) - 23;
    if (sizeLength < 1 || sizeLength > 8) break;
    let length = number(h.subarray(idLength + 1, idLength + sizeLength)) + (first & (0xff >> sizeLength)) * 256 ** (sizeLength - 1);
    const start = at + idLength + sizeLength;
    if (INSIDE.has(id)) {
      if (id === 0xae) tracks.push((track = {}));
      if (id === 0xa0) grouped = null;
      at = start;
      continue;
    }
    if (start + length > size) break;
    if (id === 0x2ad7b1) scale = number(await read(start, length));
    else if (id === 0xe7) cluster = number(await read(start, length));
    else if (id === 0xd7) track.number = number(await read(start, length));
    else if (id === 0x83) track.type = number(await read(start, length));
    else if (id === 0x86) track.codec = String.fromCharCode(...(await read(start, length)));
    else if (id === 0x63a2) track.private = (await read(start, length)).slice();
    else if (id === 0xb0) track.width = number(await read(start, length));
    else if (id === 0xba) track.height = number(await read(start, length));
    else if (id === 0xfb && grouped) grouped.key = false; // ReferenceBlock
    else if (id === 0xa3 || id === 0xa1) {
      const b = await read(start, Math.min(length, 12));
      const n = Math.clz32(b[0]) - 23;
      const trackNumber = number(b.subarray(1, n)) + (b[0] & (0xff >> n)) * 256 ** (n - 1);
      const relative = ((b[n] << 8) | b[n + 1]) << 16 >> 16;
      const sample = { track: trackNumber, offset: start + n + 3, size: length - n - 3, time: Math.round(((cluster + relative) * scale) / 1000), key: id === 0xa3 ? !!(b[n + 2] & 0x80) : true };
      if (id === 0xa1) grouped = sample;
      samples.push(sample);
    }
    at = start + length;
  }
  const video = tracks.find((t) => t.type === 1);
  if (!video) throw new Error("no video track");
  const config = { codedWidth: video.width, codedHeight: video.height };
  if (video.codec === "V_VP8") config.codec = "vp8";
  else if (video.codec === "V_VP9") config.codec = "vp09.00.40.08";
  else if (video.codec === "V_AV1") config.codec = "av01.0.08M.08";
  else if (video.codec === "V_MPEG4/ISO/AVC") {
    config.codec = "avc1." + [1, 2, 3].map((i) => hex(video.private[i])).join("");
    config.description = video.private;
  } else throw new Error("unknown video codec " + video.codec);
  return { config, samples: samples.filter((s) => s.track === video.number) };
}
