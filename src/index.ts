#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import path from "node:path";
import { EntityType, Keyframe, ModelId, Story, VideoAspect, VideoMode, VideoResolution, VideoSettings } from "./schemas.js";
import { readCast, readSettings, readStory, resolveProjectDir, slugify, writeSettings, writeStory } from "./state.js";
import { addEntity, createProject, listEntities, listProjects, reviewPhotos, setAnchor, updateEntity } from "./cast.js";
import { maxReferences, selectReferences } from "./references.js";
import { buildPrompt, keyframeMoment } from "./prompts.js";
import { kid, planBeats, planDurations } from "./planner.js";
import { validateSettings } from "./models.js";
import { estimateStory, loadPricing, pricingWarning } from "./pricing.js";
import { checkClipBudget, resolveClipSpec } from "./videoplan.js";
import { crossfadeConcat, extractFrame, probeImageSize } from "./ffmpeg.js";
import { FlowDriverBackend, type FlowJob } from "./backend.js";
import { applyJobResult } from "./storysync.js";
import { anchorsDir, finishAnchorJob, listRequests, loadDims, planAnchors, rejectAnchor, splitPlan } from "./anchors.js";
import { prepareQa, QaVerdict, recordQa } from "./qa.js";
import { checkFrameIdentity, checkFrameReview, prepareFrameReview, recordFrameReview } from "./review.js";
import { beatCharacters, formatLint, lintBeatIdentity, lintForCast, loadLintTerms } from "./lint.js";
import { isCdpUp, CDP_PORT } from "./driver/chrome.js";
import { DEFAULT_MAX_CREDITS } from "./driver/credits.js";
import { NO_TEXT_CLAUSE } from "./driver/selectors.js";


import { IDENTITY_TERMS, OFFSCREEN_TERMS } from "./lint.js";
const IDENTITY_PATTERNS = new Set([...IDENTITY_TERMS, ...OFFSCREEN_TERMS].map((t) => t.pattern));

const server = new McpServer({ name: "flow-consistency", version: "0.1.0" });
const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });
const json = (o: unknown) => text(JSON.stringify(o, null, 2));

// ---------------------------------------------------------------- projetos e entidades (cast.json)
const safe = async (fn: () => Promise<unknown>) => {
  try { return json(await fn()); } catch (e: any) { return text(e.message, true); }
};
const projectArg = z.string().describe("Slug do projeto (projects/<slug>) ou caminho da pasta");
const photoArg = z.object({
  path: z.string().describe("Caminho da foto (será copiada para projects/<slug>/assets/<id>/)"),
  angle: z.string().optional().describe("frente | 3/4 | perfil | costas | corpo inteiro | expressão ..."),
  label: z.string().optional(),
});
const notesArg = z.object({ voice: z.string().optional(), wardrobe: z.string().optional(), styleRules: z.string().optional(), anatomy: z.string().optional().describe("Anatomia obrigatória (ex.: bípede, duas pernas, mãos): vai no início e no fim de todo prompt e vira regra de QA/revisão"), other: z.string().optional(), sourceGaps: z.array(z.string()).optional() });

server.tool("project_create",
  "Cria projects/<slug>/ com cast.json vazio e pasta assets/. Idempotente.",
  { slug: z.string().describe("Slug ou título do projeto") },
  async ({ slug }) => safe(() => createProject(slug)));

server.tool("project_list", "Lista os projetos em projects/ (entidades e se há story.json).", {},
  async () => safe(() => listProjects()));

server.tool("entity_add",
  "Adiciona uma entidade ao cast: character | location | prop | style. Fotos são copiadas para assets/<id>/. A descrição canônica (texto repetido em todo prompt) vem do Claude após olhar as fotos.",
  {
    projectDir: projectArg, type: EntityType, name: z.string(), id: z.string().optional().describe("Slug (padrão: derivado do nome)"),
    description: z.string().optional(), photos: z.array(photoArg).default([]), notes: notesArg.optional(),
  },
  async (a) => safe(async () => {
    const e = await addEntity(resolveProjectDir(a.projectDir), { type: a.type, name: a.name, id: a.id, description: a.description, photos: a.photos, notes: a.notes });
    return { entidade: e, pendente: [!e.description && "descrição canônica", !e.assets.length && "fotos", "âncoras aprovadas (entity_anchor_set)"].filter(Boolean) };
  }));

server.tool("entity_list", "Lista entidades do cast (filtro opcional por tipo), com status de âncoras.",
  { projectDir: projectArg, type: EntityType.optional() },
  async (a) => safe(async () => (await listEntities(resolveProjectDir(a.projectDir), a.type)).map((e) => ({
    id: e.id, nome: e.name, tipo: e.type, descricao: e.description, fotos: e.assets.length,
    ancoras: e.anchors.map((x) => `${x.id}:${x.status}`), notas: e.notes,
  }))));

server.tool("entity_update",
  "Atualiza nome, descrição canônica, notas (voz, figurino, regras de estilo) e fotos (addPhotos / removePhotos) de uma entidade.",
  {
    projectDir: projectArg, id: z.string(), name: z.string().optional(), description: z.string().optional(),
    notes: notesArg.optional(), addPhotos: z.array(photoArg).optional(), removePhotos: z.array(z.string()).optional(),
  },
  async (a) => safe(() => updateEntity(resolveProjectDir(a.projectDir), a.id, a)));

server.tool("entity_photos_review",
  "Devolve caminhos e metadados (bytes, dimensões via ffprobe, ângulo) das fotos da entidade + checklist de ângulos faltando (frente, 3/4, perfil, costas, corpo inteiro, expressões). Sem visão automática: o Claude abre as imagens, valida qualidade/cobertura e grava a descrição canônica.",
  { projectDir: projectArg, id: z.string() },
  async (a) => safe(() => reviewPhotos(resolveProjectDir(a.projectDir), a.id, probeImageSize)));

server.tool("entity_anchor_set",
  "Registra uma âncora externa (copia para anchors/<id>/) ou APROVA (approved:true) / REJEITA (approved:false + rejectionNote) uma existente (anchorId sem path), após o Claude abrir a imagem e comparar com as fotos. Só âncoras aprovadas viram referência. Para rejeitar e regerar com correção use anchor_reject.",
  {
    projectDir: projectArg, id: z.string(), anchorId: z.string().optional(), path: z.string().optional(),
    kind: z.enum(["sheet", "portrait", "pose", "expression", "plate", "swatch", "other"]).optional(), angle: z.string().optional(),
    prompt: z.string().optional(), approved: z.boolean().optional().describe("true só após olhar a imagem e o usuário aprovar; false = rejeitar (exige rejectionNote)"),
    rejectionNote: z.string().optional().describe('Motivo da rejeição, ex.: "rosto mudou"'),
    approvalNote: z.string().optional().describe("Motivo da decisão (aprovação ou rejeição); gravado com a data em approvalNote. Na rejeição, padrão = rejectionNote"),
  },
  async (a) => safe(() => setAnchor(resolveProjectDir(a.projectDir), a.id, a)));

