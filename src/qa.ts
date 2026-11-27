import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { contactSheet, extractFrame, probeDuration, probeImageSize, rawRgb } from "./ffmpeg.js";
import type { Entity } from "./schemas.js";
import { readCast, readSettings, readStory, writeStory } from "./state.js";
import { beatCharacters, isBipedal } from "./lint.js";

/**
 * QA de identidade. O servidor MCP NÃO tem visão: a ferramenta PREPARA a verificação (frames + folha de contato com as
 * âncoras aprovadas + checklist + métrica de cor) para o modelo/usuário olhar (Read na folha) e REGISTRA o veredito.
 * A métrica de cor é só um sinal auxiliar barato: nunca aprova nem reprova sozinha.
 */

// ---------------------------------------------------------------- métrica de cor (pura)
export const HUE_BINS = 36;
/** Pixel "cromático" = saturação >= 0.25 e brilho >= 0.2 (ignora fundo cinza, lã creme, óculos pretos). */
const MIN_SAT = 0.25;
const MIN_VAL = 0.2;
/** Abaixo disso a imagem quase não tem cor: a métrica de matiz não é confiável. */
export const MIN_CHROMATIC_SHARE = 0.015;
/**
 * Limiar (% de massa cromática "movida" entre bins de matiz) a partir do qual o frame é sinalizado. Configurável por chamada.
 * Calibração (teste-ovelha): frames do clipe vs âncora aprovada = 2-11%; âncora rejeitada por jaqueta verde-oliva vs aprovada = 15%.
 */
export const DEFAULT_DRIFT_THRESHOLD_PCT = 12.5;

export interface HueProfile {
  /** Histograma normalizado (soma 1) de matiz dos pixels cromáticos; vazio (zeros) se não houver. */
  hist: number[];
  /** Fração de pixels cromáticos (0-1). */
  chromaticShare: number;
  /** Matiz dominante (graus, 0-360) = pico do histograma; null sem pixels cromáticos. */
  dominantHue: number | null;
}

/** rgb24 (3 bytes/pixel) -> perfil de matiz. */
export function hueProfile(rgb: Uint8Array): HueProfile {
  const hist = new Array<number>(HUE_BINS).fill(0);
  const total = Math.floor(rgb.length / 3);
  let chroma = 0;
  for (let i = 0; i < total; i++) {
    const r = rgb[i * 3] / 255, g = rgb[i * 3 + 1] / 255, b = rgb[i * 3 + 2] / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    if (max < MIN_VAL || max === 0 || d / max < MIN_SAT) continue;
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
    hist[Math.min(HUE_BINS - 1, Math.floor(h / (360 / HUE_BINS)))]++;
    chroma++;
  }
  if (!chroma) return { hist, chromaticShare: 0, dominantHue: null };
  for (let i = 0; i < HUE_BINS; i++) hist[i] /= chroma;
  // pico suavizado (vizinhos) para não depender de uma borda de bin
  let best = 0, bestV = -1;
  for (let i = 0; i < HUE_BINS; i++) {
    const v = hist[(i + HUE_BINS - 1) % HUE_BINS] + hist[i] * 2 + hist[(i + 1) % HUE_BINS];
    if (v > bestV) { bestV = v; best = i; }
  }
  return { hist, chromaticShare: chroma / total, dominantHue: (best + 0.5) * (360 / HUE_BINS) };
}

