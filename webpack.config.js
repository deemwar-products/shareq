import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import HtmlWebpackPlugin from "html-webpack-plugin";

const root = path.dirname(fileURLToPath(import.meta.url));
const css = path.join(root, "src/style.css");

// the one stylesheet is copied as is; no css loader needed
const stylesheet = {
  apply(compiler) {
    const { Compilation, sources } = compiler.webpack;
    compiler.hooks.thisCompilation.tap("stylesheet", (compilation) => {
      compilation.fileDependencies.add(css);
      compilation.hooks.processAssets.tap(
        { name: "stylesheet", stage: Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL },
        () => compilation.emitAsset("style.css", new sources.RawSource(readFileSync(css))),
      );
    });
  },
};

const page = (name, chunks) =>
  new HtmlWebpackPlugin({ hash: true, chunks, template: `./src/${name}.html`, filename: `${name}.html`, inject: "body" });

export default {
  entry: {
    send: "./src/send.js",
    receive: "./src/receive.js",
  },
  output: {
    path: path.join(root, "dist"),
    filename: "[name].bundle.js",
    assetModuleFilename: "[name][ext]",
    publicPath: "/",
    clean: true,
  },
  plugins: [page("index", []), page("send", ["send"]), page("receive", ["receive"]), stylesheet],
  performance: { hints: false },
  mode: "production",
};