server.tool("character_init",
  "DEPRECADO: alias de entity_add (tipo character) / entity_update. Use entity_add.",
  {
    projectDir: projectArg, name: z.string(), sourcePhotos: z.array(z.string()).default([]),
    canonicalDescription: z.string().optional(), styleNotes: z.string().optional(),
    characterSheet: z.string().optional(), anchorPortraits: z.array(z.string()).optional(),
  },
  async (a) => safe(async () => {
    const dir = resolveProjectDir(a.projectDir);
    const id = slugify(a.name);
    const cast = await readCast(dir);
    const photos = a.sourcePhotos.map((p) => ({ path: p }));
    if (cast?.entities.some((e) => e.id === id)) await updateEntity(dir, id, { name: a.name, description: a.canonicalDescription, addPhotos: photos });
    else await addEntity(dir, { type: "character", name: a.name, id, description: a.canonicalDescription, photos });
    if (a.characterSheet) await setAnchor(dir, id, { kind: "sheet", path: a.characterSheet, approved: true });
    for (const p of a.anchorPortraits ?? []) await setAnchor(dir, id, { kind: "portrait", path: p, approved: true });
    if (a.styleNotes) {
      const has = (await readCast(dir))?.entities.some((e) => e.id === "estilo");
      if (has) await updateEntity(dir, "estilo", { description: a.styleNotes });
      else await addEntity(dir, { type: "style", name: "Estilo", id: "estilo", description: a.styleNotes });
    }
    return { aviso: "character_init está deprecado; use entity_add.", entidade: id };
  }));

server.tool("beat_prepare",
  "Sem gerar nada: monta o prompt (uma linha) e seleciona as referências (<= limite do Flow) de um beat, para revisão. kind: keyframe-start | keyframe-end | clip. clip com frames não anexa imagens (vêm dos keyframes); clip com ingredients=true anexa.",
  {
    projectDir: projectArg, beatIndex: z.number().int().nonnegative(),
    kind: z.enum(["keyframe-start", "keyframe-end", "clip"]).default("clip"),
    ingredients: z.boolean().default(false),
  },
  async (a) => safe(async () => {
    const dir = resolveProjectDir(a.projectDir);
    const [s, cast] = [await readStory(dir), await readCast(dir)];
    const beat = s?.beats.find((b) => b.index === a.beatIndex);
    if (!s || !beat) throw new Error(`Beat ${a.beatIndex} não encontrado.`);
    if (!cast) throw new Error("Sem cast.json.");
    const { settings } = await readSettings(dir);
    const built = buildPrompt(beat, cast, a.kind, { aspect: settings.aspect });
    const sel = selectReferences(beat, cast, { mode: a.kind === "clip" && !a.ingredients ? "keyframes" : "references" });
    return { ...built, referencias: sel.references, soTexto: sel.textOnly, politica: sel.policy, nota: sel.note, limite: maxReferences() };
  }));


// ---------------------------------------------------------------- especificação do vídeo (settings) e custo
const settingsView = (s: VideoSettings, migrated = false) => {
  const v = validateSettings(s);
  const plan = planDurations(s);
  const table = loadPricing();
  const est = estimateStory(s, table, plan.durations);
  return {
    settings: s, migradoComDefaults: migrated,
    erros: [...v.errors, ...plan.problems.filter((p) => !v.errors.some((e) => p.includes(e)))],
    avisos: [...v.warnings, ...est.warnings],
    beatsEsperados: plan.count, duracoes: plan.durations,
    estimativa: { total: est.total, porClipe: est.perClip, semPreco: est.unknownBeats, tabelaVerificadaEm: table.verifiedAt },
  };
};
const settingsArgs = {
  targetDurationSec: z.number().positive().optional(), clipDurationSec: z.number().positive().optional(),
  aspect: VideoAspect.optional(), resolution: VideoResolution.optional(), model: ModelId.optional(),
  variants: z.number().int().min(1).max(4).optional(), mode: VideoMode.optional(),
  maxCreditsPerClip: z.number().positive().nullable().optional().describe("null remove o teto"),
  maxCreditsTotal: z.number().positive().nullable().optional().describe("null remove o teto"),
};

server.tool("project_settings_get",
  "Especificação do vídeo do projeto (duração total/por clipe, aspecto 16:9|9:16, resolução, modelo, variants, modo, tetos de créditos) com validação, nº de beats esperado e estimativa. Projeto sem settings.json recebe os defaults (migração). Sem rede.",
  { projectDir: projectArg },
  async (a) => safe(async () => {
    const dir = resolveProjectDir(a.projectDir);
    const { settings, migrated } = await readSettings(dir);
    return settingsView(settings, migrated);
  }));

server.tool("project_settings_set",
  "Atualiza (parcialmente) a especificação do vídeo. Valida contra o catálogo de modelos: com ERROS nada é gravado; devolve avisos e a estimativa de créditos. A especificação é INPUT da ferramenta: defina antes de story_plan/keyframe_generate/clip_generate.",
  { projectDir: projectArg, ...settingsArgs },
  async (a) => safe(async () => {
    const dir = resolveProjectDir(a.projectDir);
    const { projectDir: _p, ...patch } = a;
    const { settings: cur } = await readSettings(dir);
    const merged: Record<string, unknown> = { ...cur };
    for (const [k, v] of Object.entries(patch)) { if (v === undefined) continue; if (v === null) delete merged[k]; else merged[k] = v; }
    const next = VideoSettings.parse(merged);
    const view = settingsView(next);
    if (view.erros.length) return { gravado: false, ...view };
    await writeSettings(dir, next);
    const story = await readStory(dir);
    if (story?.beats.length && story.beats.length !== view.beatsEsperados) view.avisos.push(`story.json já tem ${story.beats.length} beats, mas as novas settings pedem ${view.beatsEsperados}: replanejar (apague story.json) se necessário.`);
    return { gravado: true, ...view };
  }));

