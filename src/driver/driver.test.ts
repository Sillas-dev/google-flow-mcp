import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { detectType, finalizeDownload, waitForStableNewFile } from "./download.js";
import { guardCost, parseCredits, parseQuote, spentBetween } from "./credits.js";
import { acquireLock, isRetryable, JobQueue, randomPause } from "./queue.js";
import { CreditGuardError, FlowFailure, FlowTimeout, LockError, PolicyRefusal } from "./errors.js";
import { findTile, newTiles, oneLine, trackedName, type TileInfo } from "./flow.js";
import { buildChromeArgs } from "./chrome.js";

const tmp = () => mkdtemp(path.join(os.tmpdir(), "fd-"));
const tile = (mediaId: string | null, title: string): TileInfo => ({ mediaId, title, index: 0, text: "" });
const MP4 = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom")]);

test("detectType: magic bytes", () => {
  assert.equal(detectType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.ext, "jpg");
  assert.equal(detectType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.ext, "png");
  assert.equal(detectType(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))?.ext, "webp");
  assert.equal(detectType(MP4())?.ext, "mp4");
  assert.equal(detectType(Buffer.from("GIF89a.."))?.ext, "gif");
  assert.equal(detectType(Buffer.from([0x50, 0x4b, 0x03, 0x04]))?.ext, "zip");
  assert.equal(detectType(Buffer.from("hello world!")), null);
});

