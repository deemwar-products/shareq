// run.js — single entry: `node run.js [--port 0]`
// Pure static server for the webpack bundle. /send packs a picked folder in the
// browser and shows it as a QR video; /receive reads it. No uploads, no backend.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const portArg = process.argv.indexOf("--port");
const PORT = portArg >= 0 ? Number(process.argv[portArg + 1]) || 0 : 0;

const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".wasm": "application/wasm", ".webm": "video/webm",
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x"); // throws on "//": must not take the server down
    let p = url.pathname === "/" ? "/index.html" : url.pathname;
    if (!path.extname(p)) p = p.replace(/\/+$/, "") + ".html";
    const file = path.join(dist, path.normalize(p).replace(/^\/+/, ""));
    if (!file.startsWith(dist)) { res.writeHead(403); res.end("forbidden"); return; }
    const data = await readFile(file);
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
    res.end(data);
  } catch {
    res.writeHead(404); res.end("not found — run `npx webpack` first");
  }
});

server.listen(PORT, "127.0.0.1", () => {
  const a = server.address();
  console.log(`sharefolder http://localhost:${a.port}/`);
});