/** Média de perfis (histogramas ponderados pela fração cromática); ignora perfis sem cor. */
export function mergeProfiles(ps: HueProfile[]): HueProfile {
  const use = ps.filter((p) => p.dominantHue !== null);
  if (!use.length) return { hist: new Array(HUE_BINS).fill(0), chromaticShare: 0, dominantHue: null };
  const hist = new Array<number>(HUE_BINS).fill(0);
  let w = 0;
  for (const p of use) { for (let i = 0; i < HUE_BINS; i++) hist[i] += p.hist[i] * p.chromaticShare; w += p.chromaticShare; }
  for (let i = 0; i < HUE_BINS; i++) hist[i] /= w;
  const merged: HueProfile = { hist, chromaticShare: w / use.length, dominantHue: null };
  let best = 0, bestV = -1;
  for (let i = 0; i < HUE_BINS; i++) {
    const v = hist[(i + HUE_BINS - 1) % HUE_BINS] + hist[i] * 2 + hist[(i + 1) % HUE_BINS];
    if (v > bestV) { bestV = v; best = i; }
  }
  merged.dominantHue = (best + 0.5) * (360 / HUE_BINS);
  return merged;
}

/**
 * Distância entre dois histogramas de matiz = EMD circular em graus (0..180): "quantos graus, em média, a cor
 * precisou girar". Olive (~65°) -> teal (~175°) dá ~110; ruído de iluminação dá < 10. null se algum lado não tem cor.
 */
export function hueShiftDeg(a: HueProfile, b: HueProfile): number | null {
  if (a.dominantHue === null || b.dominantHue === null) return null;
  // EMD circular 1D: soma |D_i - mediana(D)|, D = diferença das CDFs.
  const cdf: number[] = [];
  let ca = 0, cb = 0;
  for (let i = 0; i < HUE_BINS; i++) { ca += a.hist[i]; cb += b.hist[i]; cdf.push(ca - cb); }
  const sorted = [...cdf].sort((x, y) => x - y);
  const med = sorted[Math.floor(HUE_BINS / 2)];
  let emd = 0;
  for (const d of cdf) emd += Math.abs(d - med);
  return emd * (360 / HUE_BINS);
}

const blur = (h: number[]) => h.map((_, i) => 0.25 * h[(i + HUE_BINS - 1) % HUE_BINS] + 0.5 * h[i] + 0.25 * h[(i + 1) % HUE_BINS]);

/**
 * Deriva de paleta (0-100) = distância de variação total entre histogramas de matiz suavizados: % da massa cromática que mudou de matiz.
 * Mais sensível que o EMD quando só uma peça (ex.: jaqueta) muda e o resto (lã, pele) domina. null se algum lado não tem cor.
 */
export function paletteDriftPct(a: HueProfile, b: HueProfile): number | null {
  if (a.dominantHue === null || b.dominantHue === null) return null;
  const x = blur(a.hist), y = blur(b.hist);
  return 50 * x.reduce((s, v, i) => s + Math.abs(v - y[i]), 0);
}

export interface FrameColor { index: number; paletteDriftPct: number | null; hueShiftDeg: number | null; dominantHue: number | null; chromaticShare: number; flagged: boolean; note?: string }

/** Compara cada perfil de frame com o perfil de referência; sinaliza os acima do limiar. Puro. */
export function evaluateColorDrift(ref: HueProfile, frames: HueProfile[], thresholdPct = DEFAULT_DRIFT_THRESHOLD_PCT): FrameColor[] {
  return frames.map((f, index) => {
    const d = hueShiftDeg(ref, f);
    const p = paletteDriftPct(ref, f);
    const lowColor = f.chromaticShare < MIN_CHROMATIC_SHARE;
    return {
      index, paletteDriftPct: p === null ? null : Math.round(p * 10) / 10, hueShiftDeg: d === null ? null : Math.round(d * 10) / 10,
      dominantHue: f.dominantHue === null ? null : Math.round(f.dominantHue), chromaticShare: Math.round(f.chromaticShare * 1000) / 1000,
      flagged: p !== null && p > thresholdPct,
      note: p === null ? "sem pixels cromáticos suficientes: métrica indisponível" : lowColor ? "pouca cor no frame: métrica pouco confiável" : undefined,
    };
  });
}

