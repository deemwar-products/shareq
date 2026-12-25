// End to end through real video: send.mjs -> ffmpeg (-> degradation) -> receive.mjs. Needs ffmpeg.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { encode } from "../src/protocol.js";
import { send, loadFiles } from "../cli/send.mjs";
import { restore, inflate } from "../cli/receive.mjs";
import { degrade, lossy } from "./degrade.mjs";

const SEND = fileURLToPath(new URL("../cli/send.mjs", import.meta.url));
const RECEIVE = fileURLToPath(new URL("../cli/receive.mjs", import.meta.url));
const run = promisify(execFile);
const tmp = await mkdtemp(path.join(tmpdir(), "sharefolder-test-"));
after(() => rm(tmp, { recursive: true, force: true }));
const at = (...p) => path.join(tmp, ...p);

const input = at("demo");
await mkdir(path.join(input, "sub"), { recursive: true });
await writeFile(path.join(input, "a.txt"), "hello தமிழ்\n");
await writeFile(path.join(input, "empty"), "");
await writeFile(path.join(input, "sub", "r.bin"), randomBytes(2500));
await symlink("a.txt", path.join(input, "link"));
const expected = await loadFiles(input);
const clean = at("clean.mp4");
await run("node", [SEND, input, "--out", clean]);
// a poor capture loses codes, and how many depends on the ffmpeg build: these get more spare frames
const spare = at("spare.mp4");
await run("node", [SEND, input, "--out", spare, "--frames-factor", "4"]);
// big enough (~118 blocks) that part of a video cannot be enough
const bigDir = at("big");
await mkdir(bigDir);
await writeFile(path.join(bigDir, "r.bin"), randomBytes(40_000));
const bigExpected = await loadFiles(bigDir);
const big = at("big.mp4");
await run("node", [SEND, bigDir, "--out", big, "--frames-factor", "1"]);

async function assertRestored(dir) {
  assert.deepEqual(await loadFiles(path.join(dir, "demo")), expected);
}
const receive = async (video, name) => {
  await run("node", [RECEIVE, video, "--out", at(name)], { timeout: 120_000 });
  await assertRestored(at(name));
};

test("file round trip; symlinks skipped; existing files need --force", async () => {
  assert.deepEqual(Object.keys(expected), ["demo/a.txt", "demo/empty", "demo/sub/r.bin"]);
  await receive(clean, "out-clean");
  await assert.rejects(run("node", [RECEIVE, clean, "--out", at("out-clean")]), /already exists/);
  await run("node", [RECEIVE, clean, "--out", at("out-clean"), "--force"]);
  await assertRestored(at("out-clean"));
});

test("one code per picture (--tiles 1)", async () => {
  await run("node", [SEND, input, "--out", at("one-tile.mp4"), "--tiles", "1"]);
  await receive(at("one-tile.mp4"), "out-one-tile");
});

test("live pipe: endless sender stops quietly when the receiver is done", async () => {
  const { stderr, stdout } = await run("bash", ["-c",
    'set -o pipefail; node "$0" "$1" --out - | node "$2" - --out "$3"', SEND, input, RECEIVE, at("out-live")], { timeout: 60_000 });
  assert.equal(stdout, "");
  assert.doesNotMatch(stderr, /EPIPE|Broken pipe|Error/i);
  await assertRestored(at("out-live"));
});

test("receiver joins mid-stream", async () => {
  const { stdout } = await run("node", [SEND, bigDir, "--out", "-", "--frames-factor", "3"], { encoding: "buffer", maxBuffer: 1 << 28 });
  await writeFile(at("late.ts"), stdout.subarray(Math.floor(stdout.length * 0.23 / 188) * 188 + 77));
  await run("node", [RECEIVE, at("late.ts"), "--out", at("out-late")]);
  assert.deepEqual(await loadFiles(path.join(at("out-late"), "big")), bigExpected);
});

test("truncated video exits non-zero with the missing count and writes nothing", async () => {
  await run("ffmpeg", ["-v", "error", "-i", big, "-t", "1.2", "-c", "copy", at("cut.mp4")]);
  await assert.rejects(run("node", [RECEIVE, at("cut.mp4"), "--out", at("out-cut")]), (e) => {
    assert.ok(e.code > 0);
    assert.match(e.stderr, /missing [1-9]\d*\/\d+ blocks/);
    return true;
  });
  await assert.rejects(readdir(at("out-cut")), /ENOENT/);
});

test("unsafe zip paths are rejected", async () => {
  const data = new Uint8Array([1]);
  for (const bad of ["../evil", "a/../../evil", "/abs", "a\\..\\b", "C:/x", "a//b", "./a", "a\0b"]) {
    await assert.rejects(restore({ "ok": data, [bad]: data }, at("out-bad")), /unsafe path/, bad);
  }
  await assert.rejects(readdir(at("out-bad")), /ENOENT/);
  await mkdir(at("out-sym"));
  await mkdir(at("outside"));
  await symlink(at("outside"), at("out-sym", "d"));
  await assert.rejects(restore({ "d/x": data }, at("out-sym"), { force: true }), /symlink/);
  assert.deepEqual(await readdir(at("outside")), []);
  // and through the CLI, from a video made by a hostile sender
  await send(await encode({ "../escaped": data }), { out: at("evil.mp4") });
  await assert.rejects(run("node", [RECEIVE, at("evil.mp4"), "--out", at("out-evil")]), /unsafe path/);
  await assert.rejects(readFile(at("escaped")), /ENOENT/);
});

