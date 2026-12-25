// standalone.mjs — after the webpack build, writes each page as ONE file with its stylesheet and
// script inside, so it can be opened straight from disk on a machine with no server and no network:
//   dist/send-standalone.html     the send page
//   dist/receive-standalone.html  the receive page, with its reader worker and wasm inside too
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import webpack from "webpack";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = new URL("../dist/", import.meta.url);
const read = (name) => readFile(new URL(name, dist), "utf8");
const css = (await read("style.css")).replace(/<\/style/gi, "<\\/style");
const inline = (js) => js.replace(/<\/script/gi, "<\\/script");

/** Replaces what must be there; a build that no longer has it stops here. */
function swap(text, pattern, value, what) {
  if (!pattern.test(text)) throw new Error("standalone: " + what + " not found");
  return text.replace(pattern, () => value);
}

async function page(name, scripts) {
  let html = await read(name + ".html");
  html = swap(html, /<link rel="?stylesheet"? href="?\/style\.css[^>]*>/, "<style>" + css + "</style>", "stylesheet link in " + name);
  const tag = new RegExp('<script defer(="defer")? src="?/' + name + '\\.bundle\\.js[^>]*></script>');
  html = swap(html, tag, "", "script tag in " + name);
  html = swap(html, /<\/body>/, scripts.map((js) => "<script>" + inline(js) + "</script>").join("") + "</body>", "end of " + name);
  // the single file does not offer to download itself
  html = swap(html, /<a id="?offline"?[^>]*>[^<]*<\/a>/, "", "download link in " + name);
  // links to the site's other addresses open this same file again
  html = html.replace(/(<a [^>]*?href=)"?\/(?:receive|send)?"?(?=[\s>])/g, '$1""');
  if (/(src|href)=["']?\//i.test(html.replace(/<script>[\s\S]*?<\/script>/g, ""))) throw new Error("standalone: a link to another file is left in " + name);
  await writeFile(new URL(name + "-standalone.html", dist), html);
  console.log("standalone: dist/" + name + "-standalone.html " + Math.round(Buffer.byteLength(html) / 1024) + " KB");
}

/** The reader worker built on its own, as one script with nothing left to load. */
async function workerSource() {
  const out = await mkdtemp(path.join(tmpdir(), "sharefolder-worker-"));
  try {
    const stats = await promisify(webpack)({
      mode: "production", context: root, target: "webworker", devtool: false,
      entry: "./src/scan.worker.js", output: { path: out, filename: "worker.js", publicPath: "" },
      plugins: [new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 })],
      performance: { hints: false },
    });
    if (stats.hasErrors()) throw new Error("standalone: " + stats.toString("errors-only"));
    return await readFile(path.join(out, "worker.js"), "utf8");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

await page("send", [await read("send.bundle.js")]);

const wasm = "data:application/wasm;base64," + (await readFile(new URL("zxing_reader.wasm", dist))).toString("base64");
const worker = JSON.stringify(await workerSource()).replace(/</g, "\\u003c");
let js = await read("receive.bundle.js");
js = swap(js, /new Worker\(new URL\(\w+\.p\+\w+\.u\(\w+\),\w+\.b\)\)/, "new Worker(self.scanWorker)", "the worker in receive.bundle.js");
js = swap(js, /\w+\.p\+"zxing_reader\.wasm"/, JSON.stringify(wasm), "the wasm address in receive.bundle.js");
await page("receive", ['self.scanWorker=URL.createObjectURL(new Blob([' + worker + '],{type:"text/javascript"}))', js]);
