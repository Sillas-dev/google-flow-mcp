import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Cast, Entity } from "./schemas.js";
import { writeCast } from "./state.js";
import { ReviewGateError } from "./driver/errors.js";
import { approvalProblems, assertFramesReviewed, buildFrameChecklist, checkFrameReview, prepareFrameReview, recordFrameReview, sha256File } from "./review.js";

const SHEEP = Entity.parse({ id: "ovelha", name: "Ovelha", type: "character", createdAt: "x", description: "Anthropomorphic sheep standing upright", notes: { anatomy: "Bipedal anthropomorphic: always upright on two legs, two arms with HANDS." } });

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), "rv-"));
  const proj = path.join(root, "p1");
  await mkdir(path.join(proj, "keyframes"), { recursive: true });
  await writeCast(proj, Cast.parse({ slug: "p1", entities: [SHEEP], updatedAt: "" }));
  const img = path.join(proj, "keyframes", "K00.png");
  await writeFile(img, "fake-image-bytes-1");
  return { root, proj, img };
}
const castOf = (...e: Entity[]) => Cast.parse({ slug: "p1", entities: e, updatedAt: "" });
const answerAll = (cast: Cast, ok = true) => buildFrameChecklist(cast).map((i) => ({ id: i.id, ok, comment: "comparado lado a lado com a folha" }));
const NOTE = "Ovelha em pe sobre duas pernas, maos visiveis, jaqueta teal.";

test("checklist de quadro: anatomia bípede entra como itens 'regra'", () => {
  const regras = buildFrameChecklist(castOf(SHEEP)).filter((i) => i.kind === "regra").map((i) => i.text).join("\n");
  assert.match(regras, /2 pernas/);
  assert.match(regras, /MÃOS/);
  assert.match(regras, /galope/);
});

test("approvalProblems: sem resposta, reprovado e nota curta", () => {
  assert.equal(approvalProblems([{ id: "a", kind: "regra", text: "", ok: null }], "x").length, 2);
  assert.deepEqual(approvalProblems([{ id: "a", kind: "regra", text: "", ok: true }], NOTE), []);
});

test("gate: sem revisão recusa; pass libera; imagem alterada invalida; fail lista o motivo", async () => {
  const { root, proj, img } = await setup();
  try {
    const gate = () => assertFramesReviewed([{ path: img, role: "first" }], { projectsRoot: root, env: {} });
    await assert.rejects(gate, ReviewGateError);
    const cast = castOf(SHEEP);
    await assert.rejects(recordFrameReview(proj, { file: img, verdict: "pass", notes: NOTE, checks: [] }), /Aprovação recusada/);
    await assert.rejects(recordFrameReview(proj, { file: img, verdict: "pass", notes: NOTE, checks: answerAll(cast, false) }), /Aprovação recusada/);
    await assert.rejects(recordFrameReview(proj, { file: img, verdict: "pass", notes: "ok", checks: answerAll(cast) }), /nota obrigatória/);
    await assert.rejects(recordFrameReview(proj, { file: img, verdict: "fail", notes: "", checks: [] }), /motivo/);
    const bad = answerAll(cast);
    bad[0].ok = false;
    await recordFrameReview(proj, { file: img, verdict: "fail", notes: "ovelha em quatro apoios", checks: bad });
    await assert.rejects(gate, /REPROVADO.*quatro apoios/);
    await recordFrameReview(proj, { file: img, verdict: "pass", notes: NOTE, checks: answerAll(cast) });
    await gate();
    assert.equal((await checkFrameReview(img, root)).ok, true);
    const rec = JSON.parse(await readFile(path.join(proj, "review", `${await sha256File(img)}.json`), "utf8"));
    assert.equal(rec.verdict, "pass");
    await writeFile(img, "fake-image-bytes-2");
    await assert.rejects(gate, /SEM REVISÃO/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("gate: foto do cast como referência é confiável; quadro nunca; override explícito grava aviso", async () => {
  const { root, proj, img } = await setup();
  const photo = path.join(proj, "foto.jpg");
  await writeFile(photo, "photo");
  await writeCast(proj, castOf(Entity.parse({ ...SHEEP, assets: [{ path: photo }] })));
  const log = path.join(root, "state", "ov.log");
  try {
    await assertFramesReviewed([{ path: photo, role: "reference" }], { projectsRoot: root, env: {} });
    await assert.rejects(assertFramesReviewed([{ path: photo, role: "last" }], { projectsRoot: root, env: {} }), ReviewGateError);
    await assert.rejects(assertFramesReviewed([{ path: img, role: "reference" }], { projectsRoot: root, env: {} }), ReviewGateError);
    await assertFramesReviewed([{ path: img, role: "first" }], { projectsRoot: root, env: { FLOW_SKIP_FRAME_REVIEW: "1" }, logFile: log });
    assert.match(await readFile(log, "utf8"), /FLOW_SKIP_FRAME_REVIEW=1/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("prepareFrameReview: sha256, folha, checklist e status pendente (ffmpeg)", async () => {
  const { root, proj } = await setup();
  const png = path.join(proj, "keyframes", "K01.png");
  await new Promise<void>((res, rej) => execFile(process.env.FFMPEG_PATH ?? "ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=teal:s=320x180", "-frames:v", "1", png], (e) => (e ? rej(e) : res())));
  try {
    const r = await prepareFrameReview(proj, png);
    assert.equal(r.sha256, await sha256File(png));
    assert.equal(r.reviewStatus.ok, false);
    assert.ok(r.sheetPath.endsWith(".contact.png"));
    assert.ok(r.checklist.some((i) => i.kind === "regra" && /2 pernas/.test(i.text)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("driver: generate (inclusive dryRun) recusa quadro sem revisão antes de tocar na UI", async () => {
  const { FlowDriver } = await import("./driver/flow.js");
  const { root, img } = await setup();
  const d = Object.create(FlowDriver.prototype) as unknown as { generate(r: any): Promise<unknown> }; // sem page: qualquer acesso à UI explodiria com outro erro
  try {
    for (const dryRun of [false, true])
      await assert.rejects(d.generate({ jobId: "j", kind: "video", prompt: "p", firstFrame: img, lastFrame: img, dryRun }), ReviewGateError);
  } finally { await rm(root, { recursive: true, force: true }); }
});
