import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allowedDurations, splitDurations, validateDuration, validateSettings } from "./models.js";
import { checkCostGuard, estimateClip, estimateStory, loadPricing, pricingWarning } from "./pricing.js";
import { planBeats, planDurations } from "./planner.js";
import { buildPrompt } from "./prompts.js";
import { Cast, Entity, VideoSettings } from "./schemas.js";
import { readSettings, settingsPath, writeSettings } from "./state.js";
import { checkClipBudget, resolveClipSpec } from "./videoplan.js";
import { compareExpected, modelMenuRegex, parseDurationLabel, parseTrigger, sliderKeyPresses, sliderIndexForSeconds, type VideoSpec } from "./driver/videoSettings.js";

const S = (o: object = {}) => VideoSettings.parse(o);
const table = loadPricing();
const clip = (model: any, resolution: string, durationSec: number, variants = 1) => estimateClip({ model, resolution, durationSec, variants }, table).credits;
const NOW = new Date("2026-11-27T00:00:00Z");

test("models: catálogo e durações", () => {
  assert.deepEqual(allowedDurations("omni-1.2-flash"), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.deepEqual(allowedDurations("omni-1.1-flash"), [4, 6, 8, 10]);
  assert.deepEqual(allowedDurations("veo-3.1-lite"), []);
  assert.equal(validateDuration("omni-1.2-flash", 2) !== null, true);
  assert.equal(validateDuration("omni-1.2-flash", 16) !== null, true);
  assert.equal(validateDuration("omni-1.2-flash", 3), null);
  assert.equal(validateDuration("omni-1.2-flash", 7.5) !== null, true);
  assert.equal(validateDuration("omni-1.1-flash", 5) !== null, true);
  assert.equal(validateDuration("omni-1.1-flash", 6), null);
  assert.equal(validateDuration("veo-3.1-fast", 99), null);
});

test("models: validateSettings (360p, duração, expiração, variants)", () => {
  assert.deepEqual(validateSettings(S({ resolution: "360p", clipDurationSec: 3, targetDurationSec: 3 }), NOW).errors, []);
  assert.ok(validateSettings(S({ model: "omni-1.1-flash", resolution: "360p", clipDurationSec: 10 }), NOW).errors.some((e) => /720p/.test(e)));
  assert.ok(validateSettings(S({ clipDurationSec: 20, targetDurationSec: 20 }), NOW).errors.length);
  assert.ok(validateSettings(S({ model: "omni-1.1-flash", resolution: "720p", clipDurationSec: 10 }), NOW).warnings.some((w) => /2026-12-05/.test(w)));
  assert.ok(validateSettings(S({ model: "veo-3.1-lite", clipDurationSec: 8, targetDurationSec: 8 }), NOW).warnings.some((w) => /fixa\/desconhecida/.test(w)));
  assert.equal(validateSettings(S({ model: "veo-3.1-lite" }), NOW).warnings.some((w) => /2026-12-05/.test(w)), false); // Lite não expira
  assert.ok(validateSettings(S({ model: "veo-3.1-quality" }), NOW).warnings.some((w) => /2026-12-05/.test(w)));
  assert.ok(validateSettings(S({ model: "veo-3.1-fast" }), new Date("2026-12-10T00:00:00Z")).errors.some((e) => /deixou de estar/.test(e)));
  assert.ok(validateSettings(S({ variants: 3 }), NOW).warnings.some((w) => /multiplicado por 3/.test(w)));
  // último beat inválido para o modelo: 25s em clipes de 10 => 10,10,5; Omni 1.1 não tem 5s
  const bad = validateSettings(S({ model: "omni-1.1-flash", resolution: "720p", targetDurationSec: 25, clipDurationSec: 10 }), NOW);
  assert.ok(bad.errors.some((e) => /Último beat \(5s/.test(e)));
  // Omni 1.2: 31s em 10 => último 1s (<3): erro
  assert.ok(validateSettings(S({ targetDurationSec: 31, clipDurationSec: 10 }), NOW).errors.some((e) => /Último beat \(1s/.test(e)));
  assert.equal(validateSettings(S({ targetDurationSec: 33, clipDurationSec: 10 }), NOW).errors.length, 0);
});

test("pricing: valores lidos na UI (x1)", () => {
  assert.equal(clip("omni-1.2-flash", "360p", 3), 3);
  assert.equal(clip("omni-1.2-flash", "360p", 10), 10);
  assert.equal(clip("omni-1.2-flash", "360p", 11), 12);
  assert.equal(clip("omni-1.2-flash", "360p", 12), 14);
  assert.equal(clip("omni-1.2-flash", "360p", 15), 20);
  assert.equal(clip("omni-1.2-flash", "720p", 3), 9);
  assert.equal(clip("omni-1.2-flash", "720p", 10), 30);
  assert.equal(clip("omni-1.2-flash", "720p", 11), 36);
  assert.equal(clip("omni-1.2-flash", "720p", 15), 60);
  assert.deepEqual([4, 6, 8, 10].map((d) => clip("omni-1.1-flash", "720p", d)), [7, 10, 12, 15]);
  assert.equal(clip("omni-1.1-flash", "720p", 5), null);
  assert.equal(clip("veo-3.1-lite", "720p", 8), 10);
  assert.equal(clip("veo-3.1-fast", "720p", 8), 20);
  assert.equal(clip("veo-3.1-quality", "720p", 8), 100);
  assert.equal(clip("omni-1.2-flash", "360p", 16), null);
  assert.equal(clip("omni-1.2-flash", "360p", 10, 3), 30); // x variants
});

test("pricing: estimateStory (total, por clipe, saldo, tetos, idade da tabela)", () => {
  const s = S({ targetDurationSec: 25, clipDurationSec: 10, resolution: "360p", maxCreditsTotal: 20, maxCreditsPerClip: 8 });
  const e = estimateStory(s, table, undefined, { balance: 20, now: NOW });
  assert.deepEqual(e.perClip.map((p) => p.credits), [10, 10, 5]);
  assert.equal(e.total, 25);
  assert.equal(e.balance?.suficiente, false);
  assert.equal(e.maxCreditsTotal?.dentro, false);
  assert.deepEqual(e.maxCreditsPerClip?.excedem, [0, 1]);
  assert.ok(e.warnings.length >= 3);
  const rest = estimateStory(s, table, undefined, { skipBeats: [0, 1], now: NOW });
  assert.equal(rest.total, 5);
  const v = estimateStory(S({ model: "veo-3.1-lite", targetDurationSec: 20, clipDurationSec: 10 }), table, undefined, { now: NOW });
  assert.equal(v.total, 20);
  const old = { ...table, verifiedAt: "2026-01-01" };
  assert.ok(pricingWarning(old, NOW)?.includes("dias"));
  assert.equal(pricingWarning(table, NOW), null);
});

test("pricing: guarda de custo (cotação x estimativa x teto)", () => {
  assert.equal(checkCostGuard({ quote: 3, estimate: 3, maxCredits: 25 }), null);
  assert.match(checkCostGuard({ quote: 20, estimate: 10, maxCredits: 25 })!, /maior que a estimativa/);
  assert.match(checkCostGuard({ quote: 30, estimate: 30, maxCredits: 25 })!, /excede o teto/);
  assert.match(checkCostGuard({ quote: null, estimate: 30, maxCredits: 25 })!, /estimativa/);
  assert.equal(checkCostGuard({ quote: null, estimate: null, maxCredits: 25 }), null);
});

test("planner: beats = ceil(target/clip), último menor, validado contra o modelo", () => {
  assert.deepEqual(splitDurations(30, 10), [10, 10, 10]);
  assert.deepEqual(splitDurations(25, 10), [10, 10, 5]);
  assert.deepEqual(splitDurations(3, 3), [3]);
  assert.deepEqual(splitDurations(0, 3), []);
  const p = planDurations(S({ targetDurationSec: 25, clipDurationSec: 10 }));
  assert.equal(p.count, 3);
  assert.deepEqual(p.problems, []);
  assert.equal(planDurations(S({ model: "omni-1.1-flash", targetDurationSec: 25, clipDurationSec: 10 })).problems.length, 1);
  const { beats } = planBeats([{ action: "a" }, { action: "b" }, { action: "c" }], p.durations, null);
  assert.deepEqual(beats.map((b) => b.durationSec), [10, 10, 5]);
  assert.deepEqual(planBeats([{ action: "a" }], 7, null).beats.map((b) => b.durationSec), [7]);
});

test("prompts: aspecto do vídeo no enquadramento", () => {
  const c = Cast.parse({ updatedAt: "x", entities: [Entity.parse({ id: "a", name: "A", type: "character", description: "d", createdAt: "x" })] });
  const b = { cast: [{ entityId: "a", role: "" }], props: [], action: "walks", setting: "" } as any;
  assert.match(buildPrompt(b, c, "keyframe-start", { aspect: "9:16" }).prompt, /vertical 9:16 portrait frame/);
  assert.match(buildPrompt(b, c, "clip", { aspect: "16:9" }).prompt, /horizontal 16:9 widescreen video/);
  assert.doesNotMatch(buildPrompt(b, c, "clip").prompt, /Framing:|Composition:/);
});

test("settings: migração (defaults, arquivo antigo parcial, persistência)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "set-"));
  try {
    const a = await readSettings(dir);
    assert.equal(a.migrated, true);
    assert.equal(a.settings.mode, "frames");
    assert.equal(a.settings.clipDurationSec, 10);
    assert.equal(a.settings.variants, 1);
    assert.equal(JSON.parse(await readFile(settingsPath(dir), "utf8")).aspect, "16:9");
    await writeFile(settingsPath(dir), JSON.stringify({ aspect: "9:16", clipDurationSec: 3 })); // arquivo parcial
    const b = await readSettings(dir);
    assert.equal(b.migrated, false);
    assert.equal(b.settings.aspect, "9:16");
    assert.equal(b.settings.model, "omni-1.2-flash");
    await writeSettings(dir, S({ aspect: "9:16", maxCreditsTotal: 50 }));
    assert.equal((await readSettings(dir)).settings.maxCreditsTotal, 50);
    assert.equal((await readSettings(path.join(dir, "nao-existe"))).migrated, true); // não cria pasta
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("teste-ovelha: settings do projeto estimam 3 créditos", async () => {
  const f = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "projects", "teste-ovelha", "settings.json");
  const s = VideoSettings.parse(JSON.parse(await readFile(f, "utf8")));
  assert.deepEqual(validateSettings(s, NOW).errors, []);
  assert.equal(estimateStory(s, table, undefined, { now: NOW }).total, 3);
  assert.equal(s.aspect, "9:16");
});

test("videoplan: override por chamada, teto por clipe e total", () => {
  const s = S({ resolution: "360p", clipDurationSec: 3, targetDurationSec: 3, maxCreditsTotal: 10 });
  const r = resolveClipSpec(s, 3, {}, table, 25, NOW);
  assert.equal(r.estimate.credits, 3);
  assert.equal(r.spec.expectedCredits, 3);
  assert.equal(r.maxCredits, 25);
  assert.equal(checkClipBudget(r, s, 0), null);
  assert.match(checkClipBudget(r, s, 8)!, /maxCreditsTotal/);
  const big = resolveClipSpec(s, 3, { durationSec: 15, resolution: "720p" }, table, 25, NOW);
  assert.equal(big.estimate.credits, 60);
  assert.match(checkClipBudget(big, s, 0)!, /teto por clipe/);
  assert.equal(resolveClipSpec(s, 3, { variants: 2 }, table, 25, NOW).estimate.credits, 6);
  assert.ok(resolveClipSpec(s, 3, { model: "omni-1.1-flash" }, table, 25, NOW).errors.length); // 3s e 360p inválidos
  assert.equal(resolveClipSpec({ ...s, maxCreditsPerClip: 5 }, 3, {}, table, 25, NOW).maxCredits, 5);
  assert.equal(resolveClipSpec(s, 3, { maxCredits: 7 }, table, 25, NOW).maxCredits, 7);
});

test("driver: parser do gatilho e slider", () => {
  assert.deepEqual(parseTrigger("Vídeo · 360p · 15s | crop | x1"), { mode: "video", resolution: "360p", durationSec: 15, qty: 1, aspect: null });
  assert.equal(parseTrigger("Video · 720p · 8s\ncrop_9_16\nx4").aspect, "9:16");
  assert.equal(parseTrigger("Vídeo · 720p · 8s | 16:9 | x2").aspect, "16:9");
  assert.equal(parseTrigger("Nano Banana 2.1 crop_16_9 x2").mode, null);
  assert.equal(parseTrigger("Imagem · Nano Banana 2.1 | x2").mode, "image");
  assert.equal(parseTrigger("Vídeo · Veo 3.1 - Lite | x1").durationSec, null);
  assert.equal(parseDurationLabel("15s"), 15);
  assert.equal(parseDurationLabel("3 s"), 3);
  assert.equal(parseDurationLabel(""), null);
  assert.equal(sliderIndexForSeconds(3), 0);
  assert.equal(sliderIndexForSeconds(15), 12);
  assert.deepEqual(sliderKeyPresses(0, 12), { key: "ArrowRight", count: 12 });
  assert.deepEqual(sliderKeyPresses(12, 0), { key: "ArrowLeft", count: 12 });
  assert.equal(sliderKeyPresses(4, 4), null);
});

test("driver: regex de modelo", () => {
  assert.ok(modelMenuRegex("omni-1.2-flash").test("Omni 1.2 Flash"));
  assert.ok(!modelMenuRegex("omni-1.2-flash").test("Omni 1.1 Flash"));
  assert.ok(modelMenuRegex("omni-1.1-flash").test("Omni 1.1 Flash Disponível até 5 de dez."));
  assert.ok(modelMenuRegex("veo-3.1-lite").test("Veo 3.1 - Lite"));
  assert.ok(modelMenuRegex("veo-3.1-quality").test("Veo 3.1 - Quality Disponível até 5 de dez."));
  assert.ok(!modelMenuRegex("veo-3.1-fast").test("Veo 3.1 - Lite"));
});

test("driver: esperado x lido (guarda)", () => {
  const spec: VideoSpec = { model: "omni-1.2-flash", aspect: "9:16", resolution: "360p", durationSec: 3, variants: 1, mode: "frames", expectedCredits: 3 };
  const ok = compareExpected(spec, { trigger: parseTrigger("Vídeo · 360p · 3s | crop | x1"), popoverText: "Omni 1.2 Flash Vídeo A geração vai usar 3 créditos", quote: 3 });
  assert.equal(ok.ok, true);
  assert.ok(ok.unverified.some((u) => /aspecto/.test(u)));
  const bad = compareExpected(spec, { trigger: parseTrigger("Vídeo · 720p · 15s | crop | x2"), popoverText: "Omni 1.1 Flash", quote: 60 });
  assert.equal(bad.ok, false);
  for (const k of [/resolução/, /duração/, /quantidade/, /modelo/, /cotação/]) assert.ok(bad.mismatches.some((m) => k.test(m)), String(k));
  assert.equal(compareExpected(spec, { trigger: parseTrigger("Vídeo · 360p · 3s | x1"), popoverText: "Omni 1.2 Flash", quote: null }).ok, true); // sem cotação: quem trata é o guarda de custo
  assert.equal(compareExpected({ ...spec, aspect: "16:9" }, { trigger: parseTrigger("Vídeo · 360p · 3s | crop_9_16 | x1"), popoverText: "Omni 1.2 Flash", quote: 3 }).ok, false);
  const veo: VideoSpec = { model: "veo-3.1-lite", aspect: "16:9", resolution: "720p", durationSec: 8, variants: 1, mode: "frames", expectedCredits: 10 };
  const v = compareExpected(veo, { trigger: parseTrigger("Vídeo · Veo 3.1 - Lite | x1"), popoverText: "Veo 3.1 - Lite", quote: 10 });
  assert.equal(v.ok, true);
  assert.ok(v.unverified.some((u) => /duração/.test(u)));
  assert.equal(compareExpected(veo, { trigger: parseTrigger("Imagem | x1"), popoverText: "Veo 3.1 Lite", quote: 10 }).ok, false);
});
