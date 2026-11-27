import { test } from "node:test";
import assert from "node:assert/strict";
import { Cast, Entity } from "./schemas.js";
import { buildPrompt, keyframeMoment } from "./prompts.js";
import { planBeats } from "./planner.js";

const ent = (o: Partial<Entity> & Pick<Entity, "id" | "type">) => Entity.parse({ name: o.id, createdAt: "x", ...o });
const cast = Cast.parse({ updatedAt: "x", entities: [
  ent({ id: "ana", name: "Ana", type: "character", description: "woman, 30, short red hair\nfreckles", notes: { wardrobe: "green coat" } }),
  ent({ id: "leo", name: "Leo", type: "character", description: "boy, 8, curly hair" }),
  ent({ id: "cafe", name: "Café Azul", type: "location", description: "small cafe with blue tiles" }),
  ent({ id: "xicara", name: "Xícara", type: "prop", description: "white ceramic cup" }),
  ent({ id: "noir", name: "Noir", type: "style", description: "film noir, hard side light", notes: { styleRules: "35mm grain." } }),
] });
const beat = { cast: [{ entityId: "ana", role: "lead" }, { entityId: "leo", role: "" }], location: "cafe", props: ["xicara"], camera: "slow dolly-in, medium shot", action: "Ana hands the cup to Leo", setting: "" };

test("prompt: uma linha, todas as entidades, ação, câmera, continuidade, no text", () => {
  const { prompt, warnings } = buildPrompt(beat, cast, "clip");
  assert.ok(!/[\r\n]/.test(prompt));
  for (const s of ["short red hair freckles", "green coat", "curly hair", "blue tiles", "white ceramic cup", "film noir", "35mm grain", "Action: Ana hands the cup to Leo.", "Camera: slow dolly-in, medium shot.", "final frame", "no text, no subtitles, no watermark"])
    assert.ok(prompt.includes(s), s);
  assert.deepEqual(warnings, []);
});

test("keyframes: início/fim; avisos para descrição vazia e id inválido", () => {
  assert.match(buildPrompt(beat, cast, "keyframe-start").prompt, /START of this action/);
  assert.match(buildPrompt(beat, cast, "keyframe-end").prompt, /END of this action/);
  const bad = Cast.parse({ updatedAt: "x", entities: [ent({ id: "ana", type: "character" })] });
  const w = buildPrompt({ ...beat, location: "nada", cast: [{ entityId: "ana", role: "" }], props: [] }, bad, "clip").warnings;
  assert.ok(w.some((x) => /sem descrição/.test(x)) && w.some((x) => /não existe/.test(x)));
});

test("keyframeMoment: K(i) início do beat i; último K = fim do último beat", () => {
  const { beats } = planBeats([{ action: "a" }, { action: "b" }], 10, null);
  assert.equal(keyframeMoment(beats, "K01")?.kind, "keyframe-start");
  assert.equal(keyframeMoment(beats, "K01")?.beat.index, 1);
  assert.deepEqual([keyframeMoment(beats, "K02")?.kind, keyframeMoment(beats, "K02")?.beat.index], ["keyframe-end", 1]);
  assert.equal(keyframeMoment(beats, "K09"), null);
});

test("planBeats valida ids contra o cast", () => {
  assert.equal(planBeats([{ action: "a", cast: [{ entityId: "ana" }], location: "cafe" }], 10, cast).problems.length, 0);
  assert.equal(planBeats([{ action: "a", cast: [{ entityId: "xx" }] }], 10, cast).problems.length, 1);
  assert.equal(planBeats([{ action: "a", props: ["ana"] }], 10, cast).problems.length, 1); // tipo errado
  assert.equal(planBeats([{ action: "a", cast: [{ entityId: "ana" }] }], 10, null).problems.length, 1);
});