server.tool("cost_estimate",
  "Estimativa de créditos SEM rede (config/pricing.json, lida na UI em 2026-11-26): por clipe e total, comparada com saldo informado e maxCreditsTotal. Com story.json usa a duração real de cada beat; onlyRemaining ignora clipes já gerados. Overrides simulam outra configuração sem gravar.",
  {
    projectDir: projectArg, onlyRemaining: z.boolean().default(false), balance: z.number().optional().describe("Saldo atual (credits_check) para comparar"),
    model: ModelId.optional(), resolution: VideoResolution.optional(), variants: z.number().int().min(1).max(4).optional(),
    targetDurationSec: z.number().positive().optional(), clipDurationSec: z.number().positive().optional(),
  },
  async (a) => safe(async () => {
    const dir = resolveProjectDir(a.projectDir);
    const { settings: base } = await readSettings(dir);
    const ov = Object.fromEntries(Object.entries({ model: a.model, resolution: a.resolution, variants: a.variants, targetDurationSec: a.targetDurationSec, clipDurationSec: a.clipDurationSec }).filter(([, v]) => v !== undefined));
    const settings = VideoSettings.parse({ ...base, ...ov });
    const story = await readStory(dir);
    const simulating = a.targetDurationSec !== undefined || a.clipDurationSec !== undefined;
    const fromStory = !!story?.beats.length && !simulating;
    const durations = fromStory ? story!.beats.map((b) => b.durationSec) : planDurations(settings).durations;
    const skipBeats = a.onlyRemaining && story ? story.clips.filter((c) => c.status === "generated" || c.status === "approved").map((c) => c.beatIndex) : [];
    const est = estimateStory(settings, loadPricing(), durations, { balance: a.balance, skipBeats });
    return { ...est, validacao: validateSettings(settings), base: fromStory ? "story.json" : "settings", rede: false };
  }));

// ---------------------------------------------------------------- story_plan
server.tool(
  "story_plan",
  "Cria story.json a partir de beats fornecidos pelo Claude (valida e gera keyframes K00..KN: clipe N vai de K(N) a K(N+1)). Sem beats, só inicializa.",
  {
    projectDir: projectArg,
    title: z.string(),
    script: z.string(),
    beatSeconds: z.number().optional().describe("Duração de cada beat; omitido = a das settings (clipDurationSec)"),
    ignoreSettingsCount: z.boolean().default(false).describe("true aceita nº de beats diferente de ceil(targetDurationSec/clipDurationSec)"),
    creditBudget: z.number().optional(),
    beats: z.array(z.object({
      action: z.string().describe("UMA ação por clipe"),
      cast: z.array(z.object({ entityId: z.string(), role: z.string().optional(), angle: z.string().optional() })).optional()
        .describe("Personagens em cena (ids do cast); a ordem define a prioridade das referências"),
      location: z.string().optional().describe("id de entidade location"),
      props: z.array(z.string()).optional().describe("ids de entidades prop"),
      style: z.string().optional().describe("id de entidade style (padrão: a única do projeto)"),
      camera: z.string().optional().describe("plano/câmera; também guia o ângulo da referência"),
      setting: z.string().optional().describe("cenário em texto livre, se não houver entidade location"),
      dialogueOrNarration: z.string().optional(),
      allowOffscreen: z.boolean().optional().describe("SÓ se o USUÁRIO pediu explicitamente: personagem pode sair de quadro neste beat (registrado)"),
      silhouetteOk: z.boolean().optional().describe("SÓ se o USUÁRIO pediu explicitamente silhueta/de costas/rosto oculto para um personagem cadastrado (registrado)"),
    })).optional(),
  },
  async (a) => {
    const dir = resolveProjectDir(a.projectDir);
    const existing = await readStory(dir);
    if (existing?.beats.length) return text("story.json já existe com beats; use story_status. (Apague o arquivo para replanejar.)", true);
    // O Claude fornece 'beats'; nº e durações vêm das settings (target/clip) quando ele não define a quantidade.
    const { settings } = await readSettings(dir);
    const plan = planDurations(settings);
    const useSettings = a.beatSeconds == null;
    const inputs = a.beats ?? [];
    const mismatch = useSettings && inputs.length > 0 && inputs.length !== plan.count;
    if (mismatch && !a.ignoreSettingsCount)
      return text(`As settings pedem ${plan.count} beats (ceil(${settings.targetDurationSec}s / ${settings.clipDurationSec}s), durações ${plan.durations.join("/")}s); foram enviados ${inputs.length}. Ajuste os beats, as settings (project_settings_set) ou use ignoreSettingsCount=true.`, true);
    if (useSettings && inputs.length && plan.problems.length) return text(`Durações incompatíveis com o modelo: ${plan.problems.join("; ")}`, true);
    const { beats, problems } = planBeats(inputs, useSettings && !mismatch ? plan.durations : a.beatSeconds ?? settings.clipDurationSec, await readCast(dir));
    if (problems.length) return text(`Beats inválidos: ${problems.join("; ")}`, true);
    const kfs: Keyframe[] = beats.length
      ? Array.from({ length: beats.length + 1 }, (_, i) => ({ id: kid(i), prompt: "", references: [], approved: false }))
      : [];
    const story = Story.parse({
      title: a.title, script: a.script, beatSeconds: a.beatSeconds ?? settings.clipDurationSec, beats, keyframes: kfs,
      clips: beats.map((b) => ({ beatIndex: b.index })),
      creditBudget: a.creditBudget, updatedAt: new Date().toISOString(),
    });
    await writeStory(dir, story);
    return text(`story.json criado: ${beats.length} beats, ${kfs.length} keyframes.${beats.length ? "" : ` Settings esperam ${plan.count} beats (${plan.durations.join("/")}s).`}`);
  },
);

// ---------------------------------------------------------------- story_status
server.tool(
  "story_status",
  "Resumo do estado do projeto e próximo passo (retomada).",
  { projectDir: projectArg },
  async ({ projectDir }) => {
    const dir = resolveProjectDir(projectDir);
    const s = await readStory(dir);
    const cast = await readCast(dir);
    const semAncora = (cast?.entities ?? []).filter((e) => e.type !== "style" && !e.anchors.some((x) => x.status === "approved")).map((e) => e.id);
    if (!s) return text(cast ? `Sem story.json. Cast: ${cast.entities.length} entidades (sem âncora aprovada: ${semAncora.join(", ") || "nenhuma"}). Próximo: story_plan.` : "Sem cast.json nem story.json. Rode project_create.", true);
    const { settings } = await readSettings(dir);
    const remaining = estimateStory(settings, loadPricing(), s.beats.map((b) => b.durationSec), { skipBeats: s.clips.filter((c) => c.status === "generated" || c.status === "approved").map((c) => c.beatIndex) });
    const kfOk = s.keyframes.filter((k) => k.approved).length;
    const clipsOk = s.clips.filter((c) => c.status === "approved").length;
    let next: string;
    if (!s.beats.length) next = "Definir beats (story_plan com beats).";
    else if (kfOk < s.keyframes.length) next = `Gerar/aprovar keyframe ${s.keyframes.find((k) => !k.approved)!.id}.`;
    else {
      const c = s.clips.find((x) => x.status !== "approved");
      next = c ? `Gerar/QA clipe ${c.beatIndex} (status ${c.status}, tentativas ${c.attempts}).` : "Montar (assemble_crossfade).";
    }
    return json({
      title: s.title, beats: s.beats.length,
      keyframesAprovados: `${kfOk}/${s.keyframes.length}`, clipesAprovados: `${clipsOk}/${s.clips.length}`,
      entidadesSemAncoraAprovada: semAncora,
      creditos: { gastos: s.creditsSpent, orcamento: s.creditBudget ?? null, estimativaRestante: remaining.total, avisos: remaining.warnings },
      settings, proximoPasso: next,
    });
  },
);

