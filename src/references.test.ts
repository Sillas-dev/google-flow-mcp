import { test } from "node:test";
import assert from "node:assert/strict";
import { Cast, Entity } from "./schemas.js";
import { selectReferences, resolveScene } from "./references.js";
import { angleFromCamera, normalizeAngle } from "./angles.js";

const ent = (o: Partial<Entity> & Pick<Entity, "id" | "type">): Entity =>
  Entity.parse({ name: o.id, createdAt: "x", description: `desc ${o.id}`, ...o });
const approved = (id: string, p: string, angle?: string, kind: "sheet" | "portrait" | "plate" = "portrait") =>
  ({ id, kind, path: p, angle, status: "approved" as const });

const cast = Cast.parse({ updatedAt: "x", entities: [
  ent({ id: "ana", type: "character",
    assets: [{ path: "ana-front.jpg", angle: "front" }, { path: "ana-profile.jpg", angle: "profile" }],
    anchors: [approved("sheet-1", "ana-sheet.png", "sheet", "sheet"), { id: "p2", kind: "portrait", path: "ana-pending.png", status: "pending" }] }),
  ent({ id: "bia", type: "character", assets: [{ path: "bia-front.jpg", angle: "front" }] }),
  ent({ id: "cafe", type: "location", anchors: [approved("plate-1", "cafe.png", undefined, "plate")] }),
  ent({ id: "xicara", type: "prop", assets: [{ path: "xicara.jpg" }] }),
  ent({ id: "noir", type: "style", description: "film noir" }),
  ent({ id: "semimg", type: "prop" }),
] });

test("normalizeAngle / angleFromCamera", () => {
  assert.equal(normalizeAngle("3/4"), "three_quarter");
  assert.equal(normalizeAngle("Perfil esquerdo"), "profile");
  assert.equal(normalizeAngle("corpo inteiro"), "full_body");
  assert.equal(normalizeAngle(""), undefined);
  assert.equal(angleFromCamera("side profile close-up"), "profile");
  assert.equal(angleFromCamera("wide full body shot"), "full_body");
});

test("prioridade: personagens, depois local, depois prop/estilo; limite 3", () => {
  const sel = selectReferences({ cast: [{ entityId: "ana", role: "" }, { entityId: "bia", role: "" }], location: "cafe", props: ["xicara"] }, cast, { max: 3 });
  assert.deepEqual(sel.references.map((r) => r.entityId), ["ana", "bia", "cafe"]);
  assert.deepEqual(sel.textOnly.map((t) => t.entityId), ["xicara", "noir"]); // estilo único entra por padrão, sem imagem
});

test("âncora aprovada > foto; pendente nunca; ângulo da câmera escolhe a imagem", () => {
  const c2 = Cast.parse({ updatedAt: "x", entities: [
    ent({ id: "ana", type: "character", assets: [{ path: "f.jpg", angle: "front" }, { path: "p.jpg", angle: "profile" }],
      anchors: [approved("pt", "ana-profile-anchor.png", "profile"), approved("sheet-1", "sheet.png", "sheet", "sheet")] }),
  ] });
  const prof = selectReferences({ cast: [{ entityId: "ana", role: "" }], props: [], camera: "profile shot" }, c2, { max: 1 });
  assert.equal(prof.references[0].path, "ana-profile-anchor.png");
  const none = selectReferences({ cast: [{ entityId: "ana", role: "" }], props: [], camera: "close-up" }, cast, { max: 1 });
  assert.equal(none.references[0].path, "ana-sheet.png"); // sheet aprovada vence foto; pendente ignorada
  const photoOnly = selectReferences({ cast: [{ entityId: "bia", role: "" }], props: [] }, cast, { max: 3 });
  assert.equal(photoOnly.references[0].source, "asset");
});

test("vagas sobrando: segunda imagem do personagem (sem repetir caminho)", () => {
  const sel = selectReferences({ cast: [{ entityId: "ana", role: "", angle: "profile" }], props: [] }, cast, { max: 3 });
  assert.ok(sel.references.length >= 2);
  assert.equal(new Set(sel.references.map((r) => r.path)).size, sel.references.length);
  assert.ok(!sel.references.some((r) => r.path === "ana-pending.png"));
});

test("excedente vai para só-texto com motivo; entidade sem imagem também", () => {
  const sel = selectReferences({ cast: [{ entityId: "ana", role: "" }, { entityId: "bia", role: "" }], location: "cafe", props: ["xicara", "semimg"], style: "noir" }, cast, { max: 2 });
  assert.equal(sel.references.length, 2);
  const left = Object.fromEntries(sel.textOnly.map((t) => [t.entityId, t.reason]));
  assert.match(left["cafe"], /limite de 2/);
  assert.match(left["semimg"], /sem imagem/);
  assert.ok("noir" in left && "xicara" in left);
});

test("política first/last frame: nenhuma imagem, tudo só-texto", () => {
  const sel = selectReferences({ cast: [{ entityId: "ana", role: "" }], location: "cafe", props: [] }, cast, { mode: "keyframes" });
  assert.equal(sel.policy, "keyframes");
  assert.deepEqual(sel.references, []);
  assert.deepEqual(sel.textOnly.map((t) => t.entityId), ["ana", "cafe", "noir"]);
});

test("resolveScene: estilo único é padrão; ids inválidos viram problemas", () => {
  const sc = resolveScene({ cast: [{ entityId: "ghost", role: "" }, { entityId: "cafe", role: "" }], props: [] }, cast);
  assert.equal(sc.style?.id, "noir");
  assert.equal(sc.problems.length, 2);
});