// ---------------------------------------------------------------- checklist (pura)
export interface ChecklistItem { id: string; kind: "regra" | "verificar"; text: string; /** Item OBRIGATORIO de identidade: sem "n/a"; precisa de ok=true e comentario da comparacao. */ identity?: boolean }

export const ID_PRESENCA = "identidade-presenca";
export const ID_ROSTO = "identidade-rosto";
export const ID_TERCEIROS = "frame-terceiros";
export const IDENTITY_MIN_COMMENT = 10;
/** Ids dos itens de identidade exigidos para um personagem (fonte unica: review.ts e index.ts conferem por aqui). */
export const identityIds = (entityId: string) => [`${entityId}-${ID_PRESENCA}`, `${entityId}-${ID_ROSTO}`];

/**
 * Itens OBRIGATÓRIOS de identidade para quadros/clipes com personagem cadastrado (regra permanente: o personagem do vídeo é
 * exatamente o cadastrado, nunca um genérico). Macete: identity=true => ok=true + comentário; não há opção "n/a".
 */
export function buildIdentityItems(chars: Entity[], scope: "frame" | "clip" = "frame"): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  for (const e of chars.filter((c) => c.type === "character")) {
    items.push({ id: `${e.id}-${ID_PRESENCA}`, kind: "regra", identity: true, text: `IDENTIDADE (obrigatório): "${e.name}" está EM QUADRO${scope === "clip" ? " em TODOS os frames (início, meio e fim)" : ""} com rosto visível (frontal ou 3/4) — não silhueta, não de costas, não fora de quadro, não substituído por pessoa genérica.` });
    items.push({ id: `${e.id}-${ID_ROSTO}`, kind: "regra", identity: true, text: `IDENTIDADE (obrigatório): rosto/barba/cabelo/tom de pele/constituição de "${e.name}" conferem com a folha de referência, comparando lado a lado (descreva no comentário o que comparou).` });
  }
  if (items.length) items.push({ id: ID_TERCEIROS, kind: "regra", identity: true, text: "IDENTIDADE (obrigatório): nenhum outro rosto nem reflexo de rosto de pessoa desconhecida (monitores, vidros, telas, fundo)." });
  return items;
}

const COLOR_WORDS = /\b(teal|petrol|petroleo|petróleo|verde[- ]?\w*|green|blue|azul|red|vermelh\w+|yellow|amarel\w+|orange|laranja|pink|rosa|purple|roxo|black|preto|white|branco|gr[ae]y|cinza|cream|creme|peach|pêssego|brown|marrom|salmon|olive|oliva|denim|beige|bege)\b/gi;
const splitClauses = (s?: string) => (s ?? "").split(/[;\n]+|\.\s+/).map((c) => c.trim().replace(/\.$/, "")).filter(Boolean);

export interface ChecklistCtx { aspect?: string; videoSize?: { width: number; height: number } | null }