// ---------------------------------------------------------------- frame_extract
server.tool(
  "frame_extract",
  "Extrai um frame de um vídeo (padrão: último frame) via ffmpeg.",
  { video: z.string(), out: z.string(), at: z.union([z.number(), z.literal("last")]).default("last") },
  async ({ video, out, at }) => {
    try { return text(await extractFrame(video, path.resolve(out), at)); }
    catch (e: any) { return text(`ffmpeg falhou: ${e.message}`, true); }
  },
);

// ---------------------------------------------------------------- assemble_crossfade
server.tool(
  "assemble_crossfade",
  "Concatena clipes com crossfade e trilha de áudio única; upscale local opcional. Para emendas menos perceptíveis use trimHead/trimTail (remove o frame duplicado Fim=Início e a desaceleração do fim do clipe), overlapFrames 8-12 e audioCrossfade ~0.4s + normalizeAudio.",
  {
    clips: z.array(z.string()).min(1), out: z.string(),
    crossfadeFrames: z.number().min(2).max(4).default(3).describe("legado; ignorado se overlapFrames"),
    overlapFrames: z.number().min(2).max(16).optional(),
    trimHead: z.number().min(0).max(12).optional().describe("frames cortados do início de cada clipe"),
    trimTail: z.number().min(0).max(12).optional().describe("frames cortados do fim de cada clipe"),
    audioCrossfade: z.number().min(0.05).max(1.5).optional().describe("segundos; padrão = overlap do vídeo"),
    normalizeAudio: z.boolean().optional().describe("iguala a loudness (ebur128) entre os clipes"),
    audioTrack: z.string().optional(),
    upscaleTo: z.string().optional().describe('ex.: "1920:1080"'),
  },
  async (a) => {
    try { return text(await crossfadeConcat({ ...a, out: path.resolve(a.out) })); }
    catch (e: any) { return text(`ffmpeg falhou: ${e.message}`, true); }
  },
);

// ---------------------------------------------------------------- backend de geração (driver próprio do Flow)
let anchorHalt: string | null = null; // preenchido quando o saldo cai numa geração de imagem
const backend = new FlowDriverBackend({
  // Atualiza story.json (caminhos, creditsSpent, status do clipe) quando o job termina, mesmo em segundo plano.
  onFinish: async (job: FlowJob) => {
    if (job.params.target?.type === "anchor") {
      // Âncora: registra como PENDENTE no cast.json; saldo caiu numa imagem => pausa a fila de âncoras.
      const { creditAlert } = await finishAnchorJob(job, probeImageSize);
      if (creditAlert) { anchorHalt = creditAlert; await backend.queueIfOpen()?.cancelQueued(creditAlert); }
      return;
    }
    const dir = job.params.projectDir;
    if (!dir) return;
    const s = await readStory(dir);
    if (s && applyJobResult(s, job)) await writeStory(dir, s);
  },
});

const jobView = (j: FlowJob) => ({
  ticket: j.id, tipo: j.kind, status: j.status, tentativas: j.attempts, erro: j.error,
  resultado: j.result, alvo: j.params.target,
});
const costArgs = {
  maxCredits: z.number().positive().optional().describe(`Guarda de créditos (padrão ${DEFAULT_MAX_CREDITS})`),
  acknowledge: z.boolean().default(false).describe("Aceita gerar sem cotação de custo visível na UI"),
};

server.tool("flow_status", "Estado do driver do Flow: Chrome dedicado, fila e últimos jobs. Não toca na página.",
  {},
  async () => json({
    chromeDedicadoPorta: CDP_PORT, chromeAtivo: await isCdpUp(),
    fila: backend.queueIfOpen()?.list().slice(-10).map(jobView) ?? "fila ainda não iniciada neste processo",
    ultimoSaldo: backend.lastCredits,
  }));

server.tool("keyframe_generate",
  "Enfileira a geração de um keyframe (imagem). Sem prompt/references, monta o prompt (todas as entidades em cena) e escolhe até 3 referências do cast (âncoras aprovadas primeiro). Devolve ticket; use flow_wait. Salva em <projeto>/keyframes/Kxx.",
  {
    projectDir: projectArg, keyframeId: z.string().describe('ex.: "K03"'),
    prompt: z.string().optional().describe("Se omitido: prompt salvo ou montado do beat"),
    references: z.array(z.string()).max(maxReferences()).optional().describe("Se omitido: seleção automática do cast"),
    aspect: z.string().optional(), ignoreLint: z.boolean().default(false).describe("Ignora o BLOQUEIO do lint de anatomia (verbos de quadrúpede em personagem bípede)"), ...costArgs,
  },
  async (a) => {
    const dir = resolveProjectDir(a.projectDir);
    const s = await readStory(dir);
    const k = s?.keyframes.find((x) => x.id === a.keyframeId);
    if (!s || !k) return text(`Keyframe ${a.keyframeId} não encontrado em story.json.`, true);
    const cast = await readCast(dir);
    const { settings } = await readSettings(dir);
    const aspect = a.aspect ?? settings.aspect; // keyframes no aspecto do VÍDEO (âncoras 3:4 ficam só como referência)
    const moment = keyframeMoment(s.beats, k.id);
    let prompt = a.prompt ?? (k.prompt || undefined);
    let warnings: string[] = [];
    if (!prompt && cast && moment) ({ prompt, warnings } = buildPrompt(moment.beat, cast, moment.kind, { aspect: aspect === "9:16" || aspect === "16:9" ? aspect : undefined }));
    if (!prompt) return text("Sem prompt para o keyframe (e sem cast/beat para montá-lo).", true);
    if (cast) {
      const lr = lintForCast(prompt, cast, undefined, await loadLintTerms(), moment?.beat ?? {});
      warnings = [...new Set([...warnings, ...formatLint(lr), ...lr.overrides.map((o) => `EXCEÇÃO REGISTRADA: ${o}`)])];
      // IDENTIDADE nunca é ignorada por ignoreLint (só por silhouetteOk/allowOffscreen explícitos no beat).
      const idIssues = lr.issues.filter((i) => i.term.startsWith("identity-") || IDENTITY_PATTERNS.has(i.term));
      if (idIssues.length) return text(`Prompt barrado pelo lint de IDENTIDADE (personagem cadastrado): ${formatLint({ issues: idIssues, blocked: true }).join("; ")}. O personagem do vídeo é exatamente o cadastrado: reescreva (rosto visível, em quadro, nome/descrição canônica). Exceção só com silhouetteOk/allowOffscreen no beat, a pedido explícito do usuário.`, true);
      if (lr.blocked && !a.ignoreLint) return text(`Prompt barrado pelo lint de anatomia (personagem bípede): ${formatLint(lr).join("; ")}. Reescreva a ação (ex.: "runs upright on two legs, arms pumping") ou ignoreLint=true.`, true);
    }
    const refs = a.references ?? (cast && moment ? selectReferences(moment.beat, cast, { mode: "references" }).references.map((r) => r.path) : k.references);
    k.prompt = prompt; k.references = refs; k.approved = false;
    await writeStory(dir, s);
    try {
      const ticket = await backend.submitImage(
        { prompt, references: refs, aspect, maxCredits: a.maxCredits, acknowledge: a.acknowledge,
          out: path.join(dir, "keyframes", k.id) },
        { projectDir: dir, target: { type: "keyframe", id: k.id } });
      return json({ ticket, prompt, aspecto: aspect, referencias: refs, avisos: warnings, revisao: "PENDENTE DE REVISÃO: o quadro gerado NÃO pode ser usado nem enviado ao Flow antes de frame_review_prepare + frame_review_record (pass).", proximo: "flow_wait com este ticket; ao terminar ele devolve revisao.sheetPath (folha de contato). Abra a folha e o quadro (Read), responda a checklist item a item e grave com frame_review_record." });
    } catch (e: any) { return text(e.message, true); }
  });

