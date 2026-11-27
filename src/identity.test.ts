import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Cast, Entity, Story } from "./schemas.js";
import { readStory, writeCast, writeStory } from "./state.js";
import { buildPrompt } from "./prompts.js";
import { beatCharacters, lintBeatIdentity, lintForCast, lintIdentity } from "./lint.js";
import { buildFrameChecklist, checkFrameIdentity, recordFrameReview } from "./review.js";
import { recordQa } from "./qa.js";

const mk = (o: Partial<Entity> & Pick<Entity, "id" | "type">) => Entity.parse({ name: o.id, createdAt: "x", ...o });
const SILLAS = mk({ id: "sillas", name: "Sillas", type: "character", description: "Bearded man, short dark hair, medium-brown skin, navy hoodie" });
const OFFICE = mk({ id: "office", name: "Office", type: "location", description: "open-plan office with monitors" });
const cast = Cast.parse({ slug: "p", updatedAt: "x", entities: [SILLAS, OFFICE] });
const beat = (o: Record<string, unknown> = {}) => ({ cast: [{ entityId: "sillas", role: "" }], props: [], camera: "medium shot, eye level", action: "Sillas types at the keyboard and turns to the camera", setting: "", ...o }) as any;

test("lint identidade: silhueta, de costas, sem rosto, genérico, fora de quadro e contradição BLOQUEIAM", () => {
  for (const a of ["male engineer seen from behind in silhouette", "Sillas walks with his back to the camera", "Sillas, face not visible, typing", "a man types at a desk", "an engineer looks at the monitor", "Sillas leaves the frame", "Sillas in silhouette, every character's face clearly visible"]) {
    const r = lintBeatIdentity(beat({ action: a }), cast);
    assert.ok(r.blocked, a);
  }
  const contra = lintBeatIdentity(beat({ action: "male engineer seen from behind in silhouette; every character's face clearly visible" }), cast);
  assert.ok(contra.issues.some((i) => i.term === "identity-contradiction"));
});

test("lint identidade: texto com nome/rosto visível passa; termos negados passam; cast sem personagem não dispara", () => {
  assert.ok(!lintBeatIdentity(beat(), cast).blocked);
  assert.ok(!lintBeatIdentity(beat({ action: "Sillas, a man with a beard, looks into the camera" }), cast).blocked); // nome na mesma frase
  assert.ok(!lintIdentity("never a silhouette, not from behind, not a generic person", [SILLAS]).blocked);
  assert.ok(!lintIdentity("a man types", []).blocked);
  assert.ok(!lintBeatIdentity({ ...beat({ action: "the office is empty" }), cast: [{ entityId: "office", role: "" }] }, cast).blocked);
});

test("lint identidade: flags explícitas silhouetteOk/allowOffscreen liberam e ficam registradas", () => {
  const sil = lintBeatIdentity(beat({ action: "Sillas seen from behind in silhouette", silhouetteOk: true }), cast);
  assert.equal(sil.blocked, false);
  assert.match(sil.overrides.join(" "), /silhouetteOk/);
  const off = lintBeatIdentity(beat({ action: "Sillas leaves the frame", allowOffscreen: true }), cast);
  assert.equal(off.blocked, false);
  assert.match(off.overrides.join(" "), /allowOffscreen/);
  assert.ok(lintBeatIdentity(beat({ action: "Sillas leaves the frame", silhouetteOk: true }), cast).blocked); // flag errada não libera
});

test("lintForCast: identidade vale para qualquer personagem (não só bípede)", () => {
  assert.ok(lintForCast("a person walks in silhouette", cast).blocked);
  assert.ok(!lintForCast("Sillas looks into the camera, face clearly visible", cast).blocked);
});

test("buildPrompt: injeta descrição canônica + cláusula de identidade + presença, nunca silhouette; bloqueia roteiro de silhueta", () => {
  const ok = buildPrompt(beat(), cast, "keyframe-end");
  assert.equal(ok.blocked, false);
  assert.match(ok.prompt, /Bearded man, short dark hair/);
  assert.match(ok.prompt, /exact same person as the reference sheet: same face, beard, hairstyle, skin tone, build, outfit; not a generic person; no other faces or face reflections of unknown people/);
  assert.match(ok.prompt, /face clearly visible \(frontal or three-quarter view\) in the first frame and in the final frame/);
  assert.ok(!/silhouette/i.test(ok.prompt));
  assert.ok(!/\b(a man|an engineer)\b[^.]*types/i.test(ok.prompt));
  const bad = buildPrompt(beat({ action: "male engineer seen from behind in silhouette" }), cast, "clip");
  assert.equal(bad.blocked, true);
  assert.ok(bad.warnings.some((w) => /BLOQUEIO/.test(w)));
  const sil = buildPrompt(beat({ action: "Sillas seen from behind in silhouette", silhouetteOk: true }), cast, "clip");
  assert.equal(sil.blocked, false);
  assert.ok(sil.warnings.some((w) => /EXCEÇÃO REGISTRADA/.test(w)));
  assert.ok(!/face clearly visible in the final frame/.test(sil.prompt));
  assert.ok(!buildPrompt({ ...beat(), cast: [] }, cast, "clip").prompt.includes("exact same person"));
});

