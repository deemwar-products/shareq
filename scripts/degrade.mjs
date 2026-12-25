// Simulated bad captures of a sender video. A simulation, not a real phone.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const DEGRADE = {
  blur480: ["scale=480:480,gblur=sigma=1.2", "-crf", "30"],
  noise320: ["scale=320:320,noise=alls=30:allf=t", "-crf", "30"],
  defocus: ["format=gray,gblur=sigma=3", "-crf", "28"],
  camera: camera(720),
  camera1080: camera(1080),
};

// handheld phone: 33 ms exposure (smears the QR transitions only), 29.97 fps drifting against the
// sender, the picture filling 89% of the height, rotated, keystoned, washed out, slightly soft and
// noisy, low bitrate
function camera(h) {
  const k = h / 720, px = (n) => Math.round(n * k);
  return [
    `fps=120,tmix=frames=4,fps=30000/1001,scale=-2:${px(640)},pad=${px(1280)}:${h}:(ow-iw)/2:(oh-ih)/2:color=0x606060,` +
    `rotate=4*PI/180:fillcolor=0x606060,perspective=x0=${px(25)}:y0=${px(12)}:x1=W-${px(8)}:y1=0:x2=0:y2=H:x3=W-${px(30)}:y3=H-${px(18)},` +
    `eq=contrast=0.6:brightness=0.04,gblur=sigma=${h > 720 ? 1 : 0.8},noise=alls=8:allf=t`,
    "-b:v", h > 720 ? "1800k" : "800k",
  ];
}

// Loss: 30% of whole QR dwells gone (a different set every loop), then 30% of the remaining video
// frames, resampled at an awkward rate (gaps freeze on the last picture).
export const lossy = (frameMs = 250) =>
  `select='lt(mod(abs(sin(floor(t*${1000 / frameMs})*12.9898))*43758.5453,1),0.7)',select='lt(random(0),0.7)',fps=17`;

export async function degrade(input, output, kind, frameMs) {
  let [filter, ...rate] = DEGRADE[kind.replace("+loss", "")];
  if (kind.endsWith("+loss")) filter += "," + lossy(frameMs);
  await promisify(execFile)("ffmpeg", ["-v", "error", "-y", "-i", input, "-vf", filter,
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", ...rate, output]);
}