server.tool("clip_generate",
  "Enfileira um clipe de vídeo. Padrão: first/last frame = keyframes APROVADOS do beat (as entidades vêm dos keyframes; sem ingredients). Com ingredients=true ou useReferences: usa imagens de referência e ignora os keyframes (mutuamente exclusivos no Flow). Prompt omitido = montado do beat. Gasta créditos. Devolve ticket; use flow_wait.",
  {
    projectDir: projectArg, beatIndex: z.number().int().nonnegative(), prompt: z.string().optional(),
    useReferences: z.array(z.string()).max(maxReferences()).optional().describe("Ingredients explícitos; exclusivo com first/last frame"),
    ingredients: z.boolean().optional().describe("Seleciona ingredients automaticamente do cast (sem first/last frame); padrão = settings.mode"),
    aspect: VideoAspect.optional(), durationSec: z.number().optional(), resolution: VideoResolution.optional(),
    model: ModelId.optional(), variants: z.number().int().min(1).max(4).optional(),
    ignoreLint: z.boolean().default(false).describe("Ignora o BLOQUEIO do lint de anatomia"), ...costArgs,
  },
  async (a) => {
    const dir = resolveProjectDir(a.projectDir);
    const s = await readStory(dir);
    const beat = s?.beats.find((b) => b.index === a.beatIndex);
    const clip = s?.clips.find((c) => c.beatIndex === a.beatIndex);
    if (!s || !beat || !clip) return text(`Beat ${a.beatIndex} não encontrado.`, true);
    if (clip.status === "generating") return text("Clipe já em geração (evita gasto duplicado). Use flow_wait/flow_status.", true);
    const cast = await readCast(dir);
    const { settings } = await readSettings(dir);
    const wantIngredients = a.ingredients ?? settings.mode === "ingredients";
    const table = loadPricing();
    const rc = resolveClipSpec(settings, beat.durationSec, { durationSec: a.durationSec, model: a.model, resolution: a.resolution, variants: a.variants, aspect: a.aspect, mode: a.useReferences || wantIngredients ? "ingredients" : "frames", maxCredits: a.maxCredits }, table, DEFAULT_MAX_CREDITS);
    if (rc.errors.length) return text(`Configuração de vídeo inválida: ${rc.errors.join("; ")}`, true);
    const budgetErr = checkClipBudget(rc, settings, s.creditsSpent);
    if (budgetErr) return text(`${budgetErr} Ajuste maxCredits/settings (project_settings_set) ou a configuração do clipe.`, true);
    let prompt = a.prompt;
    const warnings: string[] = [...rc.warnings];
    if (rc.estimate.problem) warnings.push(rc.estimate.problem);
    const pw = pricingWarning(table);
    if (pw) warnings.push(pw);
    if (!prompt && cast) { const b = buildPrompt(beat, cast, "clip", { aspect: rc.spec.aspect }); prompt = b.prompt; warnings.push(...b.warnings); }
    if (!prompt) return text("Sem prompt (e sem cast para montá-lo).", true);
    if (cast) {
      // IDENTIDADE (antes de gastar crédito): lint do beat + do prompt final; ignoreLint NÃO vale para identidade.
      const bl = lintBeatIdentity(beat, cast);
      const lr = lintForCast(prompt, cast, undefined, await loadLintTerms(), beat);
      warnings.push(...formatLint(lr).filter((w) => !warnings.includes(w)), ...[...bl.overrides, ...lr.overrides].map((o) => `EXCEÇÃO REGISTRADA: ${o}`));
      const idIssues = [...bl.issues, ...lr.issues.filter((i) => i.term.startsWith("identity-") || IDENTITY_PATTERNS.has(i.term))];
      if (idIssues.length) return text(`Recusado ANTES de gastar crédito (identidade do personagem): ${[...new Set(formatLint({ issues: idIssues, blocked: true }))].join("; ")}. O personagem do vídeo é exatamente o cadastrado (rosto visível, em quadro, nunca silhueta/de costas/genérico). Exceção só com silhouetteOk/allowOffscreen no beat, a pedido explícito do usuário.`, true);
      if (lr.blocked && !a.ignoreLint) return text(`Prompt barrado pelo lint de anatomia (personagem bípede): ${formatLint(lr).join("; ")}. Reescreva (ex.: "runs upright on two legs like a human sprinter") ou ignoreLint=true.`, true);
    }
    const ingredients = a.useReferences ?? (wantIngredients && cast ? selectReferences(beat, cast, { mode: "references" }).references.map((r) => r.path) : undefined);
    const first = s.keyframes.find((k) => k.id === beat.firstKeyframeId);
    const last = s.keyframes.find((k) => k.id === beat.lastKeyframeId);
    const useFrames = !ingredients?.length;
    if (useFrames && !(first?.approved && last?.approved && first.imagePath && last.imagePath))
      return text(`Keyframes ${beat.firstKeyframeId}/${beat.lastKeyframeId} precisam estar aprovados e gerados antes de gastar crédito de vídeo.`, true);
    if (useFrames) {
      const bad = [];
      for (const f of [first!.imagePath!, last!.imagePath!]) { const st = await checkFrameReview(f); if (!st.ok) bad.push(`${f}: ${st.reason}`); }
      if (bad.length && process.env.FLOW_SKIP_FRAME_REVIEW !== "1") return text(`Quadros sem revisão aprovada (o driver também recusaria): ${bad.join(" | ")}. Use frame_review_prepare + frame_review_record.`, true);
    }
    // Gate de IDENTIDADE: beat com personagem exige revisão 'pass' de identidade (rosto confere com a folha) no 1º e no último quadro.
    const castChars = cast ? beatCharacters(beat, cast) : [];
    if (useFrames && castChars.length && !beat.silhouetteOk) {
      const bad = [];
      for (const f of [first!.imagePath!, last!.imagePath!]) { const st = await checkFrameIdentity(f, castChars.map((c) => c.id)); if (!st.ok) bad.push(`${f}: ${st.reason}`); }
      if (bad.length) return text(`Recusado ANTES de gastar crédito: beat com personagem (${castChars.map((c) => c.name).join(", ")}) exige revisão de IDENTIDADE 'pass' no primeiro e no último quadro (rosto visível e conferido com a folha). ${bad.join(" | ")}`, true);
    }
    if (!useFrames && castChars.length && !(ingredients?.length)) return text("Beat com personagem sem nenhuma referência de identidade (ingredients vazio).", true);
    const excecoes = [beat.silhouetteOk && "silhouetteOk", beat.allowOffscreen && "allowOffscreen"].filter(Boolean);
    if (excecoes.length) warnings.push(`EXCEÇÃO DE IDENTIDADE REGISTRADA no beat ${beat.index}: ${excecoes.join(", ")}`);
    clip.prompt = prompt; clip.status = "generating"; clip.notes = excecoes.length ? `exceção de identidade explícita: ${excecoes.join(", ")}` : clip.notes;
    clip.firstFrame = useFrames ? first!.imagePath : undefined; clip.lastFrame = useFrames ? last!.imagePath : undefined;
    await writeStory(dir, s);
    try {
      const ticket = await backend.submitVideo(
        { prompt, firstFrame: clip.firstFrame, lastFrame: clip.lastFrame, referenceImages: useFrames ? undefined : ingredients,
          aspect: rc.spec.aspect, durationSec: rc.spec.durationSec, resolution: rc.spec.resolution, noText: true,
          video: rc.spec, requireQuote: rc.spec.model.startsWith("veo"),
          maxCredits: rc.maxCredits, acknowledge: a.acknowledge,
          out: path.join(dir, "clips", `clip${String(a.beatIndex).padStart(2, "0")}`) },
        { projectDir: dir, target: { type: "clip", beatIndex: a.beatIndex } });
      return json({ ticket, prompt, modo: useFrames ? "first/last frame" : "ingredients", configuracao: rc.spec, estimativaCreditos: rc.estimate.credits, avisos: warnings, clausula: NO_TEXT_CLAUSE, proximo: "flow_wait com este ticket" });
    } catch (e: any) {
      clip.status = "pending"; await writeStory(dir, s);
      return text(e.message, true);
    }
  });

