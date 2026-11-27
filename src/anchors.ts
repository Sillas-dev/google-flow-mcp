import { promises as fs } from "node:fs";
import path from "node:path";
import { normalizeAngle, angleDistance, type Angle } from "./angles.js";
import { describeEntity, dot, oneLine } from "./prompts.js";
import { HIRES_PX, maxReferences, maxSide, type RefPick } from "./references.js";
import { Anchor, type Cast, type Entity, type EntityType } from "./schemas.js";
import { datedNote, readCast, writeCast } from "./state.js";
import type { FlowJob } from "./backend.js";

/**
 * Âncoras: imagens de referência geradas (Nano Banana, imagem, 0 créditos assumidos) a partir das fotos da entidade.
 * Este módulo é puro/testável sem browser: catálogo de pedidos, prompts, seleção de referências, notas, registro no cast.json.
 * A geração em si (driver) é enfileirada em index.ts. Toda âncora nasce PENDENTE; só o Claude/usuário aprova.
 */

export type Dims = Map<string, { width: number; height: number }>;

export interface AnchorSpec {
  /** Nome do pedido (ex.: "three-quarter"); com `param`, aceita "<nome>-<arg>" (ex.: "expression-smile"). */
  request: string;
  param?: boolean;
  label: string;
  types: EntityType[];
  anchorKind: Anchor["kind"];
  angle: Angle;
  aspect: string; // UNVERIFIED: rótulos de proporção aceitos pelo seletor do Flow
  /** Enquadramento citado na cláusula final do prompt. */
  framing: string;
  /** Fundo de estúdio cinza-claro (personagem/prop) ou nenhum (plates/swatches). */
  studio: boolean;
  /** Ângulos desejados nas referências, do mais útil ao menos. */
  refPrefs: Angle[];
  composition: (arg: string) => string;
  /** Tópicos das notas da entidade que este pedido pode contradizer. */
  topics: (arg: string) => Topic[];
  /** Só roda a pedido explícito do usuário (userRequestedVariants). */
  userRequestOnly?: boolean;
  /** Exige `instruction` (texto livre). */
  needsInstruction?: boolean;
}
interface Topic { topic: string; re: RegExp }

const T = {
  threeQuarter: { topic: "vista 3/4", re: /3\s*\/\s*4|three.?quarter|tres quartos|\bvista 3\b/ },
  profile: { topic: "perfil", re: /perfil|profile|lateral|\bside\b/ },
  back: { topic: "costas", re: /costas|\bback\b|\brear\b|de tras/ },
  fullBody: { topic: "corpo inteiro", re: /corpo inteiro|full.?body|corpo todo/ },
  action: { topic: "poses de ação", re: /acao|action|\bandar\b|andando|walk|caminh|movimento|\bpose/ },
  hands: { topic: "mãos", re: /\bmaos?\b|\bhands?\b/ },
  expression: { topic: "expressões", re: /express(?:ao|oes|ion|ions)|emocao|emocoes/ },
  mouth: { topic: "boca", re: /\bboca\b|\bmouth\b|dentes|teeth/ },
  eyes: { topic: "olhos", re: /\bolhos?\b|\beyes?\b|sobrancelha|\bbrows?\b/ },
  accessory: { topic: "acessório", re: /oculos|glasses|sunglasses|acessorio|accessor|chapeu|\bhat\b|colar|brinco/ },
} satisfies Record<string, Topic>;

const MOUTHY = /smile|sorri|laugh|rind|gargalh|grin|shout|grit|surpris|surpres|open|talk|fala|cry|chor|yawn|boceja/;
const EYEY = /surpris|surpres|angry|bravo|sad|triste|wink|pisc|cry|chor|annoy|furious|eyes|olhos/;

const humanize = (s: string) => s.replace(/[-_]+/g, " ").trim();
const VIEW_KEEP = "Keep exactly the same identity, face, body proportions, wool/skin/hair, colors and clothing as the reference images; use the references only for identity, never copy their background, layout, text or labels.";