test("colliding names are refused and nothing is left behind", async () => {
  const data = new Uint8Array([1]);
  for (const files of [{ "A.txt": data, "a.txt": data }, { "d/x": data, "D/y": data }, { a: data, "a/x": data }]) {
    await assert.rejects(restore(files, at("out-case"), { force: true }), /collide/);
  }
  // a name the file system cannot store fails while staging
  await assert.rejects(restore({ ok: data, ["n".repeat(300)]: data }, at("out-case")), /ENAMETOOLONG/);
  await assert.rejects(readdir(at("out-case")), /ENOENT/);
  await mkdir(at("out-keep", "taken"), { recursive: true });
  await assert.rejects(restore({ ok: data, taken: data }, at("out-keep"), { force: true }), /collide/);
  assert.deepEqual(await readdir(at("out-keep")), ["taken"]);
});

test("a colon in a name survives the round trip", { skip: process.platform === "win32" }, async () => {
  await writeFile(at("a:b.txt"), "colon");
  await run("node", [SEND, at("a:b.txt"), "--out", at("colon.mp4")]);
  await run("node", [RECEIVE, at("colon.mp4"), "--out", at("out-colon")]);
  assert.equal(await readFile(at("out-colon", "a:b.txt"), "utf8"), "colon");
});

test("bad arguments leave the output file alone", async () => {
  await writeFile(at("keep.mp4"), "precious");
  for (const bad of [["--size", "100"], ["--tiles", "5"], ["--frames-factor", "0"]]) {
    await assert.rejects(run("node", [SEND, input, "--out", at("keep.mp4"), ...bad]));
    assert.equal(await readFile(at("keep.mp4"), "utf8"), "precious", bad.join(" "));
  }
  await assert.rejects(run("node", [SEND, at("keep.mp4"), "--out", at("keep.mp4")]), /overwrite the file being sent/);
  assert.equal(await readFile(at("keep.mp4"), "utf8"), "precious");
});

test("the output video is never part of what is sent", async () => {
  const dir = at("self");
  await mkdir(dir);
  await writeFile(path.join(dir, "a.txt"), "a");
  await writeFile(path.join(dir, "sharefolder.mp4"), "old");
  for (let i = 0; i < 2; i++) await run("node", [SEND, dir, "--out", path.join(dir, "new.mp4")]);
  await run("node", [RECEIVE, path.join(dir, "new.mp4"), "--out", at("out-self")]);
  assert.deepEqual(await readdir(at("out-self", "self")), ["a.txt"]);
});

test("size limits: input refused before reading, zip bombs before inflating", async () => {
  await writeFile(at("huge"), "");
  await truncate(at("huge"), 200_000_001); // sparse
  await assert.rejects(run("node", [SEND, at("huge"), "--out", at("huge.mp4")]), /too large/);
  await assert.rejects(readFile(at("huge.mp4")), /ENOENT/);
  const bomb = zipSync({ a: new Uint8Array(600), b: new Uint8Array(600) });
  assert.throws(() => inflate(bomb, 1000), /too large/);
  assert.equal(Object.keys(inflate(bomb, 1200)).length, 2);
});

test("missing ffmpeg is a clear error", async () => {
  for (const args of [[SEND, input, "--out", at("x.mp4")], [RECEIVE, clean]]) {
    await assert.rejects(run(process.execPath, args, { env: { PATH: tmp } }), /ffmpeg not found/);
  }
});

for (const kind of ["blur480", "noise320", "defocus", "camera"]) {
  test("degraded video: " + kind, async () => {
    await degrade(spare, at(kind + ".mp4"), kind);
    await receive(at(kind + ".mp4"), "out-" + kind);
  });
}

test("30% loss: a video with no spare frames fails, the endless live stream completes", async () => {
  await run("ffmpeg", ["-v", "error", "-i", big, "-vf", lossy(160), "-c:v", "libx264", at("lossy.mp4")]);
  await assert.rejects(run("node", [RECEIVE, at("lossy.mp4"), "--out", at("out-one")]), /missing [1-9]/);
  await run("bash", ["-c",
    'node "$0" "$1" --out - | ffmpeg -v quiet -i pipe:0 -vf "$4" -c:v libx264 -preset veryfast -tune zerolatency -g 17 -f mpegts pipe:1 | node "$2" - --out "$3"',
    SEND, bigDir, RECEIVE, at("out-loss"), lossy(160)], { timeout: 120_000 });
  assert.deepEqual(await loadFiles(path.join(at("out-loss"), "big")), bigExpected);
});
