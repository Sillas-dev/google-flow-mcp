import { test } from "node:test";
import assert from "node:assert/strict";
import { Cast, Entity } from "./schemas.js";
import { buildPrompt } from "./prompts.js";
import { buildChecklist } from "./qa.js";
import { isBipedal, lintForCast, lintPrompt } from "./lint.js";

const mk = (o: Partial<Entity> & Pick<Entity, "id" | "type">) => Entity.parse({ name: o.id, createdAt: "x", ...o });
const sheep = mk({ id: "ovelha", name: "Ovelha", type: "character", description: "Anthropomorphic sheep standing upright on two legs", notes: { anatomy: "Bipedal anthropomorphic: always upright on two legs, two arms with HANDS (not hooves, not forelegs); never on all fours.", styleRules: "sempre bípede; mãos, nunca cascos dianteiros; nunca quatro apoios" } });
const cat = mk({ id: "gato", name: "Gato", type: "character", description: "tabby cat" });
const cast = Cast.parse({ updatedAt: "x", entities: [sheep, cat] });

test("lint: termos de quadrúpede bloqueiam; negados e qualificados não", () => {
  assert.ok(lintPrompt("the sheep gallops across the field").blocked);
  assert.ok(lintPrompt("all four limbs off the ground").blocked);
  assert.ok(lintPrompt("snout and leading leg reach the line").blocked);
  assert.ok(lintPrompt("sheep running along the track").blocked);
  assert.ok(!lintPrompt("upright sheep running on two legs like a human").blocked);
  assert.ok(!lintPrompt("never on all fours, not a quadruped, no gallop").issues.length);
  const w = lintPrompt("she sprints to the finish");
  assert.equal(w.blocked, false);
  assert.equal(w.issues[0].severity, "warn");
  assert.ok(lintPrompt("custom bad", [{ pattern: "custom", severity: "block", why: "x" }]).blocked);
});

test("lintForCast: só dispara para personagem bípede", () => {
  assert.ok(lintForCast("the sheep gallops", cast).blocked);
  assert.ok(!lintForCast("the sheep gallops", cast, ["gato"]).blocked);
  assert.equal(isBipedal(cat), false);
  assert.equal(isBipedal(sheep), true);
});

test("buildPrompt: anatomia + regras no início e no fim, cláusula negativa e lint do beat", () => {
  const beat = { cast: [{ entityId: "ovelha", role: "" }], props: [], camera: "side tracking", action: "sheep sprints, all four limbs off the ground", setting: "track" };
  const b = buildPrompt(beat, cast, "clip");
  assert.ok(b.prompt.startsWith("MANDATORY ANATOMY AND RULES"));
  assert.match(b.prompt, /REMINDER \(anatomy and rules\)[^]*Negative constraints: Ovelha: not a quadruped, never on all fours/);
  assert.ok(b.prompt.includes("sempre bípede; mãos, nunca cascos dianteiros"));
  assert.equal(b.blocked, true);
  assert.ok(b.warnings.some((w) => /BLOQUEIO/.test(w)));
  const ok = buildPrompt({ ...beat, action: "upright sheep runs on two legs, arms pumping" }, cast, "keyframe-start");
  assert.equal(ok.blocked, false);
  assert.ok(!buildPrompt({ ...beat, cast: [{ entityId: "gato", role: "" }] }, cast, "clip").prompt.includes("Negative constraints"));
});

test("QA: personagem bípede ganha 3 regras de anatomia; não-bípede, nenhuma", () => {
  const r = buildChecklist(sheep).filter((i) => i.kind === "regra").map((i) => i.text);
  assert.ok(r.some((t) => /2 pernas.*quatro apoios/.test(t)));
  assert.ok(r.some((t) => /2 braços com MÃOS/.test(t)));
  assert.ok(r.some((t) => /galope/.test(t)));
  assert.ok(!buildChecklist(cat).some((i) => /2 pernas/.test(i.text)));
});
