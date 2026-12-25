# shareq

Send a folder or files from one device to another as a grid of changing QR
codes on a screen, read by a camera or from a video file: no network between
them, no server. Use this skill to run a transfer from a terminal, or to help
someone use the web pages.

## Install

```bash
git clone <this-repo> && cd shareq
npm install && npm run build
```

The command line needs `ffmpeg` on PATH.

## Transfer from a terminal

```bash
node cli/send.mjs <folder|file> --out transfer.mp4    # make the video
node cli/receive.mjs transfer.mp4 --out <dir>         # restore from it
node cli/send.mjs <folder> --out - | node cli/receive.mjs - --out <dir>   # live
```

`receive` exits 0 only after the files are restored and their checksum
verified; otherwise it exits non-zero and prints how many pieces are missing.
It never overwrites an existing file without `--force`.

## Transfer in a browser

`node run.js` prints the local URL. Sender: `/send`, choose a folder or
files, pick a Speed, Start video. Receiver: `/receive`, Use camera or Open
video file, then Save folder or Share. `dist/send-standalone.html` works
opened from disk with no network.

## What to respect

- Speed is set by the receiving device: roughly 15 to 35 KB per second with
  a phone. Do not promise large folders; say how long a transfer will take
  before starting it.
- Lost codes are normal; later codes make up for them. Keep the sender
  playing until the receiver finishes; do not report success before the
  receiver verifies.
- Decoding uses zxing-wasm; other decoders failed on poor video. Do not swap it.
- The wire format lives in `src/protocol.js` and is shared by the pages and
  the command line. Change it only there, and run `npm test`.

## Verify changes

`task check`: build, round-trip tests (including blurred, noisy and lossy
video), and a smoke test of the static server.
