import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Cast, Entity } from "./schemas.js";
import { addEntity, createProject, listEntities, setAnchor } from "./cast.js";
import { creditDelta, finishAnchorJob, listRequests, noteContradictions, pickAnchorRefs, planAnchors, rejectAnchor, registerPendingAnchor, resolveRequest, splitPlan, withDims } from "./anchors.js";
import { rankImages } from "./references.js";
import { JobQueue } from "./driver/queue.js";
import type { FlowJob } from "./backend.js";

const ent = (o: Partial<Entity> & Pick<Entity, "id" | "type">): Entity =>
  Entity.parse({ name: o.id, createdAt: "x", description: `desc ${o.id}`, ...o });
const sheep = ent({
  id: "ovelha", type: "character", name: "Ovelha", description: "Sheep with sunglasses and denim jacket, mouth closed",
  assets: [
    { path: "frente.jpg", angle: "front" }, { path: "costas.jpg", angle: "back" },
    { path: "perfil-d.jpg", angle: "profile" }, { path: "perfil-e.jpg", angle: "profile" },
    { path: "alto.jpg", angle: "other" }, { path: "rosto.jpg", angle: "detail" },
  ],
  notes: { styleRules: "Óculos sempre ligados; olhos nunca vistos; boca sempre fechada; sem vista 3/4, sem mãos fora dos bolsos, sem poses de ação, sem expressões na sheet original." },
});
const castOf = (...e: Entity[]) => Cast.parse({ updatedAt: "x", entities: e });

test("catálogo: resolve pedidos por tipo, com argumento", () => {
  assert.equal(resolveRequest("character", "three-quarter")?.spec.request, "three-quarter");
  const ex = resolveRequest("character", "expression-big-smile");
  assert.equal(ex?.arg, "big-smile");
  assert.equal(ex?.request, "expression-big-smile");
  assert.equal(resolveRequest("character", "expression"), null);
  assert.equal(resolveRequest("location", "three-quarter"), null);
  assert.ok(resolveRequest("location", "wide-plate") && resolveRequest("style", "swatch") && resolveRequest("prop", "swatch"));
  assert.ok(listRequests("character").some((r) => r.request === "expression-<nome>"));
});

test("prompt: descrição canônica + composição + cláusula final, uma linha", () => {
  const p = planAnchors(castOf(sheep), "ovelha", ["three-quarter", "expression-smile"]);
  const [tq, ex] = p.items;
  for (const it of p.items) {
    assert.ok(!/[\r\n]/.test(it.prompt));
    assert.ok(it.prompt.includes("Sheep with sunglasses and denim jacket"));
    assert.ok(it.prompt.endsWith("plain light-gray studio background, single subject, " + (it === tq ? "full body" : "head and shoulders") + ", no text, no labels, no grid lines, high resolution."));
  }
  assert.match(tq.prompt, /Three-quarter view/);
  assert.match(ex.prompt, /"smile" facial expression/);
  const loc = planAnchors(castOf(ent({ id: "bar", type: "location", description: "dive bar" })), "bar", ["wide-plate"]).items[0];
  assert.match(loc.prompt, /dive bar/);
  assert.ok(!/studio/.test(loc.prompt) && /no text, no labels, no grid lines/.test(loc.prompt));
});

test("correção e instrução entram no prompt", () => {
  const it = planAnchors(castOf(sheep), "ovelha", ["profile"], { correction: "rosto mudou", instruction: "keep jacket open" }).items[0];
  assert.match(it.prompt, /Correction from the previous attempt \(must be fixed\): rosto mudou\./);
  assert.match(it.prompt, /Extra instruction: keep jacket open\./);
});

test("referências: até 3, ângulo mais próximo primeiro, ângulos distintos, sem pendentes/rejeitadas", () => {
  const pick = (k: string) => planAnchors(castOf(sheep), "ovelha", [k]).items[0].references.map((r) => r.path);
  assert.deepEqual(pick("three-quarter"), ["frente.jpg", "perfil-d.jpg", "rosto.jpg"]);
  assert.equal(pick("walking")[0], "perfil-d.jpg");
  assert.equal(pick("expression-smile")[0], "rosto.jpg");
  assert.equal(pick("back")[0], "costas.jpg");
  const withAnchors = ent({ ...sheep, anchors: [
    { id: "a-1", kind: "portrait", path: "pend.png", angle: "three_quarter", status: "pending" },
    { id: "a-2", kind: "portrait", path: "rej.png", angle: "three_quarter", status: "rejected" },
  ] });
  assert.ok(!pickAnchorRefs(withAnchors, resolveRequest("character", "three-quarter")!.spec).some((r) => /pend|rej/.test(r.path)));
});