server.tool("flow_wait",
  "Espera um ticket por até ~45 s (clientes MCP morrem em ~60 s). Se não terminou, devolve status e você chama de novo; a geração continua em segundo plano.",
  { ticket: z.string(), waitSeconds: z.number().min(1).max(45).default(45) },
  async ({ ticket, waitSeconds }) => {
    const q = backend.queueIfOpen();
    if (!q) return text("Fila não iniciada neste processo (servidor reiniciou?). Veja .flow-state/jobs.json.", true);
    const j = await q.wait(ticket, waitSeconds * 1000);
    if (!j) return text(`Ticket ${ticket} desconhecido.`, true);
    const pending = j.status === "queued" || j.status === "running";
    let ancora: unknown;
    const tg = j.params.target;
    if (tg?.type === "anchor" && j.status === "done" && j.params.projectDir) {
      const a = (await readCast(j.params.projectDir))?.entities.find((x) => x.id === tg.entityId)?.anchors.find((x) => x.jobId === j.id);
      if (a) ancora = { id: a.id, status: a.status, path: a.path, dimensoes: a.width ? `${a.width}x${a.height}` : undefined, proximo: "Abra a imagem (Read), compare com as fotos e chame entity_anchor_set (approved) ou anchor_reject (nota + regerar)." };
    }
    let revisao: unknown;
    if (tg?.type === "keyframe" && j.status === "done" && j.params.projectDir && j.result?.path) {
      try {
        const r = await prepareFrameReview(j.params.projectDir, j.result.path);
        revisao = { status: r.reviewStatus.ok ? "APROVADO" : "PENDENTE DE REVISÃO (não usar nem enviar ao Flow antes de aprovar)", sheetPath: r.sheetPath, sha256: r.sha256, itensChecklist: r.checklist.length, proximo: "Abra a folha (Read), responda a checklist (frame_review_prepare devolve os itens) e grave com frame_review_record." };
      } catch (e: any) { revisao = { status: "PENDENTE DE REVISÃO", erro: e.message }; }
    }
    let revisaoIdentidade: unknown;
    if (tg?.type === "clip" && j.status === "done" && j.params.projectDir && j.result?.path) {
      try {
        const pd = j.params.projectDir;
        const [st, ct] = [await readStory(pd), await readCast(pd)];
        const bt = st?.beats.find((b) => b.index === tg.beatIndex);
        const chars = bt && ct ? beatCharacters(bt, ct) : [];
        if (chars.length) {
          const q = await prepareQa(pd, j.result.path, { entities: chars.map((c) => c.id), frames: 5 });
          revisaoIdentidade = { status: "PENDENTE: o beat NÃO está ok até a revisão de identidade 'pass'", sheetPath: q.sheetPath, frames: q.frames.map((f) => `${f.index}@${f.timeSec === "last" ? "fim" : `${f.timeSec}s`}`), layout: q.layout, itensChecklist: q.checklist.length, proximo: "Abra a folha (Read): linha 1 = folha de referência, linha 2 = frames início/meio/fim. Grave com qa_identity_record (clip, verdict, identityOk=true e characterInFrame=true só se o rosto confere e o personagem ficou em quadro em TODOS os frames). Personagem sumiu ou rosto divergiu => verdict=fail (beat vira qa_failed)." };
        }
      } catch (e: any) { revisaoIdentidade = { status: "PENDENTE: rode qa_identity manualmente", erro: e.message }; }
    }
    return json({ ...jobView(j), ancora, revisao, revisaoIdentidade, alertaCreditos: anchorHalt ?? undefined, terminou: !pending, aviso: j.status === "timeout" || j.status === "interrupted" ? "Pode ter sido cobrado; confira o Flow e credits_check antes de repetir." : undefined });
  });