/** Checklist objetiva por entidade, a partir do cast.json. `styleRules` viram regras que NÃO podem quebrar. */
export function buildChecklist(e: Entity, ctx: ChecklistCtx = {}): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  const add = (kind: ChecklistItem["kind"], text: string) => items.push({ id: `${e.id}-${items.length + 1}`, kind, text });
  if (e.description.trim()) add("verificar", `Descrição canônica de "${e.name}": ${e.description.trim()}`);
  splitClauses(e.notes.styleRules).forEach((c) => add("regra", `NÃO PODE QUEBRAR: ${c}`));
  if (e.type === "character" && isBipedal(e)) {
    const a = e.notes.anatomy?.trim();
    add("regra", `NÃO PODE QUEBRAR: Anatomia bípede em 2 pernas em TODOS os frames — nenhum frame em quatro apoios (mãos/joelhos no chão, tronco horizontal de quadrúpede)${a ? ` [cast: ${a}]` : ""}.`);
    add("regra", "NÃO PODE QUEBRAR: 2 braços com MÃOS (não cascos nem patas dianteiras) em todos os frames.");
    add("regra", "NÃO PODE QUEBRAR: locomoção humana (passada de corredor bípede), nunca galope/trote de quadrúpede.");
  }
  const colors = [...new Set([...(e.notes.wardrobe ?? "").matchAll(COLOR_WORDS), ...e.description.matchAll(COLOR_WORDS)].map((m) => m[0].toLowerCase()))];
  add("verificar", `Cor da roupa/figurino${e.notes.wardrobe ? ` (${e.notes.wardrobe.trim()})` : ""} igual à âncora em TODOS os frames${colors.length ? `; cores citadas: ${colors.join(", ")}` : ""}.`);
  add("verificar", "Acessórios presentes e iguais à âncora (óculos, joias, chapéu, bolsos/objetos), sem aparecer/sumir entre frames.");
  add("verificar", e.type === "character" ? "Rosto: mesmos traços, cor e formato (olhos, focinho/nariz, boca, orelhas), sem derreter ou trocar entre frames." : "Forma, material e cor idênticos aos da âncora.");
  if (e.type === "character") add("verificar", "Proporções do corpo (cabeça/tronco/membros) estáveis e iguais à âncora; sem membros extras ou fundidos.");
  splitClauses(e.notes.other).forEach((c) => add("verificar", `Nota da entidade: ${c}`));
  return items;
}

/** Itens do clipe como um todo (formato/enquadramento). */
export function buildClipChecklist(ctx: ChecklistCtx): ChecklistItem[] {
  const out: ChecklistItem[] = [];
  const s = ctx.videoSize;
  const actual = s ? `${s.width}x${s.height} (${s.width >= s.height ? "horizontal" : "vertical"})` : "desconhecido";
  const want = ctx.aspect;
  let verdict = "";
  if (s && want) {
    const [aw, ah] = want.split(":").map(Number);
    const ok = aw && ah && Math.abs(s.width / s.height - aw / ah) < 0.03;
    verdict = ok ? " [ok]" : " [DIVERGE do projeto]";
  }
  out.push({ id: "clip-formato", kind: "verificar", text: `Formato do vídeo: ${actual}; settings do projeto: ${want ?? "?"}${verdict}.` });
  out.push({ id: "clip-enquadramento", kind: "verificar", text: "Enquadramento: personagem inteiro/visível como planejado, sem cortes estranhos nas bordas; sem texto/legendas; uma ação só." });
  return out;
}

// ---------------------------------------------------------------- preparação
export interface QaPrepared {
  clip: string;
  sheetPath: string;
  frames: Array<{ index: number; timeSec: number | "last"; path: string }>;
  anchors: Array<{ entityId: string; anchorId: string; path: string; approvalNote?: string }>;
  /** Ordem das células da folha: linha 1 = âncoras aprovadas (esq.->dir.), linha 2 = frames do clipe (do primeiro ao último). */
  layout: string;
  checklist: ChecklistItem[];
  color: { thresholdPct: number; reference?: { dominantHue: number | null; chromaticShare: number }; frames: FrameColor[]; flaggedFrames: number[]; aviso: string };
  prepFile: string;
  proximo: string;
}

export const COLOR_DISCLAIMER = "Sinal AUXILIAR de deriva de matiz (paletteDriftPct = % da massa de matiz cromático que mudou entre o frame e as âncoras; hueShiftDeg = EMD em graus): NÃO mede identidade, rosto, forma nem figurino; fundo/iluminação/pouca cor distorcem. Julgamento visual da folha de contato é obrigatório.";

/** Tempos uniformes em [0, dur] incluindo primeiro (0) e último ("last"). */
export function frameTimes(n: number, dur: number): Array<number | "last"> {
  const k = Math.max(2, Math.floor(n));
  return Array.from({ length: k }, (_, i) => (i === k - 1 ? "last" : Math.round((dur * i / (k - 1)) * 1000) / 1000));
}

