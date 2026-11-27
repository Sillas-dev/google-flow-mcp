import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Anchor, Cast, Entity } from "./schemas.js";
import { datedNote, readCast, writeCast } from "./state.js";
import { setAnchor } from "./cast.js";
import { buildChecklist, buildClipChecklist, evaluateColorDrift, frameTimes, hueProfile, hueShiftDeg, mergeProfiles, paletteDriftPct, prepareQa, recordQa } from "./qa.js";

const run = promisify(execFile);
const FF = process.env.FFMPEG_PATH ?? "ffmpeg";

/** rgb24 sintético: fração `share` de pixels com a cor `c`, resto cinza. */
function img(parts: Array<[number, [number, number, number]]>, n = 1000): Uint8Array {
  const out = new Uint8Array(n * 3);
  let i = 0;
  for (const [share, c] of parts) for (let k = 0; k < Math.round(share * n) && i < n; k++, i++) out.set(c, i * 3);
  while (i < n) { out.set([200, 200, 200], i * 3); i++; }
  return out;
}
const PEACH: [number, number, number] = [230, 170, 120];
const TEAL: [number, number, number] = [40, 120, 110];
const OLIVE: [number, number, number] = [120, 120, 40];

test("hueProfile: ignora cinza/preto e acha matiz dominante", () => {
  const p = hueProfile(img([[0.3, PEACH], [0.2, TEAL]]));
  assert.ok(Math.abs(p.chromaticShare - 0.5) < 0.01);
  assert.ok(p.dominantHue! > 15 && p.dominantHue! < 35); // pêssego (~25°) domina
  assert.equal(hueProfile(img([])).dominantHue, null);
});

test("deriva de paleta: mesma cor ~0; jaqueta teal->oliva sobe muito; sem cor -> null", () => {
  const ref = hueProfile(img([[0.3, PEACH], [0.2, TEAL]]));
  assert.ok(paletteDriftPct(ref, ref)! < 0.01 && hueShiftDeg(ref, ref)! < 0.01);
  const drift = hueProfile(img([[0.3, PEACH], [0.2, OLIVE]]));
  assert.ok(paletteDriftPct(ref, drift)! > 25);
  assert.ok(hueShiftDeg(ref, drift)! > 20);
  assert.equal(paletteDriftPct(ref, hueProfile(img([]))), null);
});

test("evaluateColorDrift: sinaliza só acima do limiar configurável", () => {
  const ref = hueProfile(img([[0.3, PEACH], [0.2, TEAL]]));
  const frames = [ref, hueProfile(img([[0.3, PEACH], [0.2, OLIVE]])), hueProfile(img([]))];
  const r = evaluateColorDrift(ref, frames, 12.5);
  assert.deepEqual(r.map((f) => f.flagged), [false, true, false]);
  assert.match(r[2].note ?? "", /sem pixels cromáticos/);
  assert.equal(evaluateColorDrift(ref, frames, 90)[1].flagged, false);
  assert.ok(mergeProfiles([ref, ref]).dominantHue !== null);
});

test("frameTimes: uniforme, com primeiro e último", () => {
  assert.deepEqual(frameTimes(5, 4), [0, 1, 2, 3, "last"]);
  assert.deepEqual(frameTimes(1, 4), [0, "last"]);
});

test("checklist: styleRules viram regras; cor/acessório/rosto/proporção; formato do clipe", () => {
  const e = Entity.parse({ id: "ovelha", name: "Ovelha", type: "character", createdAt: "x", description: "teal denim jacket, cream wool",
    notes: { styleRules: "Óculos aviador sempre ligados; olhos nunca visíveis", wardrobe: "jaqueta jeans verde-petróleo" } });
  const c = buildChecklist(e);
  assert.equal(c.filter((i) => i.kind === "regra").length, 2);
  assert.ok(c.some((i) => /NÃO PODE QUEBRAR: Óculos aviador/.test(i.text)));
  assert.ok(c.some((i) => /Cor da roupa/.test(i.text) && /teal/.test(i.text)));
  assert.ok(c.some((i) => /Acessórios/.test(i.text)) && c.some((i) => /Rosto/.test(i.text)) && c.some((i) => /Proporções/.test(i.text)));
  assert.match(buildClipChecklist({ aspect: "9:16", videoSize: { width: 360, height: 640 } })[0].text, /\[ok\]/);
  assert.match(buildClipChecklist({ aspect: "16:9", videoSize: { width: 360, height: 640 } })[0].text, /DIVERGE/);
});