test("checklist de quadro: itens de IDENTIDADE obrigatórios por personagem + terceiros", () => {
  const items = buildFrameChecklist(cast);
  const ids = items.filter((i) => i.identity).map((i) => i.id);
  assert.deepEqual(ids, ["sillas-identidade-presenca", "sillas-identidade-rosto", "frame-terceiros"]);
  assert.match(items.find((i) => i.id === "sillas-identidade-rosto")!.text, /rosto\/barba\/cabelo\/tom de pele\/constituição.*folha.*lado a lado/);
});

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), "idn-"));
  const proj = path.join(root, "p");
  await mkdir(path.join(proj, "keyframes"), { recursive: true });
  await writeCast(proj, cast);
  const img = path.join(proj, "keyframes", "K00.png");
  await writeFile(img, "fake-image");
  await writeStory(proj, Story.parse({
    title: "t", script: "s", updatedAt: "x",
    beats: [{ index: 0, action: "a", cast: [{ entityId: "sillas" }], firstKeyframeId: "K00", lastKeyframeId: "K01" }],
    keyframes: [{ id: "K00", imagePath: img }, { id: "K01" }], clips: [{ beatIndex: 0, videoPath: path.join(proj, "clips", "clip00.mp4"), status: "generated" }],
  }));
  return { root, proj, img };
}
const NOTE = "Sillas de frente, barba e cabelo iguais à folha, moletom navy.";
const answer = (ok: boolean, withComment = true) => buildFrameChecklist(cast).map((i) => ({ id: i.id, ok, comment: withComment ? "barba e tom de pele iguais à folha" : undefined }));

test("review: identidade exige comentário; pass marca keyframe.approved; checkFrameIdentity exige itens de identidade ok", async () => {
  const { root, proj, img } = await setup();
  try {
    await assert.rejects(recordFrameReview(proj, { file: img, verdict: "pass", notes: NOTE, checks: answer(true, false) }), /IDENTIDADE exigem comentário/);
    assert.equal((await checkFrameIdentity(img, ["sillas"], root)).ok, false);
    const r = await recordFrameReview(proj, { file: img, verdict: "pass", notes: NOTE, checks: answer(true) });
    assert.deepEqual(r.keyframeUpdated, { id: "K00", approved: true });
    assert.equal((await readStory(proj))!.keyframes[0].approved, true);
    assert.equal((await checkFrameIdentity(img, ["sillas"], root)).ok, true);
    // reprovação desmarca o keyframe
    const bad = answer(true); bad[0].ok = false;
    await recordFrameReview(proj, { file: img, verdict: "fail", notes: "rosto genérico", checks: bad });
    assert.equal((await readStory(proj))!.keyframes[0].approved, false);
    assert.equal((await checkFrameIdentity(img, ["sillas"], root)).ok, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("review: registro 'pass' antigo (sem itens de identidade) não libera o gate de identidade", async () => {
  const { root, proj, img } = await setup();
  try {
    const { sha256File } = await import("./review.js");
    const sha = await sha256File(img);
    await mkdir(path.join(proj, "review"), { recursive: true });
    await writeFile(path.join(proj, "review", `${sha}.json`), JSON.stringify({ sha256: sha, file: img, verdict: "pass", checks: [{ id: "frame-1", kind: "regra", text: "x", ok: true }], notes: NOTE, failReasons: [], entities: ["sillas"], reviewedAt: "x" }));
    const st = await checkFrameIdentity(img, ["sillas"], root);
    assert.equal(st.ok, false);
    assert.match(st.reason!, /SEM REVISÃO DE IDENTIDADE/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("qa: pass de beat com personagem exige identityOk+characterInFrame; pass => approved; fail => qa_failed", async () => {
  const { root, proj } = await setup();
  const clip = path.join(proj, "clips", "clip00.mp4");
  try {
    await assert.rejects(recordQa(proj, clip, { verdict: "pass" }), /revisão de identidade/);
    await assert.rejects(recordQa(proj, clip, { verdict: "pass", identityOk: true }), /characterInFrame/);
    assert.equal((await readStory(proj))!.clips[0].status, "generated");
    await recordQa(proj, clip, { verdict: "fail", notes: "personagem sumiu aos 8s" });
    assert.equal((await readStory(proj))!.clips[0].status, "qa_failed");
    await recordQa(proj, clip, { verdict: "pass", identityOk: true, characterInFrame: true });
    assert.equal((await readStory(proj))!.clips[0].status, "approved");
    assert.ok(beatCharacters((await readStory(proj))!.beats[0], cast).length === 1);
    assert.match(await readFile(path.join(proj, "qa", "clip00.qa.json"), "utf8"), /identityOk/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
