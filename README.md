# shareq

Move a folder or a few files between two devices using nothing but a screen
and a camera. The sender packs them in the browser and plays them as a grid
of changing QR codes. The receiver films that screen, or opens a video of it,
and gets the files back. No network between the two devices, no server, no
uploads, no accounts.

It is made for the case where one machine cannot be connected: a sealed
computer, a locked-down laptop, a kiosk.

## Use it

Open the send page on the device that has the files and the receive page on
the one that should get them. A hosted copy is at
https://shareq.deemwar.com (send: `/send`, receive: `/receive`).

- **Send:** choose a folder or files, then **Start video**. The codes play
  inside a border until you stop them; the border is phone-shaped by default
  and **Landscape** turns it. **Save as video** writes an MP4 to pass on
  instead. **Speed** chooses how many codes are shown and how fast; start
  with Fast or Faster. The small code in the corner opens the receive page
  when a phone scans it.
- **Receive:** **Use camera** and fit the border in the picture, or **Open
  video file**. When everything has arrived the result is checked, and you
  can look at the files, **Save folder** (a zip) or **Share** them to another
  app. The result screen shows the speed and a line of figures about the
  camera and the reader, with a **Copy** button, for reporting a slow or
  failed transfer.

The capture does not have to be clean. Codes that are blurred, missed or
caught mid-change are made up for by later ones (a fountain code), so a poor
capture costs time, not the transfer. The receiver can start at any moment.

## Host it yourself

Each release carries two self-contained pages:

- `send.html`: open it straight from disk, or put it on any web server.
  It needs no network at all, so it can be carried to a sealed machine.
- `receive.html`: put it on any HTTPS host (a camera needs HTTPS or
  `localhost`), or open it from disk in a desktop browser.

Both pages also offer these files as a download link.

Or build the site and serve `dist/` from any static host. The build writes a
`_headers` file (content security policy, camera-only permissions) that
Cloudflare Pages applies as it is; other hosts need the same headers set
their own way.

```bash
bun install        # or npm install
npm run build      # webpack -> dist/, plus the single-file pages
node run.js        # serves dist/ on localhost; --port 8080 for a fixed port
npm test           # round-trip tests through real QR codes and video
```

## Command line

The same transfer between two terminals (needs `ffmpeg`):

```bash
node cli/send.mjs ./my-folder --out transfer.mp4      # a video file
node cli/receive.mjs transfer.mp4 --out ./restored

node cli/send.mjs ./my-folder --out - | node cli/receive.mjs - --out ./restored   # live stream
```

`send --out` also takes a `udp://` or `tcp://` URL; `receive` also takes a
URL or `camera`. The receiver exits 0 only when the files were restored and
verified. Videos made by the command line open in the web page and the other
way round.

## Requirements

- **Sender browser:** any current browser. Folder picking needs a desktop
  browser; phones choose files instead.
- **Receiver browser:** a current Chrome, Edge or Safari. Camera mode needs
  HTTPS or `localhost`.
- **Build and command line:** Node.js 20+; `ffmpeg` for the command line.

## Limits

- Speed depends on the receiving device, because reading the codes is the
  slow part. Measured with a laptop screen and a phone's browser: about
  15 KB/s on a mid-range Android phone and 33 KB/s on a recent iPhone.
  Expect minutes for a megabyte. It is meant for small things: configs,
  keys you choose to move this way, documents.
- Everything is zipped in memory; the pages refuse more than 20 MB.
- One-way: the sender never learns whether the receiver got it.
- Changing the speed during a transfer starts it again.
- Share passes on only the kinds of file the browser accepts: images, PDF,
  text, audio and video. Other text files go as `.txt`; for anything else
  use Save folder.
- Received SVG files are listed but not previewed.
- Results with a particular phone and screen vary. The **Test** link on the
  send page plays a short pattern that tells you which speed your camera
  can read.

## Format

Every QR code holds one binary frame: a 15-byte header (version, 6-byte
transfer id, zip length, frame number) followed by one block. The payload is
a zip; the id is the first 6 bytes of its SHA-256 and is used to verify the
result. The first frames are the blocks in order; later ones are fountain-code
mixes of several blocks, so any large enough set of frames rebuilds the zip.
See `src/protocol.js`.

## License

MIT (see `LICENSE`). Third-party components are listed in
`THIRD-PARTY-NOTICES`.