export const qaDir = (projectDir: string) => path.join(projectDir, "qa");
export const clipBaseName = (clip: string) => path.basename(clip).replace(/\.[^.]+$/, "");

async function exists(f: string) { return fs.stat(f).then(() => true, () => false); }

/** Resolve o clipe: absoluto, relativo à pasta do projeto ou ao cwd. */
export async function resolveClipPath(projectDir: string, clip: string): Promise<string> {
  const cands = path.isAbsolute(clip) ? [clip] : [path.resolve(projectDir, clip), path.resolve(clip), path.resolve(projectDir, "clips", clip)];
  for (const c of cands) if (await exists(c)) return c;
  throw new Error(`Clipe não encontrado: ${clip} (procurado em ${cands.join(", ")}).`);
}

export interface QaOpts { entities?: string[]; frames?: number; driftThresholdPct?: number; anchorIds?: string[]; maxAnchorsPerEntity?: number }

export async function prepareQa(projectDir: string, clip: string, o: QaOpts = {}): Promise<QaPrepared> {
  const cast = await readCast(projectDir);
  if (!cast) throw new Error(`Projeto sem cast.json em ${projectDir}.`);
  const ids = o.entities?.length ? o.entities : cast.entities.filter((e) => e.type === "character").map((e) => e.id);
  const ents = ids.map((id) => {
    const e = cast.entities.find((x) => x.id === id);
    if (!e) throw new Error(`Entidade "${id}" não existe. Existentes: ${cast.entities.map((x) => x.id).join(", ")}`);
    return e;
  });
  if (!ents.length) throw new Error("Nenhuma entidade para verificar (informe `entities`).");
  const clipPath = await resolveClipPath(projectDir, clip);
  const name = clipBaseName(clipPath);

  const anchors = ents.flatMap((e) => e.anchors
    .filter((a) => a.status === "approved" && (!o.anchorIds?.length || o.anchorIds.includes(a.id)))
    .slice(-(o.maxAnchorsPerEntity ?? 2)).map((a) => ({ entityId: e.id, anchorId: a.id, path: a.path, approvalNote: a.approvalNote })));
  const existing: typeof anchors = [];
  for (const a of anchors) if (await exists(a.path)) existing.push(a);
  if (!existing.length) throw new Error(`Sem âncora aprovada (com arquivo em disco) para ${ids.join(", ")}: aprove uma com entity_anchor_set antes do QA.`);

  const dur = await probeDuration(clipPath);
  const times = frameTimes(o.frames ?? 5, dur);
  const outDir = path.join(qaDir(projectDir), `${name}-frames`);
  await fs.mkdir(outDir, { recursive: true });
  const frames: QaPrepared["frames"] = [];
  for (let i = 0; i < times.length; i++) {
    const p = path.join(outDir, `f${String(i + 1).padStart(2, "0")}.png`);
    await extractFrame(clipPath, p, times[i]);
    frames.push({ index: i, timeSec: times[i], path: p });
  }

  const size = await probeImageSize(clipPath);
  const landscape = !size || size.width >= size.height;
  const sheetPath = path.join(qaDir(projectDir), `${name}.contact.png`);
  await contactSheet([existing.map((a) => a.path), frames.map((f) => f.path)], sheetPath, landscape ? 480 : 300, landscape ? 300 : 480);

  const { settings } = await readSettings(projectDir, { persist: false });
  const checklist = [...ents.flatMap((e) => buildChecklist(e, {})), ...buildIdentityItems(ents, "clip"), ...buildClipChecklist({ aspect: settings.aspect, videoSize: size })];

  const thresholdPct = o.driftThresholdPct ?? DEFAULT_DRIFT_THRESHOLD_PCT;
  const ref = mergeProfiles(await Promise.all(existing.map(async (a) => hueProfile(await rawRgb(a.path)))));
  const fp = await Promise.all(frames.map(async (f) => hueProfile(await rawRgb(f.path))));
  const colorFrames = evaluateColorDrift(ref, fp, thresholdPct);
  const flaggedFrames = colorFrames.filter((f) => f.flagged).map((f) => f.index);

  const prepFile = path.join(qaDir(projectDir), `${name}.prep.json`);
  const result: QaPrepared = {
    clip: clipPath, sheetPath, frames, anchors: existing,
    layout: `Linha 1 (âncoras aprovadas, esq.->dir.): ${existing.map((a) => `${a.entityId}/${a.anchorId}`).join(", ")}. Linha 2 (frames, índice 0..${frames.length - 1}, do primeiro ao último): ${frames.map((f) => `${f.index}@${f.timeSec === "last" ? "fim" : `${f.timeSec}s`}`).join(", ")}.`,
    checklist,
    color: { thresholdPct, reference: { dominantHue: ref.dominantHue === null ? null : Math.round(ref.dominantHue), chromaticShare: Math.round(ref.chromaticShare * 1000) / 1000 }, frames: colorFrames, flaggedFrames, aviso: COLOR_DISCLAIMER },
    prepFile,
    proximo: "Abra a folha (Read em sheetPath), percorra a checklist item a item (regras NÃO PODEM QUEBRAR primeiro), cite frames problemáticos pelo índice e grave o veredito com qa_identity_record.",
  };
  await fs.writeFile(prepFile, JSON.stringify(result, null, 2), "utf8");
  return result;
}

