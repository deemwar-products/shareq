// smoke.mjs — start run.js on a random port; assert the pages serve and the .wasm has its MIME type.
// Needs a built dist/. Exits non-zero on any failure. Used by `task check`.
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const server = spawn("node", ["run.js"], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
const fail = (msg) => { server.kill(); console.error(`smoke FAIL: ${msg}`); process.exit(1); };

let out = "";
const port = await new Promise((resolve) => {
  const timer = setTimeout(() => fail("server did not report a port"), 5000);
  server.stdout.on("data", (d) => {
    const m = (out += d).match(/(?:localhost|127\.0\.0\.1):(\d+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});

const get = async (p) => {
  const res = await fetch(`http://localhost:${port}${p}`);
  if (res.status !== 200) fail(`${p} -> ${res.status}`);
  return res;
};
for (const p of ["/", "/send", "/receive", "/send.html", "/receive.html"]) await get(p);

const wasm = (await readdir(new URL("../dist", import.meta.url), { recursive: true })).find((f) => f.endsWith(".wasm"));
if (!wasm) fail("no .wasm asset in dist/ (run the build first)");
const type = (await get("/" + wasm)).headers.get("content-type");
if (type !== "application/wasm") fail(`/${wasm} served as ${type}`);

import { readFile } from "node:fs/promises";
const h = await readFile(new URL("../dist/_headers", import.meta.url), "utf8");
for (const needle of ["Content-Security-Policy:", "frame-ancestors 'none'", "Strict-Transport-Security:", "Permissions-Policy:", "X-Frame-Options: DENY"])
  if (!h.includes(needle)) fail(`dist/_headers is missing ${needle}`);

server.kill();
console.log(`smoke OK: pages served 200, /${wasm} is application/wasm, _headers present`);