const CHARACTER_SPECS: AnchorSpec[] = [
  {
    request: "turnaround-sheet", label: "Folha de turnaround (frente, 3/4, perfil, costas, neutra)", types: ["character"], anchorKind: "sheet", angle: "sheet",
    aspect: "16:9", framing: "full body in every view", studio: true, refPrefs: ["front", "profile", "back", "three_quarter", "full_body", "detail"],
    composition: () => "Character turnaround model sheet in a single image: the same character drawn five times side by side at identical scale in one neat row (front view, three-quarter view, side profile view, back view, relaxed neutral pose), full body head to toe in each view, evenly spaced with generous margins, same lighting in all views.",
    topics: () => [T.threeQuarter],
  },
  {
    request: "portrait-front", label: "Retrato frontal", types: ["character"], anchorKind: "portrait", angle: "front",
    aspect: "1:1", framing: "head and shoulders", studio: true, refPrefs: ["detail", "front", "three_quarter", "profile"],
    composition: () => "Front-facing head-and-shoulders portrait, neutral expression, looking straight at the camera, even soft lighting.",
    topics: () => [],
  },
  {
    request: "full-body-front", label: "Corpo inteiro frontal", types: ["character"], anchorKind: "portrait", angle: "full_body",
    aspect: "3:4", framing: "full body", studio: true, refPrefs: ["front", "full_body", "three_quarter", "profile", "detail"],
    composition: () => "Full-body front view, standing relaxed, facing the camera, head to toe visible.",
    topics: () => [T.fullBody],
  },
  {
    request: "three-quarter", label: "Vista 3/4", types: ["character"], anchorKind: "portrait", angle: "three_quarter",
    aspect: "3:4", framing: "full body", studio: true, refPrefs: ["three_quarter", "front", "profile", "full_body", "detail"],
    composition: () => "Three-quarter view (body and head turned about 45 degrees to the camera), standing relaxed, head to toe visible.",
    topics: () => [T.threeQuarter],
  },
  {
    request: "profile", label: "Perfil", types: ["character"], anchorKind: "portrait", angle: "profile",
    aspect: "3:4", framing: "full body", studio: true, refPrefs: ["profile", "three_quarter", "front", "full_body", "detail"],
    composition: () => "Strict side profile view, standing relaxed, head to toe visible.",
    topics: () => [T.profile],
  },
  {
    request: "back", label: "Costas", types: ["character"], anchorKind: "portrait", angle: "back",
    aspect: "3:4", framing: "full body", studio: true, refPrefs: ["back", "profile", "three_quarter", "front", "full_body"],
    composition: () => "Back view, seen directly from behind, standing relaxed, head to toe visible.",
    topics: () => [T.back],
  },
  {
    request: "walking", label: "Pose andando", types: ["character"], anchorKind: "pose", angle: "full_body",
    aspect: "3:4", framing: "full body", studio: true, refPrefs: ["full_body", "profile", "front", "three_quarter", "back", "detail"],
    composition: () => "Mid-stride walking pose seen from the side, one foot forward, natural relaxed gait; keep the arms and hands exactly as they appear in the reference images.",
    topics: () => [T.action],
  },
  {
    request: "action", param: true, label: "Pose de ação (action-<nome>)", types: ["character"], anchorKind: "pose", angle: "full_body",
    aspect: "3:4", framing: "full body", studio: true, refPrefs: ["full_body", "three_quarter", "front", "profile", "back", "detail"],
    composition: (a) => `Dynamic action pose: ${humanize(a)}. Full body visible, clear silhouette.`,
    topics: () => [T.action, T.hands],
  },
  {
    request: "expression", param: true, label: "Expressão (expression-<nome>)", types: ["character"], anchorKind: "expression", angle: "expression",
    aspect: "1:1", framing: "head and shoulders", studio: true, refPrefs: ["detail", "front", "three_quarter", "profile", "expression"],
    composition: (a) => `Head-and-shoulders portrait, facing the camera, showing a clear "${humanize(a)}" facial expression and nothing else changed.`,
    topics: (a) => [T.expression, ...(MOUTHY.test(a.toLowerCase()) ? [T.mouth] : []), ...(EYEY.test(a.toLowerCase()) ? [T.eyes] : [])],
  },
  {
    request: "no-accessory-variant", label: "Variante sem acessório (só a pedido do usuário)", types: ["character"], anchorKind: "other", angle: "front",
    aspect: "3:4", framing: "full body", studio: true, refPrefs: ["front", "full_body", "three_quarter", "detail"],
    composition: () => "Front view, standing relaxed, identical to the references except for the accessory named in the extra instruction below.",
    topics: () => [T.accessory], userRequestOnly: true, needsInstruction: true,
  },
];