test("referências: âncora aprovada 3/4 de alta resolução lidera o pedido 3/4; sheet entra antes do 3º ângulo (perfil)", () => {
  const e = ent({ ...sheep, anchors: [
    { id: "t-1", kind: "portrait", path: "tq.png", angle: "three_quarter", status: "approved", width: 1536, height: 2048 },
    { id: "s-1", kind: "sheet", path: "sheet.png", angle: "sheet", status: "approved", width: 2048, height: 1152 },
  ] });
  const refs = pickAnchorRefs(e, resolveRequest("character", "three-quarter")!.spec).map((r) => r.path);
  assert.deepEqual(refs, ["tq.png", "frente.jpg", "sheet.png"]);
});

test("referências: maior resolução desempata entre fotos do mesmo ângulo", () => {
  const e = ent({ id: "x", type: "character", assets: [{ path: "f-small.jpg", angle: "front", width: 400, height: 500 }, { path: "f-big.jpg", angle: "front", width: 2000, height: 3000 }] });
  assert.equal(pickAnchorRefs(e, resolveRequest("character", "portrait-front")!.spec, 1)[0].path, "f-big.jpg");
  const dims = new Map([["f-small.jpg", { width: 5000, height: 5000 }]]);
  const e2 = withDims(ent({ id: "x", type: "character", assets: [{ path: "f-small.jpg", angle: "front" }, { path: "f-other.jpg", angle: "front", width: 100, height: 100 }] }), dims);
  assert.equal(pickAnchorRefs(e2, resolveRequest("character", "portrait-front")!.spec, 1)[0].path, "f-small.jpg");
});

test("seletor de referências (beats): âncora aprovada de alta resolução vence foto pequena; âncora pequena perde para foto grande", () => {
  const hi = ent({ id: "a", type: "character",
    assets: [{ path: "photo.jpg", angle: "front", width: 512, height: 512 }],
    anchors: [{ id: "k", kind: "portrait", path: "anchor-3q.png", angle: "three_quarter", status: "approved", width: 1536, height: 2048 }] });
  assert.equal(rankImages(hi, "front")[0].path, "anchor-3q.png"); // mesmo com foto no ângulo exato
  const lo = ent({ id: "a", type: "character",
    assets: [{ path: "photo.jpg", angle: "front", width: 1600, height: 1200 }],
    anchors: [{ id: "k", kind: "portrait", path: "anchor-small.png", angle: "three_quarter", status: "approved", width: 300, height: 300 }] });
  assert.equal(rankImages(lo, "front")[0].path, "photo.jpg");
  const unknown = ent({ id: "a", type: "character", assets: [{ path: "p.jpg", angle: "front" }],
    anchors: [{ id: "k", kind: "portrait", path: "anchor.png", angle: "profile", status: "approved" }] });
  assert.equal(rankImages(unknown, "front")[0].path, "anchor.png"); // sem dimensão registrada = tratada como alta resolução
});

test("notas x pedido: contradições detectadas (3/4, ação, expressão/boca) e variante sem acessório", () => {
  const plan = planAnchors(castOf(sheep), "ovelha", ["three-quarter", "walking", "expression-smile", "profile", "no-accessory-variant"], { instruction: "remove the sunglasses" });
  const by = Object.fromEntries(plan.items.map((i) => [i.request, i]));
  assert.ok(by["three-quarter"].warnings.some((w) => /sem vista 3\/4/.test(w)));
  assert.ok(by["walking"].warnings.some((w) => /sem poses de ação/.test(w)));
  const w = by["expression-smile"].warnings.join("|");
  assert.match(w, /sem expressões/); assert.match(w, /boca sempre fechada/);
  assert.deepEqual(by["profile"].warnings, []);
  assert.match(by["no-accessory-variant"].blocked ?? "", /pedido explícito do usuário/);
  assert.ok(by["no-accessory-variant"].warnings.some((x) => /Óculos sempre ligados/.test(x)));
  const ok = planAnchors(castOf(sheep), "ovelha", ["no-accessory-variant"], { userRequestedVariants: true });
  assert.match(ok.items[0].blocked ?? "", /instruction/);
  assert.equal(planAnchors(castOf(sheep), "ovelha", ["nada"]).problems.length, 1);
  assert.deepEqual(noteContradictions(ent({ id: "z", type: "character", notes: { other: "Gosta de andar" } }), [{ topic: "ação", re: /andar/ }]), []); // sem negação
});