// ---------------------------------------------------------------- âncoras (Nano Banana, imagem)
const anchorOpts = {
  kinds: z.array(z.string()).min(1).describe("Pedidos do catálogo (anchor_plan sem kinds lista). Ex.: character: three-quarter, full-body-front, walking, expression-smile, turnaround-sheet; location: wide-plate, detail-plate"),
  instruction: z.string().optional().describe("Instrução extra anexada ao prompt (obrigatória em no-accessory-variant: o que remover)"),
  userRequestedVariants: z.boolean().default(false).describe("true só se o USUÁRIO pediu variantes (ex.: no-accessory-variant)"),
  aspect: z.string().optional().describe("Sobrescreve a proporção do catálogo (UNVERIFIED no Flow)"),
};

server.tool("anchor_plan",
  "DRY-RUN (não gera, não abre o Flow): para uma entidade, mostra cada pedido de âncora com o prompt final, até 3 referências escolhidas (ângulo mais próximo primeiro; âncora aprovada de alta resolução > fotos) e avisos quando o pedido contradiz as notas da entidade. Sem kinds: lista o catálogo.",
  { projectDir: projectArg, entity: z.string(), kinds: anchorOpts.kinds.optional(), instruction: anchorOpts.instruction, userRequestedVariants: anchorOpts.userRequestedVariants, aspect: anchorOpts.aspect, correction: z.string().optional() },
  async (a) => safe(async () => {
    const dir = resolveProjectDir(a.projectDir);
    const cast = await readCast(dir);
    const e = cast?.entities.find((x) => x.id === a.entity);
    if (!cast || !e) throw new Error(`Entidade "${a.entity}" não existe.`);
    if (!a.kinds) return { catalogo: listRequests(e.type) };
    return planAnchors(cast, a.entity, a.kinds, { ...a, dims: await loadDims(e, probeImageSize) });
  }));

async function enqueueAnchors(a: {
  projectDir: string; entity: string; kinds: string[]; variants: number; instruction?: string; correction?: string; regenOf?: string;
  userRequestedVariants?: boolean; overrideWarnings?: boolean; aspect?: string; resumeAfterCharge?: boolean;
}) {
  if (anchorHalt && !a.resumeAfterCharge) throw new Error(`PAUSADO: ${anchorHalt} Depois de conferir, repita com resumeAfterCharge=true.`);
  if (a.resumeAfterCharge) anchorHalt = null;
  const dir = resolveProjectDir(a.projectDir);
  const cast = await readCast(dir);
  const e = cast?.entities.find((x) => x.id === a.entity);
  if (!cast || !e) throw new Error(`Entidade "${a.entity}" não existe.`);
  const plan = planAnchors(cast, a.entity, a.kinds, { ...a, dims: await loadDims(e, probeImageSize) });
  const { runnable, held } = splitPlan(plan, a.overrideWarnings);
  let saldoAntes: number | null = null;
  if (runnable.length) saldoAntes = (await backend.credits().catch(() => ({ remaining: null }))).remaining;
  const tickets: Array<{ ticket: string; pedido: string; variante: number }> = [];
  const stamp = Date.now().toString(36);
  for (const it of runnable) for (let v = 1; v <= a.variants; v++) {
    const refs = it.references.map((r) => r.path);
    const ticket = await backend.submitImage(
      { prompt: it.prompt, references: refs, aspect: it.aspect, acknowledge: true, out: path.join(anchorsDir(dir, e.id), `${it.request}-${stamp}-v${v}`) },
      { projectDir: dir, target: { type: "anchor", entityId: e.id, request: it.request, anchorKind: it.anchorKind, angle: it.angle, prompt: it.prompt, refs, correction: a.correction, regenOf: a.regenOf } });
    tickets.push({ ticket, pedido: it.request, variante: v });
  }
  return {
    tickets, retidos: held, problemas: plan.problems, saldoAntes,
    custo: "imagens assumidas 0 créditos; o saldo é lido antes/depois de cada job e registrado na âncora. Se cair, a fila de âncoras pausa e flow_wait avisa (alertaCreditos).",
    proximo: tickets.length ? "flow_wait em cada ticket (fila sequencial com pausa entre jobs). Ao terminar, a âncora é registrada PENDENTE em assets/<id>/anchors/." : "nada enfileirado",
  };
}

server.tool("anchor_generate",
  "Enfileira a geração (imagem, 0 créditos assumidos) de âncoras de uma entidade via driver, com até 3 referências do cast. Pedidos que contradizem notas da entidade ou exigem pedido do usuário ficam retidos (use anchor_plan antes). Devolve tickets; flow_wait coleta (<=45 s). Ao terminar, baixa para projects/<slug>/assets/<id>/anchors/ e registra como PENDENTE: nunca aprova sozinha.",
  { projectDir: projectArg, entity: z.string(), ...anchorOpts, variants: z.number().int().min(1).max(4).default(1),
    correction: z.string().optional(), overrideWarnings: z.boolean().default(false).describe("true só após confirmar com o usuário os avisos de contradição com as notas"),
    resumeAfterCharge: z.boolean().default(false).describe("Retoma após pausa por queda de saldo (só depois de conferir o Flow)") },
  async (a) => safe(() => enqueueAnchors(a)));

server.tool("anchor_reject",
  "Rejeita uma âncora (pendente ou aprovada) com nota ('rosto mudou', 'óculos sumiram'...). Com regenerate=true, enfileira nova geração do mesmo pedido com a nota (e correções anteriores da cadeia) anexada ao prompt como instrução corretiva.",
  { projectDir: projectArg, entity: z.string(), anchorId: z.string(), note: z.string(), regenerate: z.boolean().default(false),
    variants: z.number().int().min(1).max(4).default(1), instruction: z.string().optional(), userRequestedVariants: z.boolean().default(false),
    overrideWarnings: z.boolean().default(false), resumeAfterCharge: z.boolean().default(false) },
  async (a) => safe(async () => {
    const r = await rejectAnchor(resolveProjectDir(a.projectDir), a.entity, a.anchorId, a.note);
    if (!a.regenerate) return { rejeitada: r.anchor.id, nota: r.anchor.rejectionNote, correcaoAcumulada: r.correction, proximo: "anchor_reject com regenerate=true, ou anchor_generate com correction" };
    if (!r.request) throw new Error(`Âncora ${a.anchorId} foi rejeitada, mas não tem pedido de origem (registrada à mão): use anchor_generate com correction.`);
    return { rejeitada: r.anchor.id, correcao: r.correction, regeracao: await enqueueAnchors({ ...a, kinds: [r.request], correction: r.correction, regenOf: a.anchorId }) };
  }));