const LOCATION_SPECS: AnchorSpec[] = [
  {
    request: "wide-plate", label: "Plate aberto do local", types: ["location"], anchorKind: "plate", angle: "wide",
    aspect: "16:9", framing: "wide establishing shot", studio: false, refPrefs: ["wide", "front", "detail", "other"],
    composition: () => "Wide establishing shot of the empty location, eye-level camera, consistent daylight, whole space readable, no people or animals.",
    topics: () => [],
  },
  {
    request: "detail-plate", label: "Plate de detalhe do local", types: ["location"], anchorKind: "plate", angle: "detail",
    aspect: "16:9", framing: "close detail", studio: false, refPrefs: ["detail", "wide", "front", "other"],
    composition: () => "Close-up detail of the most distinctive materials, props and textures of the location, same lighting as the wide plate, no people or animals.",
    topics: () => [],
  },
];

const PROP_SPECS: AnchorSpec[] = [
  {
    request: "hero-view", label: "Vista principal do objeto", types: ["prop"], anchorKind: "portrait", angle: "three_quarter",
    aspect: "1:1", framing: "whole object", studio: true, refPrefs: ["three_quarter", "front", "detail", "other"],
    composition: () => "Hero product view of the object in three-quarter angle, fully visible, centered.",
    topics: () => [],
  },
  {
    request: "detail-view", label: "Detalhe do objeto", types: ["prop"], anchorKind: "portrait", angle: "detail",
    aspect: "1:1", framing: "close-up of the object", studio: true, refPrefs: ["detail", "three_quarter", "front", "other"],
    composition: () => "Close-up of the object showing its material, edges and distinguishing marks.",
    topics: () => [],
  },
  {
    request: "swatch", label: "Swatch de material/cor", types: ["prop"], anchorKind: "swatch", angle: "detail",
    aspect: "1:1", framing: "flat material sample", studio: false, refPrefs: ["detail", "three_quarter", "front", "other"],
    composition: () => "Flat swatch: the object's material, texture and color palette filling the frame.",
    topics: () => [],
  },
];

const STYLE_SPECS: AnchorSpec[] = [
  {
    request: "swatch", label: "Swatch de estilo (natureza-morta neutra)", types: ["style"], anchorKind: "swatch", angle: "detail",
    aspect: "1:1", framing: "neutral still life", studio: false, refPrefs: ["detail", "wide", "front", "other"],
    composition: () => "Style swatch: a simple neutral still life (a sphere, a cube and a potted plant on a table) rendered fully in this visual style, showing its color palette, lighting, texture and line quality.",
    topics: () => [],
  },
  {
    request: "sample-scene", label: "Cena-exemplo no estilo", types: ["style"], anchorKind: "swatch", angle: "wide",
    aspect: "16:9", framing: "wide generic scene", studio: false, refPrefs: ["wide", "detail", "front", "other"],
    composition: () => "A generic empty street scene rendered fully in this visual style, showing its palette, lighting and rendering.",
    topics: () => [],
  },
];

export const CATALOG: AnchorSpec[] = [...CHARACTER_SPECS, ...LOCATION_SPECS, ...PROP_SPECS, ...STYLE_SPECS];

export function listRequests(type?: EntityType): Array<{ type: EntityType; request: string; descricao: string; extra?: string }> {
  return CATALOG.filter((s) => !type || s.types.includes(type)).map((s) => ({
    type: s.types[0], request: s.param ? `${s.request}-<nome>` : s.request, descricao: s.label,
    extra: s.userRequestOnly ? "só a pedido do usuário" : undefined,
  }));
}