test("sourceGaps (lacunas da sheet) não gera contradição; regra dos óculos continua avisando", () => {
  const gaps = ["Sheet original sem vista 3/4", "sem poses de ação (mãos sempre nos bolsos)", "sem expressões (boca sempre fechada na sheet)", "vistas pequenas, no máximo 672 px"];
  const fixed = ent({ ...sheep, notes: { styleRules: "Óculos aviador pretos sempre ligados; olhos nunca visíveis", sourceGaps: gaps, other: "Sheet de origem é uma imagem composta; usar os recortes, nunca a sheet inteira (rótulos de texto)." } });
  const plan = planAnchors(castOf(fixed), "ovelha", ["three-quarter", "walking", "expression-smile", "no-accessory-variant"], { instruction: "remove sunglasses", userRequestedVariants: true });
  const by = Object.fromEntries(plan.items.map((i) => [i.request, i]));
  for (const k of ["three-quarter", "walking", "expression-smile"]) assert.deepEqual(by[k].warnings, [], k);
  assert.ok(by["no-accessory-variant"].warnings.some((x) => /Óculos aviador pretos sempre ligados/.test(x)));
  assert.deepEqual(noteContradictions(ent({ id: "g", type: "character", notes: { sourceGaps: gaps } }), [{ topic: "3/4", re: /3\/4/ }, { topic: "ação", re: /acao/ }]), []);
  assert.deepEqual(Entity.parse({ id: "old", name: "o", type: "character", createdAt: "x", notes: { voice: "v" } }).notes.sourceGaps, undefined); // cast.json antigo continua válido
});

test("splitPlan: contradição retida sem override; liberada com override; bloqueado nunca", () => {
  const plan = planAnchors(castOf(sheep), "ovelha", ["profile", "three-quarter", "no-accessory-variant"]);
  const a = splitPlan(plan);
  assert.deepEqual(a.runnable.map((i) => i.request), ["profile"]);
  assert.deepEqual(a.held.map((h) => h.request), ["three-quarter", "no-accessory-variant"]);
  assert.deepEqual(splitPlan(plan, true).runnable.map((i) => i.request), ["profile", "three-quarter"]);
});

test("créditos: queda de saldo = alerta; leitura ausente não alerta", () => {
  assert.deepEqual(creditDelta(100, 100), { spent: 0, alert: false });
  assert.deepEqual(creditDelta(100, 90), { spent: 10, alert: true });
  assert.deepEqual(creditDelta(null, 90), { spent: null, alert: false });
});