// ---------------------------------------------------------------- registro do veredito
export const QaVerdict = z.enum(["pass", "fail", "partial"]);
export type QaVerdict = z.infer<typeof QaVerdict>;
export const QaRecord = z.object({
  verdict: QaVerdict,
  notes: z.string().default(""),
  /** Índices (0-based, como na folha) dos frames com problema. */
  problemFrames: z.array(z.number().int().nonnegative()).default([]),
  entities: z.array(z.string()).default([]),
  /** Frames sinalizados pela métrica de cor na preparação (auxiliar), se houve prep. */
  colorFlaggedFrames: z.array(z.number().int()).optional(),
  /** Revisão de identidade (beat com personagem): rosto confere com a folha / personagem em quadro em todos os frames. */
  identityOk: z.boolean().optional(),
  characterInFrame: z.boolean().optional(),
  sheetPath: z.string().optional(),
  recordedAt: z.string(),
});
export type QaRecord = z.infer<typeof QaRecord>;
export const QaFile = z.object({ clip: z.string(), records: z.array(QaRecord).default([]) });
export type QaFile = z.infer<typeof QaFile>;

export interface RecordInput {
  verdict: QaVerdict; notes?: string; problemFrames?: number[]; entities?: string[];
  /** OBRIGATÓRIOS (true) para 'pass' de clipe cujo beat tem personagem: rosto/barba/cabelo/tom/constituição conferem com a folha, e o personagem fica em quadro em todos os frames. */
  identityOk?: boolean; characterInFrame?: boolean;
}

/** Beat da story cujo clipe é este arquivo (clipNN.mp4 ou videoPath igual). */
async function storyClipFor(projectDir: string, clip: string) {
  const story = await readStory(projectDir).catch(() => null);
  if (!story) return null;
  const name = clipBaseName(clip);
  const m = /^clip(\d+)$/.exec(name);
  const c = story.clips.find((x) => (x.videoPath && clipBaseName(x.videoPath) === name && path.basename(path.dirname(x.videoPath)) === path.basename(path.dirname(clip))) || (m && x.beatIndex === Number(m[1]))) ?? story.clips.find((x) => x.videoPath && clipBaseName(x.videoPath) === name);
  return c ? { story, clip: c, beat: story.beats.find((b) => b.index === c.beatIndex) } : null;
}

