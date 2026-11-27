import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crossfadeConcat, hasAudio, probeDuration, probeLufs } from "./ffmpeg.js";

const run = promisify(execFile);
const FF = process.env.FFMPEG_PATH ?? "ffmpeg";

async function synth(file: string, withAudio: boolean, color: string) {
  const args = ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=160x90:r=24:d=1`];
  if (withAudio) args.push("-f", "lavfi", "-i", "sine=frequency=440:duration=1");
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p");
  if (withAudio) args.push("-c:a", "aac", "-shortest");
  args.push(file);
  await run(FF, args);
}

test("crossfadeConcat: clipes com e sem audio misturados geram silencio para os mudos", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fc-"));
  try {
    const a = path.join(dir, "a.mp4"), b = path.join(dir, "b.mp4"), c = path.join(dir, "c.mp4"), out = path.join(dir, "out.mp4");
    await synth(a, true, "red"); await synth(b, false, "green"); await synth(c, true, "blue");
    await crossfadeConcat({ clips: [a, b, c], out, crossfadeFrames: 3 });
    assert.equal(await hasAudio(out), true);
    const d = await probeDuration(out);
    assert.ok(d > 2.6 && d < 3.0, `duracao inesperada ${d}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("crossfadeConcat: nenhum clipe com audio => saida sem audio", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fc-"));
  try {
    const a = path.join(dir, "a.mp4"), b = path.join(dir, "b.mp4"), out = path.join(dir, "out.mp4");
    await synth(a, false, "red"); await synth(b, false, "green");
    await crossfadeConcat({ clips: [a, b], out });
    assert.equal(await hasAudio(out), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("crossfadeConcat: trimHead/trimTail + overlapFrames + audioCrossfade/normalizeAudio encurtam a duração como calculado", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fc-"));
  try {
    const a = path.join(dir, "a.mp4"), b = path.join(dir, "b.mp4"), c = path.join(dir, "c.mp4"), out = path.join(dir, "out.mp4");
    await synth(a, true, "red"); await synth(b, true, "green"); await synth(c, true, "blue"); // 24 frames cada
    await crossfadeConcat({ clips: [a, b, c], out, trimHead: 1, trimTail: 2, overlapFrames: 6, audioCrossfade: 0.25, normalizeAudio: true });
    assert.equal(await hasAudio(out), true);
    // 3 * (24-3) - 2 * 6 = 51 frames = 2.125 s
    const d = await probeDuration(out);
    assert.ok(Math.abs(d - 2.125) < 0.08, `duracao inesperada ${d}`);
    assert.ok((await probeLufs(out)) !== null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("crossfadeConcat: trim que consome o clipe inteiro é rejeitado", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fc-"));
  try {
    const a = path.join(dir, "a.mp4"), b = path.join(dir, "b.mp4");
    await synth(a, false, "red"); await synth(b, false, "green");
    await assert.rejects(crossfadeConcat({ clips: [a, b], out: path.join(dir, "o.mp4"), trimHead: 10, trimTail: 10, overlapFrames: 6 }), /consomem/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