/** "expression-smile" -> {spec: expression, arg: "smile", request: "expression-smile"}. */
export function resolveRequest(type: EntityType, request: string): { spec: AnchorSpec; arg: string; request: string } | null {
  const r = request.trim().toLowerCase();
  const exact = CATALOG.find((s) => s.types.includes(type) && !s.param && s.request === r);
  if (exact) return { spec: exact, arg: "", request: r };
  const p = CATALOG.find((s) => s.types.includes(type) && s.param && r.startsWith(`${s.request}-`) && r.length > s.request.length + 1);
  return p ? { spec: p, arg: r.slice(p.request.length + 1), request: r } : null;
}

// ---------------------------------------------------------------- notas da entidade x pedido
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const CONSTRAINT = /\b(sem|nunca|nao|never|no|not|without|sempre|always|only|apenas|somente)\b/;

/**
 * Heurística (palavras-chave, pt/en): separa as notas em cláusulas e avisa quando uma cláusula restritiva
 * ("sem...", "nunca...", "sempre...") menciona um tópico que o pedido exercita. Não substitui o julgamento do Claude.
 * Só `styleRules`, `wardrobe`, `other` entram (a `voice` é irrelevante a imagens); `sourceGaps` (lacunas da sheet de origem) NUNCA entra.
 */