/** Acrescenta o veredito em qa/<clip>.qa.json (histórico; o último vale) e referencia em <clip>.meta.json, se existir. */
export async function recordQa(projectDir: string, clip: string, v: RecordInput, now = new Date()): Promise<{ file: string; record: QaRecord; metaUpdated: boolean }> {
  if (v.verdict !== "pass" && !v.notes?.trim() && !v.problemFrames?.length) throw new Error("Veredito fail/partial exige notes e/ou problemFrames (o que quebrou).");
  const name = clipBaseName(clip);
  const file = path.join(qaDir(projectDir), `${name}.qa.json`);
  const link = await storyClipFor(projectDir, clip);
  const cast = link?.beat ? await readCast(projectDir) : null;
  const hasChar = !!(link?.beat && cast && beatCharacters(link.beat, cast).length);
  const silhouetteOk = !!link?.beat?.silhouetteOk;
  if (v.verdict === "pass" && hasChar) {
    const missing = [v.identityOk !== true && "identityOk=true (rosto/barba/cabelo/tom de pele/constituição conferem com a folha)", v.characterInFrame !== true && !link?.beat?.allowOffscreen && "characterInFrame=true (personagem em quadro em todos os frames)"].filter(Boolean);
    if (missing.length && !(silhouetteOk && v.identityOk === true)) throw new Error(`Beat ${link!.beat!.index} tem personagem cadastrado: 'pass' exige revisão de identidade — informe ${missing.join(" e ")}. Se o personagem sumiu ou o rosto divergiu, use verdict=fail.`);
  }
  let prep: Partial<QaPrepared> = {};
  try { prep = JSON.parse(await fs.readFile(path.join(qaDir(projectDir), `${name}.prep.json`), "utf8")); } catch { /* sem prep */ }
  const record = QaRecord.parse({
    verdict: v.verdict, notes: v.notes?.trim() ?? "", problemFrames: [...new Set(v.problemFrames ?? [])].sort((a, b) => a - b),
    entities: v.entities ?? [...new Set((prep.anchors ?? []).map((a) => a.entityId))],
    colorFlaggedFrames: prep.color?.flaggedFrames, identityOk: v.identityOk, characterInFrame: v.characterInFrame, sheetPath: prep.sheetPath, recordedAt: now.toISOString(),
  });
  let qa: QaFile = { clip: name, records: [] };
  try { qa = QaFile.parse(JSON.parse(await fs.readFile(file, "utf8"))); } catch { /* novo */ }
  qa.records.push(record);
  await fs.mkdir(qaDir(projectDir), { recursive: true });
  await fs.writeFile(file, JSON.stringify(qa, null, 2), "utf8");

  // O beat só vira "ok" (approved) após revisão pass; fail/partial (personagem sumiu, rosto divergiu) => qa_failed.
  if (link) {
    link.clip.status = record.verdict === "pass" ? "approved" : "qa_failed";
    link.clip.notes = `QA ${record.verdict}${hasChar ? ` (identidade: ${v.identityOk === true ? "ok" : "REPROVADA/não confirmada"}; em quadro: ${v.characterInFrame === true ? "sim" : "não confirmado"})` : ""}${record.notes ? `: ${record.notes}` : ""}`;
    await writeStory(projectDir, link.story);
  }
  let metaUpdated = false;
  const clipDirs = [path.isAbsolute(clip) ? path.dirname(clip) : path.dirname(path.resolve(projectDir, clip)), path.join(projectDir, "clips")];
  for (const d of clipDirs) {
    const metaFile = path.join(d, `${name}.meta.json`);
    if (!(await exists(metaFile))) continue;
    const meta = JSON.parse(await fs.readFile(metaFile, "utf8"));
    meta.qa = { verdict: record.verdict, file: path.relative(d, file).replace(/\\/g, "/"), recordedAt: record.recordedAt };
    await fs.writeFile(metaFile, JSON.stringify(meta, null, 2), "utf8");
    metaUpdated = true;
    break;
  }
  return { file, record, metaUpdated };
}