test("approvalNote: opcional, migração compatível, gravado por setAnchor com data", async () => {
  assert.equal(Anchor.parse({ id: "a", path: "p" }).approvalNote, undefined); // cast antigo continua válido
  assert.match(datedNote("ok", new Date(2026, 10, 26))!, /^2026-11-26: ok$/);
  assert.equal(datedNote("  "), undefined);
  const dir = await mkdtemp(path.join(os.tmpdir(), "qa-an-"));
  try {
    await writeCast(dir, Cast.parse({ updatedAt: "x", entities: [{ id: "e", name: "E", type: "character", createdAt: "x", anchors: [{ id: "a1", path: "x.png" }, { id: "a2", path: "y.png" }] }] }));
    const ap = await setAnchor(dir, "e", { anchorId: "a1", approved: true, approvalNote: "cor da jaqueta ok" });
    assert.match(ap.approvalNote!, /^\d{4}-\d{2}-\d{2}: cor da jaqueta ok$/);
    const rj = await setAnchor(dir, "e", { anchorId: "a2", approved: false, rejectionNote: "rosto mudou" });
    assert.match(rj.approvalNote!, /rosto mudou$/); // padrão = nota de rejeição
    assert.match((await readCast(dir))!.entities[0].anchors[0].approvalNote!, /cor da jaqueta ok/); // persistido
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("qa_identity ponta a ponta (ffmpeg sintético) + registro do veredito e meta.json", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qa-e2e-"));
  try {
    await mkdir(path.join(dir, "clips"), { recursive: true });
    const anchor = path.join(dir, "anc.png");
    await run(FF, ["-y", "-f", "lavfi", "-i", "color=c=0x287870:s=96x128:d=1", "-frames:v", "1", anchor]);
    const clip = path.join(dir, "clips", "c1.mp4");
    await run(FF, ["-y", "-f", "lavfi", "-i", "color=c=0x787828:s=90x160:r=24:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip]); // oliva: deriva
    await writeFile(path.join(dir, "clips", "c1.meta.json"), JSON.stringify({ file: "c1.mp4" }));
    await writeCast(dir, Cast.parse({ updatedAt: "x", entities: [{ id: "e", name: "E", type: "character", createdAt: "x", description: "d",
      anchors: [{ id: "a1", path: anchor, status: "approved", approvalNote: "n" }] }] }));
    const r = await prepareQa(dir, "clips/c1.mp4", { entities: ["e"], frames: 3 });
    assert.equal(r.frames.length, 3);
    assert.equal(r.frames[2].timeSec, "last");
    assert.ok((await readFile(r.sheetPath)).length > 1000);
    assert.deepEqual(r.color.flaggedFrames, [0, 1, 2]); // teal x oliva sólidos
    assert.match(r.color.aviso, /AUXILIAR/);
    await assert.rejects(recordQa(dir, "clips/c1.mp4", { verdict: "fail" }), /exige notes/);
    const rec = await recordQa(dir, "clips/c1.mp4", { verdict: "fail", notes: "jaqueta mudou de cor", problemFrames: [2, 0, 2] });
    assert.deepEqual(rec.record.problemFrames, [0, 2]);
    assert.deepEqual(rec.record.colorFlaggedFrames, [0, 1, 2]);
    assert.equal(rec.metaUpdated, true);
    const meta = JSON.parse(await readFile(path.join(dir, "clips", "c1.meta.json"), "utf8"));
    assert.equal(meta.qa.verdict, "fail");
    assert.equal(meta.qa.file, "../qa/c1.qa.json");
    await recordQa(dir, "clips/c1.mp4", { verdict: "pass" });
    assert.equal(JSON.parse(await readFile(path.join(dir, "qa", "c1.qa.json"), "utf8")).records.length, 2);
    await assert.rejects(prepareQa(dir, "clips/c1.mp4", { entities: ["nope"] }), /não existe/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