export function noteContradictions(e: Entity, topics: Topic[]): string[] {
  const clauses = [e.notes.styleRules, e.notes.wardrobe, e.notes.other]
    .filter((x): x is string => !!x).flatMap((n) => n.split(/[.;,\n]+/)).map((c) => c.trim()).filter(Boolean);
  const out: string[] = [];
  for (const c of clauses) {
    const n = norm(c);
    if (!CONSTRAINT.test(n)) continue;
    for (const t of topics) if (t.re.test(n)) out.push(`nota da entidade restringe "${t.topic}": "${c}"`);
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------- prompt
const studioTail = (framing: string) => `plain light-gray studio background, single subject, ${framing}, no text, no labels, no grid lines, high resolution`;
const plainTail = (framing: string) => `${framing}, no text, no labels, no grid lines, high resolution`;

export interface BuildOpts { correction?: string; instruction?: string; style?: Entity }

/** Prompt de UMA linha: descrição canônica (prompts.ts) + composição do pedido + (instrução/correção) + cláusula final. */
export function buildAnchorPrompt(e: Entity, spec: AnchorSpec, arg: string, o: BuildOpts = {}): { prompt: string; warnings: string[] } {
  const warnings: string[] = [];
  const parts: string[] = [];
  if (o.style && o.style.id !== e.id) parts.push(dot(`Style: ${o.style.description}${o.style.notes.styleRules ? ` ${o.style.notes.styleRules}` : ""}`));
  parts.push(describeEntity(e, [], warnings));
  parts.push(dot(spec.composition(arg)));
  if (spec.studio) parts.push(VIEW_KEEP);
  else if (e.type !== "style") parts.push("Keep the exact same place, materials, colors and details as the reference images; use the references only for identity, never copy their text or labels.");
  if (o.instruction?.trim()) parts.push(dot(`Extra instruction: ${o.instruction}`));
  if (o.correction?.trim()) parts.push(dot(`Correction from the previous attempt (must be fixed): ${o.correction}`));
  parts.push(`${spec.studio ? studioTail(spec.framing) : plainTail(spec.framing)}.`);
  return { prompt: oneLine(parts.filter(Boolean).join(" ")), warnings };
}

// ---------------------------------------------------------------- referências
/** Preenche width/height conhecidos (de `dims`, por caminho) numa cópia da entidade. */
export function withDims(e: Entity, dims: Dims): Entity {
  const fill = <T extends { path: string; width?: number; height?: number }>(x: T): T => {
    const d = dims.get(x.path);
    return d && !x.width && !x.height ? { ...x, width: d.width, height: d.height } : x;
  };
  return { ...e, assets: e.assets.map(fill), anchors: e.anchors.map(fill) };
}

/** Lê dimensões (probe injetável, ex.: ffprobe) de todas as imagens da entidade que existem em disco. */
export async function loadDims(e: Entity, probe: (f: string) => Promise<{ width: number; height: number } | null>): Promise<Dims> {
  const dims: Dims = new Map();
  for (const p of [...e.assets.map((a) => a.path), ...e.anchors.filter((a) => a.status === "approved").map((a) => a.path)]) {
    if (dims.has(p) || !(await fs.stat(p).then(() => true, () => false))) continue;
    const d = await probe(p);
    if (d) dims.set(p, d);
  }
  return dims;
}

/**
 * Até `max` referências para gerar uma âncora. Candidatas: fotos de entrada + âncoras APROVADAS (pendente/rejeitada nunca).
 * Ordem: posição do ângulo em `spec.refPrefs` (o mais próximo primeiro; sheet vale logo após o 1º; sem rótulo por último),
 * depois âncora aprovada de alta resolução, depois maior resolução. 1ª passada prefere ângulos distintos; depois completa.
 */
export function pickAnchorRefs(e: Entity, spec: AnchorSpec, max = maxReferences()): RefPick[] {
  const idxOf = (angle?: string): number => {
    const a = normalizeAngle(angle);
    if (!a || a === "other") return 50;
    const i = spec.refPrefs.indexOf(a);
    if (i >= 0) return i;
    if (a === "sheet") return 1.5;
    return 20 + angleDistance(spec.angle, a);
  };
  const cands = [
    ...e.anchors.filter((a) => a.status === "approved").map((a) => ({
      pick: { entityId: e.id, path: a.path, source: "anchor" as const, angle: normalizeAngle(a.angle) ?? (a.kind === "sheet" ? "sheet" : undefined), width: a.width, height: a.height },
      tier: maxSide(a) === 0 || maxSide(a) >= HIRES_PX ? 0 : 1,
    })),
    ...e.assets.map((a) => ({
      pick: { entityId: e.id, path: a.path, source: "asset" as const, angle: normalizeAngle(a.angle ?? a.label), width: a.width, height: a.height },
      tier: 1,
    })),
  ].map((x) => ({ ...x, idx: idxOf(x.pick.angle) }))
    .sort((a, b) => a.idx - b.idx || a.tier - b.tier || maxSide(b.pick) - maxSide(a.pick));
  const picks: RefPick[] = [];
  const angles = new Set<string>();
  for (const c of cands) {
    if (picks.length >= max) break;
    const key = c.pick.angle && c.pick.angle !== "other" ? c.pick.angle : `path:${c.pick.path}`;
    if (angles.has(key)) continue;
    angles.add(key); picks.push(c.pick);
  }
  for (const c of cands) { if (picks.length >= max) break; if (!picks.some((p) => p.path === c.pick.path)) picks.push(c.pick); }
  return picks;
}

// ---------------------------------------------------------------- plano (dry-run)
export interface PlanOpts {
  correction?: string;
  instruction?: string;
  userRequestedVariants?: boolean;
  maxRefs?: number;
  dims?: Dims;
  aspect?: string;
}
export interface PlanItem {
  request: string; label: string; anchorKind: Anchor["kind"]; angle: Angle; aspect: string;
  prompt: string; references: RefPick[];
  /** Pedido contradiz notas da entidade / descrição incompleta: pede confirmação (overrideWarnings). */
  warnings: string[];
  /** Pedido não pode rodar (variante sem pedido do usuário, instrução faltando, sem referência). */
  blocked?: string;
}
export interface AnchorPlan { entityId: string; type: EntityType; maxRefs: number; items: PlanItem[]; problems: string[] }

export function planAnchors(cast: Cast, entityId: string, requests: string[], o: PlanOpts = {}): AnchorPlan {
  const base = cast.entities.find((x) => x.id === entityId);
  if (!base) throw new Error(`Entidade "${entityId}" não existe. Existentes: ${cast.entities.map((x) => x.id).join(", ") || "(nenhuma)"}`);
  const e = o.dims ? withDims(base, o.dims) : base;
  const styles = cast.entities.filter((x) => x.type === "style");
  const style = styles.length === 1 ? styles[0] : undefined;
  const maxRefs = o.maxRefs ?? maxReferences();
  const items: PlanItem[] = [];
  const problems: string[] = [];
  for (const req of requests) {
    const r = resolveRequest(e.type, req);
    if (!r) { problems.push(`pedido "${req}" não existe para ${e.type}. Disponíveis: ${listRequests(e.type).map((x) => x.request).join(", ")}`); continue; }
    const { spec, arg } = r;
    const built = buildAnchorPrompt(e, spec, arg, { correction: o.correction, instruction: o.instruction, style });
    const references = pickAnchorRefs(e, spec, maxRefs);
    const warnings = [...built.warnings, ...noteContradictions(e, [...spec.topics(arg), ...(spec.needsInstruction && o.instruction ? instructionTopics(o.instruction) : [])])];
    let blocked: string | undefined;
    if (spec.userRequestOnly && !o.userRequestedVariants) blocked = "variante só roda a pedido explícito do usuário (userRequestedVariants=true)";
    else if (spec.needsInstruction && !o.instruction?.trim()) blocked = "informe `instruction` (ex.: qual acessório remover)";
    else if (!references.length && e.type !== "style") warnings.push("sem fotos nem âncoras aprovadas: geração só por texto (identidade fraca)");
    items.push({ request: r.request, label: spec.label, anchorKind: spec.anchorKind, angle: spec.angle, aspect: o.aspect ?? spec.aspect, prompt: built.prompt, references, warnings, blocked });
  }
  return { entityId: e.id, type: e.type, maxRefs, items, problems };
}

/** Separa o que pode ser enfileirado do que fica retido (bloqueado, ou com avisos sem `overrideWarnings`). */
export function splitPlan(plan: AnchorPlan, overrideWarnings = false): { runnable: PlanItem[]; held: Array<{ request: string; motivo: string; avisos: string[] }> } {
  const runnable: PlanItem[] = [];
  const held: Array<{ request: string; motivo: string; avisos: string[] }> = [];
  for (const it of plan.items) {
    if (it.blocked) held.push({ request: it.request, motivo: it.blocked, avisos: it.warnings });
    else if (it.warnings.length && !overrideWarnings) held.push({ request: it.request, motivo: "contradiz notas/descrição da entidade: confirme com o usuário e repita com overrideWarnings=true, ou ajuste o pedido", avisos: it.warnings });
    else runnable.push(it);
  }
  return { runnable, held };
}

function instructionTopics(instruction: string): Topic[] {
  const words = norm(instruction).split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  return words.length ? [{ topic: instruction.trim(), re: new RegExp(`\\b(?:${words.join("|")})`) }] : [];
}

// ---------------------------------------------------------------- registro no cast.json (pendente -> aprovado/rejeitado)
export const anchorsDir = (projectDir: string, entityId: string) => path.join(projectDir, "assets", entityId, "anchors");

async function mustEntity(dir: string, id: string): Promise<{ cast: Cast; e: Entity }> {
  const cast = await readCast(dir);
  if (!cast) throw new Error(`Projeto sem cast.json em ${dir}.`);
  const e = cast.entities.find((x) => x.id === id);
  if (!e) throw new Error(`Entidade "${id}" não existe.`);
  return { cast, e };
}

export interface PendingInput {
  request: string; anchorKind: Anchor["kind"]; angle?: string; path: string; prompt: string; refs: string[];
  correction?: string; regenOf?: string; jobId?: string; width?: number; height?: number;
  creditsBefore?: number | null; creditsAfter?: number | null;
}

/** Gasto de créditos observado no job (null = saldo ilegível). Imagem deveria custar 0: gasto > 0 é alerta. */
export function creditDelta(before?: number | null, after?: number | null): { spent: number | null; alert: boolean } {
  if (before == null || after == null) return { spent: null, alert: false };
  const spent = Math.max(0, before - after);
  return { spent, alert: spent > 0 };
}

/** Registra a imagem gerada como âncora PENDENTE (nunca aprova). Idempotente por jobId. */
export async function registerPendingAnchor(dir: string, entityId: string, a: PendingInput): Promise<Anchor> {
  const { cast, e } = await mustEntity(dir, entityId);
  const dup = a.jobId ? e.anchors.find((x) => x.jobId === a.jobId) : undefined;
  if (dup) return dup;
  const n = e.anchors.filter((x) => x.request === a.request).reduce((m, x) => Math.max(m, Number(/-(\d+)$/.exec(x.id)?.[1] ?? 0)), 0) + 1;
  const { spent } = creditDelta(a.creditsBefore, a.creditsAfter);
  const anchor = Anchor.parse({
    id: `${a.request}-${n}`, kind: a.anchorKind, path: a.path, angle: a.angle, prompt: a.prompt, status: "pending",
    request: a.request, correction: a.correction, regenOf: a.regenOf, refs: a.refs, width: a.width, height: a.height, jobId: a.jobId,
    creditsBefore: a.creditsBefore, creditsAfter: a.creditsAfter, creditsSpent: spent ?? undefined, createdAt: new Date().toISOString(),
  });
  e.anchors.push(anchor);
  await writeCast(dir, cast);
  return anchor;
}

export interface RejectResult { anchor: Anchor; request?: string; correction: string }

/**
 * Marca a âncora como rejeitada com nota ("rosto mudou"...). Devolve o pedido original e a instrução corretiva
 * (nota atual + correções acumuladas da cadeia de regerações) para regerar com `planAnchors({correction})`.
 */
export async function rejectAnchor(dir: string, entityId: string, anchorId: string, note: string): Promise<RejectResult> {
  if (!note.trim()) throw new Error("Informe a nota de rejeição (ex.: \"rosto mudou\"): ela vira a instrução corretiva da regeração.");
  const { cast, e } = await mustEntity(dir, entityId);
  const a = e.anchors.find((x) => x.id === anchorId);
  if (!a) throw new Error(`Âncora "${anchorId}" não existe em "${entityId}".`);
  a.status = "rejected"; a.rejectionNote = note.trim(); a.approvalNote = datedNote(note);
  await writeCast(dir, cast);
  const correction = [...new Set([a.correction, a.rejectionNote].filter((x): x is string => !!x?.trim()).flatMap((x) => x.split(/\s*;\s*/)))].join("; ");
  return { anchor: a, request: a.request, correction };
}

/**
 * Chamado quando um job de âncora termina (hook onFinish, mesmo sem ninguém esperando): se concluiu, registra a imagem
 * baixada como âncora PENDENTE com dimensões e saldo antes/depois. `creditAlert` = o saldo caiu (imagem devia ser grátis).
 */
export async function finishAnchorJob(
  job: FlowJob, probe: (f: string) => Promise<{ width: number; height: number } | null> = async () => null,
): Promise<{ anchor?: Anchor; creditAlert?: string }> {
  const t = job.params.target;
  const dir = job.params.projectDir;
  if (!t || t.type !== "anchor" || !dir) return {};
  const r = job.result;
  const { spent, alert } = creditDelta(r?.creditsBefore, r?.creditsAfter);
  const creditAlert = alert ? `Saldo caiu ${spent} crédito(s) numa geração de IMAGEM (job ${job.id}, ${r!.creditsBefore} -> ${r!.creditsAfter}). Fila de âncoras pausada: confira o Flow antes de continuar.` : undefined;
  if (job.status !== "done" || !r) return { creditAlert };
  const size = await probe(r.path);
  const anchor = await registerPendingAnchor(dir, t.entityId, {
    request: t.request, anchorKind: t.anchorKind as Anchor["kind"], angle: t.angle, path: r.path, prompt: t.prompt, refs: t.refs,
    correction: t.correction, regenOf: t.regenOf, jobId: job.id, width: size?.width, height: size?.height,
    creditsBefore: r.creditsBefore, creditsAfter: r.creditsAfter,
  });
  return { anchor, creditAlert };
}