test("fluxo: job concluído -> PENDENTE (nunca aprova) -> rejeitada com nota -> regeração com correção -> aprovada", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "anc-")), src = await mkdtemp(path.join(os.tmpdir(), "ancsrc-"));
  try {
    const { dir } = await createProject("p", root);
    await writeFile(path.join(src, "f.jpg"), "x");
    await addEntity(dir, { type: "character", name: "Ana", description: "woman", photos: [{ path: path.join(src, "f.jpg"), angle: "front" }] });
    const img = path.join(dir, "assets", "ana", "anchors", "profile-1.png");
    await writeFile(path.join(dir, "g.png"), "img");
    const mkJob = (id: string, out: string, extra: { correction?: string; regenOf?: string } = {}, res = { creditsBefore: 50, creditsAfter: 50 }): FlowJob => ({
      id, kind: "image", status: "done", attempts: 1, createdAt: "x",
      params: { req: { kind: "image", prompt: "p" }, out, projectDir: dir,
        target: { type: "anchor", entityId: "ana", request: "profile", anchorKind: "portrait", angle: "profile", prompt: "P", refs: ["f.jpg"], ...extra } },
      result: { path: out, mediaId: "m", creditsSpent: 0, ...res },
    });
    const r1 = await finishAnchorJob(mkJob("j1", path.join(dir, "g.png")), async () => ({ width: 1024, height: 1536 }));
    assert.equal(r1.anchor?.status, "pending");
    assert.equal(r1.anchor?.id, "profile-1");
    assert.equal(r1.anchor?.width, 1024);
    assert.equal(r1.anchor?.creditsSpent, 0);
    assert.equal(r1.creditAlert, undefined);
    assert.equal((await finishAnchorJob(mkJob("j1", path.join(dir, "g.png")))).anchor?.id, "profile-1"); // idempotente por jobId
    assert.equal((await listEntities(dir))[0].anchors.length, 1);
    // pendente nunca vira referência
    assert.equal(planAnchors((await import("./state.js").then((m) => m.readCast(dir)))!, "ana", ["profile"]).items[0].references.every((r) => r.source === "asset"), true);

    await assert.rejects(rejectAnchor(dir, "ana", "profile-1", " "), /nota de rejeição/);
    await assert.rejects(setAnchor(dir, "ana", { anchorId: "profile-1", approved: false }), /rejectionNote/);
    const rej = await rejectAnchor(dir, "ana", "profile-1", "rosto mudou");
    assert.equal(rej.anchor.status, "rejected");
    assert.equal(rej.request, "profile");
    assert.equal(rej.correction, "rosto mudou");

    const r2 = await finishAnchorJob(mkJob("j2", img, { correction: rej.correction, regenOf: "profile-1" }));
    assert.equal(r2.anchor?.id, "profile-2");
    assert.equal(r2.anchor?.regenOf, "profile-1");
    const rej2 = await rejectAnchor(dir, "ana", "profile-2", "óculos sumiram");
    assert.equal(rej2.correction, "rosto mudou; óculos sumiram"); // correções acumuladas, sem duplicar

    const reg = await registerPendingAnchor(dir, "ana", { request: "profile", anchorKind: "portrait", angle: "profile", path: img, prompt: "P", refs: [], jobId: "j3", width: 2000, height: 3000 });
    assert.equal(reg.status, "pending");
    const ap = await setAnchor(dir, "ana", { anchorId: reg.id, approved: true });
    assert.equal(ap.status, "approved");
    assert.equal(ap.rejectionNote, undefined);
    // aprovada de alta resolução entra e lidera as referências de um pedido de perfil
    const plan = planAnchors((await import("./state.js").then((m) => m.readCast(dir)))!, "ana", ["profile"]);
    assert.equal(plan.items[0].references[0].path, reg.path);

    // saldo caiu: alerta, e registra o gasto na âncora
    const r4 = await finishAnchorJob(mkJob("j4", img, {}, { creditsBefore: 50, creditsAfter: 40 }));
    assert.match(r4.creditAlert ?? "", /Saldo caiu 10/);
    assert.equal(r4.anchor?.creditsSpent, 10);
    // job que falhou não registra nada, mas ainda sinaliza queda de saldo
    const failed = { ...mkJob("j5", img, {}, { creditsBefore: 40, creditsAfter: 30 }), status: "failed" as const };
    const r5 = await finishAnchorJob(failed);
    assert.equal(r5.anchor, undefined);
    assert.match(r5.creditAlert ?? "", /Saldo caiu 10/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(src, { recursive: true, force: true }); }
});

test("fila: cancelQueued cancela só o que está na fila", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "q-"));
  try {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const q = new JobQueue<{ n: number }, number>({
      stateFile: path.join(dir, "jobs.json"), pauseMs: () => 0, sleep: async () => {},
      runner: async (j) => { await gate; return j.params.n; },
    });
    const a = await q.enqueue("image", { n: 1 });
    const b = await q.enqueue("image", { n: 2 });
    await new Promise((r) => setTimeout(r, 20)); // a começa a rodar
    assert.equal(await q.cancelQueued("saldo caiu"), 1);
    release();
    await q.idle();
    assert.equal(q.get(a.id)?.status, "done");
    assert.equal(q.get(b.id)?.status, "failed");
    assert.match(q.get(b.id)?.error ?? "", /cancelado: saldo caiu/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