test("download: espera estabilizar, ignora .crdownload e renomeia pela extensao real", async () => {
  const dir = await tmp();
  try {
    const before = new Set(await readdir(dir));
    const p = waitForStableNewFile(dir, before, { stableMs: 250, pollMs: 50, timeoutMs: 5000 });
    await writeFile(path.join(dir, "x.crdownload"), "partial");
    await new Promise((r) => setTimeout(r, 150));
    await writeFile(path.join(dir, "video"), MP4());
    await rm(path.join(dir, "x.crdownload"));
    const f = await p;
    const dest = await finalizeDownload(f, path.join(dir, "out", "clip01"));
    assert.ok(dest.endsWith("clip01.mp4"));
    assert.ok((await readFile(dest)).length > 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("credits: parser e guarda", () => {
  assert.equal(parseCredits("1,250 credits"), 1250);
  assert.equal(parseCredits("Credits: 87"), 87);
  assert.equal(parseCredits("Generate (20 credits)"), 20);
  assert.equal(parseCredits("Generate"), null);
  assert.equal(guardCost({ quote: 20, maxCredits: 25 }), 20);
  assert.throws(() => guardCost({ quote: 30, maxCredits: 25 }), CreditGuardError);
  assert.throws(() => guardCost({ quote: null }), CreditGuardError);
  assert.equal(guardCost({ quote: null, acknowledge: true }), 0);
  assert.equal(guardCost({ quote: null, assumeFreeIfUnknown: true }), 0);
  assert.equal(spentBetween(100, 80), 20);
  assert.equal(spentBetween(null, 80), null);
});

test("queue: retry so para FlowFailure; timeout e recusa nao sao retentados", async () => {
  assert.equal(isRetryable(new FlowFailure("x")), true);
  assert.equal(isRetryable(new FlowTimeout("x")), false);
  assert.equal(isRetryable(new PolicyRefusal("x")), false);
  const dir = await tmp();
  try {
    const calls: Record<string, number> = {};
    const q = new JobQueue<{ mode: string }, string>({
      stateFile: path.join(dir, "jobs.json"),
      pauseMs: () => 0, sleep: async () => {}, maxRetries: 1,
      timeouts: { image: 100, video: 100 },
      runner: async (job, signal) => {
        calls[job.id] = (calls[job.id] ?? 0) + 1;
        const m = job.params.mode;
        if (m === "fail") throw new FlowFailure("boom");
        if (m === "flaky" && calls[job.id] === 1) throw new FlowFailure("boom1");
        if (m === "policy") throw new PolicyRefusal("no");
        if (m === "hang") await new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("abort"))));
        return "ok";
      },
    });
    for (const mode of ["flaky", "fail", "policy", "hang"]) await q.enqueue("image", { mode }, mode);
    await q.idle();
    assert.equal(q.get("flaky")!.status, "done"); assert.equal(calls.flaky, 2);
    assert.equal(q.get("fail")!.status, "failed"); assert.equal(calls.fail, 2);
    assert.equal(q.get("policy")!.status, "refused"); assert.equal(calls.policy, 1);
    assert.equal(q.get("hang")!.status, "timeout"); assert.equal(calls.hang, 1);
    // persistencia + recuperacao de job interrompido
    const raw = JSON.parse(await readFile(path.join(dir, "jobs.json"), "utf8"));
    raw[0].status = "running";
    await writeFile(path.join(dir, "jobs.json"), JSON.stringify(raw));
    const q2 = new JobQueue({ stateFile: path.join(dir, "jobs.json"), runner: async () => "x" });
    await q2.load();
    assert.equal(q2.list()[0].status, "interrupted");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("queue: jobs sao sequenciais", async () => {
  const dir = await tmp();
  try {
    let active = 0, maxActive = 0;
    const q = new JobQueue<number, number>({
      stateFile: path.join(dir, "j.json"), pauseMs: () => 0, sleep: async () => {},
      runner: async () => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 20)); active--; return 1; },
    });
    await Promise.all([1, 2, 3].map((n) => q.enqueue("image", n)));
    await q.idle();
    assert.equal(maxActive, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("queue: pausa aleatoria respeita min/max do env", () => {
  assert.equal(randomPause({ FLOW_PAUSE_MIN_S: "1", FLOW_PAUSE_MAX_S: "3" }, () => 0), 1000);
  assert.equal(randomPause({ FLOW_PAUSE_MIN_S: "1", FLOW_PAUSE_MAX_S: "3" }, () => 1), 3000);
  const d = randomPause({}, () => 0.5);
  assert.ok(d >= 25000 && d <= 70000);
});

test("lock: processo vivo e recusado; lock orfao e recuperado", async () => {
  const dir = await tmp();
  try {
    const f = path.join(dir, "q.lock");
    await writeFile(f, String(process.ppid)); // pai (vivo) detem o lock
    await assert.rejects(acquireLock(f), LockError);
    await writeFile(f, "999999999"); // orfao
    const release = await acquireLock(f);
    await release();
    assert.equal((await readdir(dir)).length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("grade: diff de snapshot e re-localizacao por ID, depois por titulo", () => {
  const before = [tile("a", "old1"), tile("b", "old2")];
  const now = [tile(null, "novo video"), tile("a", "old1"), tile("b", "old2")];
  assert.deepEqual(newTiles(before, now).map((t) => t.title), ["novo video"]);
  const done = [tile("m9", "novo video"), tile("a", "old1")];
  assert.equal(findTile(done, { mediaId: null, title: "novo video" })?.mediaId, "m9");
  assert.equal(findTile(done, { mediaId: "m9", title: "outro" })?.title, "novo video");
});

test("helpers: nome rastreavel, prompt de uma linha, args do Chrome", () => {
  assert.equal(trackedName("j1", "first", "C:/x/Foto.PNG"), "fm-j1-first.png");
  assert.equal(oneLine("a\nb  c", true), "a b c. no text, no subtitles, no watermark");
  const args = buildChromeArgs({ profile: "/p", port: 9333 });
  assert.ok(args.includes("--remote-debugging-address=127.0.0.1"));
  assert.ok(args.includes("--remote-debugging-port=9333"));
  assert.ok(!args.some((a) => /no-sandbox|disable-web-security/.test(a)));
});

// ---------------------------------------------------------------- bilíngue pt/en
import { fold, lbl, nameMatches, ROLE, FAILED_TEXT, POLICY_TEXT } from "./selectors.js";
import { isSupportedLang } from "./flow.js";

const m = (k: keyof typeof ROLE, text: string) => nameMatches(ROLE[k].name, text);

test("matchers: pt e en casam; acentos e caixa são indiferentes", () => {
  assert.equal(fold("Ações Vídeo"), "acoes video");
  assert.ok(m("generate", "Iniciar geração")); // VERIFIED pt
  assert.ok(m("generate", "INICIAR GERACAO"));
  assert.ok(m("generate", "Generate"));
  assert.ok(m("settings", "Gatilho de configurações")); // VERIFIED pt
  assert.ok(m("settings", "Gatilho de configuracoes"));
  assert.ok(m("addMedia", "Adicionar elementos à caixa de comando")); // VERIFIED pt
  assert.ok(m("addMedia", "Add media"));
  assert.ok(m("modeVideo", "Vídeo") && m("modeVideo", "video") && m("modeVideo", "Video"));
  assert.ok(m("modeFrames", "Quadros para vídeo") && m("modeFrames", "Frames to video"));
  assert.ok(m("startFrame", "Quadro inicial") && m("endFrame", "Quadro final"));
  assert.ok(m("tileDownload", "Fazer download") && m("tileDownload", "Download"));
  assert.ok(m("moreOptions", "Mais opções") && m("moreOptions", "More options"));
  assert.ok(m("trash", "Lixeira") && m("flowAgent", "Agente do Flow"));
  assert.ok(m("mediaTabs", "Todas as mídias") && m("mediaTabs", "Cenas"));
  assert.ok(lbl("Mídias").test("MIDIAS") && lbl("Mídias").test("mídias"));
});

test("matchers: não casam botões errados do composer", () => {
  const composer = ["Adicionar elementos à caixa de comando", "Gatilho de configurações", "Agente do Flow", "Iniciar geração"];
  const only = (k: keyof typeof ROLE) => composer.filter((t) => m(k, t));
  assert.deepEqual(only("generate"), ["Iniciar geração"]);
  assert.deepEqual(only("settings"), ["Gatilho de configurações"]);
  assert.deepEqual(only("addMedia"), ["Adicionar elementos à caixa de comando"]);
  assert.deepEqual(only("flowAgent"), ["Agente do Flow"]);
  assert.deepEqual(only("removeSlot"), []);
  assert.ok(!m("generate", "Agente do Flow") && !m("generate", "Gerenciar"));
  assert.ok(!m("trash", "Lixeira de mídias"));
  assert.ok(!m("modeImage", "Vídeo"));
});

test("idioma suportado: pt* e en*, outros recarregam", () => {
  for (const l of ["pt", "pt-BR", "pt-PT", "en", "en-US", "EN-gb"]) assert.ok(isSupportedLang(l), l);
  for (const l of ["es", "de-DE", "", "pte", "english"]) assert.ok(!isSupportedLang(l), l);
});

test("texto de erro/política: pt e en", () => {
  assert.ok(FAILED_TEXT.test("Algo deu errado. Tente novamente") && FAILED_TEXT.test("Something went wrong"));
  assert.ok(POLICY_TEXT.test("Isso pode violar nossa política") && POLICY_TEXT.test("Política de uso"));
  assert.ok(POLICY_TEXT.test("Blocked by policy") && !POLICY_TEXT.test("Gerando vídeo 40%"));
  assert.ok(!FAILED_TEXT.test("Gerando vídeo 40%"));
});

test("credits: rótulos pt/en e separadores pt-BR/en", () => {
  assert.equal(parseCredits("1.000 créditos"), 1000);
  assert.equal(parseCredits("1,000 credits"), 1000);
  assert.equal(parseCredits("1.250 Créditos"), 1250);
  assert.equal(parseCredits("Créditos: 87"), 87);
  assert.equal(parseCredits("Créditos 1.500"), 1500);
  assert.equal(parseCredits("Iniciar geração (20 créditos)"), 20);
  assert.equal(parseCredits("1 crédito"), 1);
  assert.equal(parseCredits("1,5 créditos"), 1.5);
  assert.equal(parseCredits("1.5 credits"), 1.5);
  assert.equal(parseCredits("12.345.678 créditos"), 12345678);
  assert.equal(parseCredits("Iniciar geração"), null);
  assert.equal(parseCredits("creditsfoo 5"), null);
});

test("créditos: textos reais do Flow em pt (conta e popover de configurações)", () => {
  assert.equal(parseCredits("movie_filter_auto\n1.050 créditos do Google Flow\nRedefinição do limite de uso: 19 de dez., 21:11"), 1050);
  assert.equal(parseQuote("Nível de raciocínio\nBaixo\nx1\nx2\nA geração vai usar 0 créditos"), 0);
  assert.equal(parseQuote("x4\nA geração vai usar 20 créditos"), 20);
  assert.equal(parseQuote("Imagem\nVídeo\n16:9"), null);
});

import { pollValue } from "./credits.js";
import { pickFreshTile } from "./flow.js";

test("leitura tardia: pollValue repete ate o saldo/cotacao carregar e desiste ao esgotar", async () => {
  const texts = ["", "Carregando...", "A geração vai usar 0 créditos"];
  let i = 0, sleeps = 0;
  const q = await pollValue(async () => texts[Math.min(i++, texts.length - 1)], parseQuote, 12, 400, async () => { sleeps++; });
  assert.equal(q, 0); // 0 é valor válido (não confundir com "não leu")
  assert.equal(sleeps, 2);
  assert.equal(await pollValue(async () => "1.050 créditos do Google Flow", parseCredits), 1050);
  let reads = 0;
  assert.equal(await pollValue(async () => { reads++; return "nada"; }, parseCredits, 3, 1, async () => {}), null);
  assert.equal(reads, 3);
});

test("parseQuote: 0 creditos exato e variantes", () => {
  assert.equal(parseQuote("Nano Banana 2.1 x1 A geração vai usar 0 créditos"), 0);
  assert.equal(parseQuote("A geração vai usar 1 crédito"), 1);
  assert.equal(parseQuote("Generation will use 20 credits"), 20);
  assert.equal(parseQuote("sem cotação aqui"), null);
});

test("guarda: requireQuote barra cotação ilegível em imagem; cotação > max barra; 0 passa", () => {
  assert.throws(() => guardCost({ quote: null, assumeFreeIfUnknown: true, requireQuote: true }), CreditGuardError);
  assert.throws(() => guardCost({ quote: null, acknowledge: true, requireQuote: true }), CreditGuardError);
  assert.equal(guardCost({ quote: null, assumeFreeIfUnknown: true }), 0);
  assert.throws(() => guardCost({ quote: 1, maxCredits: 0, requireQuote: true }), CreditGuardError);
  assert.equal(guardCost({ quote: 0, maxCredits: 0, requireQuote: true }), 0);
});

test("tile novo: ignora uploads fm-* e tiles que ja existiam", () => {
  const t = (title: string, mediaId: string | null): TileInfo => ({ title, mediaId, index: 0, text: "" });
  const before = [t("Sheep wearing denim jacket", "a"), t("fm-ovelha3q-ref1.jpg", "r1")];
  const now = [t("fm-x-ref1.jpg", "u1"), t("Sheep wearing denim jacket", "a"), t("fm-ovelha3q-ref1.jpg", "r1"), t("Sheep portrait", "n"), t("Em geração", null)];
  assert.equal(pickFreshTile(before, now)?.mediaId, "n");
  assert.equal(pickFreshTile(before, before), undefined);
  assert.equal(pickFreshTile(before, [...before, t("13% prompt", null)])?.mediaId, null); // em geração ainda sem ID
});

import { trackFresh } from "./flow.js";

test("tile em geracao: acompanha mesmo com o titulo/progresso mudando a cada poll", () => {
  const t = (title: string, mediaId: string | null): TileInfo => ({ title, mediaId, index: 0, text: title });
  const before = [t("Sheep wearing denim jacket", "a"), t("fm-ovelha3q-ref1.jpg", "r1")];
  const p13 = [t("13% Ovelha de jaqueta jeans", null), ...before];
  const p47 = [t("47% Ovelha de jaqueta jeans", null), ...before];
  assert.equal(trackFresh(before, p13)?.mediaId, null); // em geração
  assert.equal(trackFresh(before, p47)?.mediaId, null); // título mudou: ainda é o mesmo tile novo
  const done = [t("Anthropomorphic sheep wearing de…", "n"), ...before];
  assert.equal(trackFresh(before, done)?.mediaId, "n");
  assert.equal(trackFresh(before, before), undefined);
  assert.equal(trackFresh(before, [t("fm-x.jpg", "u"), ...before]), undefined); // upload não conta
});

test("parseQuote: popover real do modo Video (Omni 1.2 Flash, slider de duracao)", () => {
  const t = "videocam\nVídeo\ncrop_free\nFrames\nchrome_extension\nElementos\ncrop_16_9\n16:9\ncrop_9_16\n9:16\nOmni 1.2 Flash\narrow_drop_down\n360p\ninfo\n720p\nDuração\n3s\nx1\nx2\nx3\nx4\nA geração vai usar 9 créditos";
  assert.equal(parseQuote(t), 9);
  assert.equal(parseQuote("Veo 3.1 - Quality\narrow_drop_down\nx1\nx2\nA geração vai usar 100 créditos"), 100);
});

import { aspectFromRadios, assetOptionRegex, compareExpected, parseTrigger } from "./videoSettings.js";

test("video: aspecto vem do radio marcado no popover (o gatilho só tem o ícone)", () => {
  // nomes reais lidos de [role=radio][aria-checked=true] (VERIFIED pt 2026-11-26)
  const checked = ["videocam Vídeo", "crop_free Frames", "crop_9_16 9:16", "360p info", "x1"];
  assert.equal(aspectFromRadios(checked), "9:16");
  assert.equal(aspectFromRadios(["crop_16_9 16:9", "x1"]), "16:9");
  assert.equal(aspectFromRadios(["x1", "Frames"]), null);
  assert.equal(aspectFromRadios(["19:16"]), null); // não casa por substring de dígitos
  const spec = { model: "omni-1.2-flash", aspect: "9:16", resolution: "360p", durationSec: 3, variants: 1, mode: "frames", expectedCredits: 3 } as const;
  const trigger = parseTrigger("Vídeo · 360p · 3s crop_9_16 x1");
  assert.equal(trigger.aspect, "9:16");
  const ok = compareExpected(spec, { trigger, popoverText: "Omni 1.2 Flash 360p 3s x1 A geração vai usar 3 créditos", quote: 3 });
  assert.equal(ok.ok, true);
  const bad = compareExpected(spec, { trigger: { ...trigger, aspect: "16:9" }, popoverText: "Omni 1.2 Flash", quote: 3 });
  assert.match(bad.mismatches.join(";"), /aspecto/);
  const dear = compareExpected(spec, { trigger, popoverText: "Omni 1.2 Flash", quote: 4 });
  assert.match(dear.mismatches.join(";"), /cotação/);
});

test("picker: opção do recurso com ou sem sufixo de tipo; 'Apagar comando' limpa o composer", () => {
  const re = assetOptionRegex("Anthropomorphic sheep wearing de…");
  assert.ok(re.test("Anthropomorphic sheep wearing de…")); // picker de frame (sem sufixo)
  assert.ok(re.test("Anthropomorphic sheep wearing de… Imagem")); // picker de elementos
  assert.ok(!re.test("Sheep wearing denim jacket"));
  assert.ok(assetOptionRegex("fm-x-ref1.jpg").test("fm-x-ref1.jpg Imagem"));
  assert.ok(nameMatches(ROLE.removeSlot.name, "Apagar comando"));
  assert.ok(!nameMatches(ROLE.removeSlot.name, "Elemento de imagem"));
});

import { mediaIdSelector } from "./flow.js";

test("grade: ID de tile de vídeo vem do <video src>; seletor por ID de imagem e de vídeo", () => {
  assert.equal(mediaIdSelector("3895ca95-d328-4f53-af34-c96fdc1f34ce"), 'img[data-media-id="3895ca95-d328-4f53-af34-c96fdc1f34ce"]');
  assert.equal(mediaIdSelector("video:https://flow.google.com/asb/ANqvLOb_x-1"), 'video[src^="https://flow.google.com/asb/ANqvLOb_x-1"]');
  // vídeo pronto (mediaId "video:...") é achado pelo diff e não é confundido com upload fm-*
  const before: TileInfo[] = [{ mediaId: "a", title: "x", index: 0, text: "" }];
  const now: TileInfo[] = [{ mediaId: "video:https://flow.google.com/asb/T", title: "Sheep waving in denim jacket", index: 0, text: "play_circle 360p" }, ...before];
  assert.equal(trackFresh(before, now)?.mediaId, "video:https://flow.google.com/asb/T");
});

import { videoIdFromCandidates } from "./flow.js";

test("videoIdFromCandidates: usa o 1o http(s), tira query/hash, ignora blob:", () => {
  assert.equal(videoIdFromCandidates([null, "", "blob:https://x/1", "https://flow.google.com/asb/T?x=1#t"]), "video:https://flow.google.com/asb/T");
  assert.equal(videoIdFromCandidates([undefined, "blob:abc"]), null);
});

test("trackFresh(video): tile de video sem src ainda e acompanhado (nao descartado); imagem renomeada e descartada", () => {
  const before: TileInfo[] = [{ mediaId: "a", title: "x", index: 0, text: "" }];
  const noSrc: TileInfo = { mediaId: null, title: "Sheep lowering hand into pocket", index: 0, text: "360p", hasVideo: true };
  const renamed: TileInfo = { mediaId: "img-1", title: "Sheep standing", index: 1, text: "" };
  assert.equal(trackFresh(before, [renamed, noSrc, ...before], "video")?.title, "Sheep lowering hand into pocket");
  assert.equal(trackFresh(before, [renamed, ...before], "video"), undefined);
  const ready = { ...noSrc, mediaId: "video:https://flow.google.com/asb/T" };
  assert.equal(trackFresh(before, [renamed, noSrc, ready, ...before], "video")?.mediaId, ready.mediaId);
});