server.tool("credits_check", "Lê o saldo de créditos na UI do Flow (se há job rodando, devolve o último saldo conhecido).", {},
  async () => { try { return json(await backend.credits()); } catch (e: any) { return text(e.message, true); } });

server.tool("qa_identity",
  "PREPARA o QA de identidade de um clipe (o servidor não tem visão): extrai N frames uniformes (primeiro e último incluídos), monta a folha de contato PNG (linha 1 = âncoras aprovadas, linha 2 = frames) em projects/<p>/qa/, devolve checklist objetiva do cast.json (styleRules = regras que NÃO podem quebrar) e uma métrica de deriva de matiz por frame (sinal AUXILIAR, não decide nada). Depois abra a folha (Read), julgue e grave com qa_identity_record. Sem créditos, sem Flow.",
  { projectDir: projectArg, clip: z.string().describe("Caminho do clipe (absoluto, relativo ao projeto ou ao cwd)"),
    entities: z.array(z.string()).optional().describe("ids das entidades (padrão: todos os characters)"),
    frames: z.number().int().min(2).max(12).default(5), driftThresholdPct: z.number().positive().max(100).optional().describe("Limiar da deriva de paleta em % (padrão 12.5)"),
    anchorIds: z.array(z.string()).optional().describe("Restringe às âncoras aprovadas com esses ids"), maxAnchorsPerEntity: z.number().int().min(1).max(4).default(2) },
  async (a) => safe(() => prepareQa(resolveProjectDir(a.projectDir), a.clip, a)));

server.tool("qa_identity_record",
  "Grava o veredito do QA (pass|fail|partial + notas + índices dos frames problemáticos) em projects/<p>/qa/<clip>.qa.json (histórico; o último vale) e referencia em <clip>.meta.json se existir. Só depois de olhar a folha gerada por qa_identity. Se o clipe é de um beat do story.json: pass => clip.status=approved (beat com personagem EXIGE identityOk=true e characterInFrame=true); fail/partial => qa_failed.",
  { projectDir: projectArg, clip: z.string(), verdict: QaVerdict, notes: z.string().optional(), problemFrames: z.array(z.number().int().nonnegative()).optional(),
    entities: z.array(z.string()).optional(),
    identityOk: z.boolean().optional().describe("OBRIGATÓRIO true no pass de beat com personagem: rosto/barba/cabelo/tom/constituição conferem com a folha"),
    characterInFrame: z.boolean().optional().describe("OBRIGATÓRIO true no pass de beat com personagem: personagem em quadro em TODOS os frames") },
  async (a) => safe(() => recordQa(resolveProjectDir(a.projectDir), a.clip, a)));

server.tool("frame_review_prepare",
  "PREPARA a revisão de um quadro (keyframe início/fim, âncora, qualquer imagem que vá ao Flow): calcula o sha256, monta a folha de contato (âncoras aprovadas + quadro) em projects/<p>/review/<sha256>.contact.png e devolve a checklist do cast (incl. ANATOMIA bípede e styleRules como itens 'regra'). Abra a folha e o arquivo (Read), responda item a item e grave com frame_review_record. Sem créditos, sem Flow. O driver recusa subir quadros sem 'pass' para o sha256 atual.",
  { projectDir: projectArg, file: z.string().describe("Caminho da imagem do quadro"), entities: z.array(z.string()).optional().describe("ids das entidades da checklist (padrão: todos os characters)") },
  async (a) => safe(() => prepareFrameReview(resolveProjectDir(a.projectDir), a.file, a.entities)));

server.tool("frame_review_record",
  "Grava a revisão de um quadro em projects/<p>/review/<sha256>.json. pass exige TODOS os itens da checklist respondidos com ok=true (todas as regras 'NÃO PODE QUEBRAR' incluídas) e notes (>=20 caracteres) descrevendo o que foi visto; fail exige motivo (itens ok=false e/ou notes) e impede o upload. Alterar a imagem invalida a aprovação (sha256).",
  { projectDir: projectArg, file: z.string(), verdict: z.enum(["pass", "fail"]), notes: z.string().describe("O que foi visto no quadro (obrigatório; no fail, o motivo)"),
    checks: z.array(z.object({ id: z.string(), ok: z.boolean(), comment: z.string().optional() })).describe("Resposta a cada item da checklist de frame_review_prepare"),
    entities: z.array(z.string()).optional() },
  async (a) => safe(() => recordFrameReview(resolveProjectDir(a.projectDir), a)));

server.tool("prompt_lint",
  "Sem rede: BLOQUEIA identidade fraca de personagem cadastrado (silhueta, from behind/de costas, no face/rosto não visível, termos genéricos 'a man/an engineer/a person' sem o nome, sair de quadro, silhueta + rosto visível; exceção só com silhouetteOk/allowOffscreen no beat) e detecta termos que induzem quadrúpede (gallop, all four limbs, snout and leading leg, 'sheep running' sem qualificador...) num prompt, para personagens bípedes do cast. Termos extras em config/prompt-lint.json. BLOQUEIO = keyframe_generate/clip_generate recusam (ignoreLint para forçar); aviso = só alerta.",
  { projectDir: projectArg, prompt: z.string(), entities: z.array(z.string()).optional(), beatIndex: z.number().int().nonnegative().optional().describe("Se informado, também aplica o lint de IDENTIDADE do beat (ação/câmera/papel/ângulo) com as flags silhouetteOk/allowOffscreen dele") },
  async (a) => safe(async () => {
    const dir = resolveProjectDir(a.projectDir);
    const cast = await readCast(dir);
    if (!cast) throw new Error("Sem cast.json.");
    const beat = a.beatIndex != null ? (await readStory(dir))?.beats.find((b) => b.index === a.beatIndex) : undefined;
    if (a.beatIndex != null && !beat) throw new Error(`Beat ${a.beatIndex} não encontrado.`);
    const r = lintForCast(a.prompt, cast, a.entities, await loadLintTerms(), beat ?? {});
    const b = beat ? lintBeatIdentity(beat, cast) : null;
    const issues = [...r.issues, ...(b?.issues ?? []).filter((i) => !r.issues.some((x) => x.match === i.match && x.term === i.term))];
    return { bipedais: r.bipedal, bloqueado: issues.some((i) => i.severity === "block"), problemas: issues, mensagens: formatLint({ issues, blocked: false }), excecoesRegistradas: [...r.overrides, ...(b?.overrides ?? [])] };
  }));

await server.connect(new StdioServerTransport());

