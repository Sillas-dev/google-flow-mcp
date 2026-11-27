import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { contactSheet, probeImageSize } from "./ffmpeg.js";
import { ReviewGateError } from "./driver/errors.js";
import { buildChecklist, buildIdentityItems, identityIds, IDENTITY_MIN_COMMENT, type ChecklistItem } from "./qa.js";
import { readCast, readStory, writeStory } from "./state.js";
import type { Cast } from "./schemas.js";

/**
 * GATE DE REVISÃO DE QUADROS. Função: nenhuma imagem (keyframe início/fim, âncora, upload) sobe ao Flow sem aprovação
 * registrada para o sha256 ATUAL do arquivo, em projects/<p>/review/<sha256>.json. O bloqueio fica no DRIVER
 * (FlowDriver.generate), então vale para scripts ad-hoc. Macete: a aprovação é por conteúdo — regerar/editar a imagem
 * muda o sha256 e invalida o registro; só `pass` com TODOS os itens ok e nota descritiva libera.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const PROJECTS = () => path.resolve(process.env.FLOW_PROJECTS_DIR ?? path.join(here, "..", "projects"));
const STATE = () => path.resolve(process.env.FLOW_STATE_DIR ?? path.join(here, "..", ".flow-state"));

export const reviewDir = (projectDir: string) => path.join(projectDir, "review");
export const MIN_NOTE_CHARS = 20;

export async function sha256File(file: string): Promise<string> {
  return createHash("sha256").update(await fs.readFile(file)).digest("hex");
}

export const ReviewCheck = z.object({ id: z.string(), kind: z.enum(["regra", "verificar"]), text: z.string(), ok: z.boolean().nullable(), comment: z.string().optional(), identity: z.boolean().optional() });
export type ReviewCheck = z.infer<typeof ReviewCheck>;
export const ReviewRecord = z.object({
  sha256: z.string(),
  file: z.string(),
  verdict: z.enum(["pass", "fail"]),
  checks: z.array(ReviewCheck).default([]),
  notes: z.string().default(""),
  /** Motivos da reprovação (itens ok=false + notas). */
  failReasons: z.array(z.string()).default([]),
  entities: z.array(z.string()).default([]),
  sheetPath: z.string().optional(),
  reviewedAt: z.string(),
});
export type ReviewRecord = z.infer<typeof ReviewRecord>;

/** Regras de aprovação (pura): todos os itens respondidos e ok, nota descritiva. Devolve os problemas ([] = pode aprovar). */
export function approvalProblems(checks: ReviewCheck[], notes: string): string[] {
  const p: string[] = [];
  const unanswered = checks.filter((c) => c.ok === null);
  if (unanswered.length) p.push(`itens sem resposta: ${unanswered.map((c) => c.id).join(", ")}`);
  const bad = checks.filter((c) => c.ok === false);
  if (bad.length) p.push(`itens reprovados: ${bad.map((c) => `${c.id} (${c.kind})`).join(", ")}`);
  const noComment = checks.filter((c) => c.identity && c.ok === true && (c.comment ?? "").trim().length < IDENTITY_MIN_COMMENT);
  if (noComment.length) p.push(`itens de IDENTIDADE exigem comentário (>= ${IDENTITY_MIN_COMMENT} caracteres) com o que foi comparado com a folha: ${noComment.map((c) => c.id).join(", ")}`);
  if (!checks.length) p.push("checklist vazia");
  if (notes.trim().length < MIN_NOTE_CHARS) p.push(`nota obrigatória (>= ${MIN_NOTE_CHARS} caracteres) descrevendo o que foi visto no quadro`);
  return p;
}

// ---------------------------------------------------------------- localização dos registros
async function exists(f: string) { return fs.stat(f).then(() => true, () => false); }

/** Pastas review/ candidatas: FLOW_REVIEW_DIR, ancestrais do arquivo com cast.json, e todos os projetos em PROJECTS_ROOT. */
export async function reviewDirsFor(file: string, projectsRoot = PROJECTS()): Promise<string[]> {
  const dirs: string[] = [];
  if (process.env.FLOW_REVIEW_DIR) dirs.push(path.resolve(process.env.FLOW_REVIEW_DIR));
  let d = path.dirname(path.resolve(file));
  for (let i = 0; i < 8; i++) {
    if (await exists(path.join(d, "cast.json"))) dirs.push(reviewDir(d));
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  try {
    for (const e of await fs.readdir(projectsRoot, { withFileTypes: true })) if (e.isDirectory()) dirs.push(reviewDir(path.join(projectsRoot, e.name)));
  } catch { /* sem pasta */ }
  return [...new Set(dirs)];
}

export async function readReview(sha: string, dirs: string[]): Promise<ReviewRecord | null> {
  for (const d of dirs) {
    try { return ReviewRecord.parse(JSON.parse(await fs.readFile(path.join(d, `${sha}.json`), "utf8"))); } catch { /* próximo */ }
  }
  return null;
}

export interface FrameReviewStatus { file: string; ok: boolean; reason?: string; sha256?: string }

/** Situação do gate para um arquivo (não lança). */
export async function checkFrameReview(file: string, projectsRoot = PROJECTS()): Promise<FrameReviewStatus> {
  if (!(await exists(file))) return { file, ok: false, reason: "arquivo não encontrado" };
  const sha = await sha256File(file);
  const rec = await readReview(sha, await reviewDirsFor(file, projectsRoot));
  if (!rec) return { file, sha256: sha, ok: false, reason: "SEM REVISÃO registrada para este conteúdo (sha256 atual; imagem alterada invalida a aprovação antiga). Rode frame_review_prepare, olhe a folha e grave com frame_review_record" };
  if (rec.verdict !== "pass") return { file, sha256: sha, ok: false, reason: `REPROVADO em ${rec.reviewedAt}: ${rec.failReasons.join(" | ") || rec.notes || "(sem motivo)"}` };
  if (rec.sha256 !== sha) return { file, sha256: sha, ok: false, reason: "registro de revisão não corresponde ao sha256 do arquivo" };
  const problems = approvalProblems(rec.checks, rec.notes);
  if (problems.length) return { file, sha256: sha, ok: false, reason: `registro 'pass' inválido (${problems.join("; ")})` };
  return { file, sha256: sha, ok: true };
}

/**
 * Gate de IDENTIDADE (clip_generate): o quadro precisa ter revisão 'pass' COM os itens de identidade de cada personagem
 * (presença com rosto visível + rosto confere com a folha) e o item de terceiros, todos ok=true. Registro antigo sem esses itens não vale.
 */
export async function checkFrameIdentity(file: string, characterIds: string[], projectsRoot = PROJECTS()): Promise<FrameReviewStatus> {
  const st = await checkFrameReview(file, projectsRoot);
  if (!st.ok || !characterIds.length) return st;
  const rec = await readReview(st.sha256!, await reviewDirsFor(file, projectsRoot));
  const need = [...characterIds.flatMap(identityIds), "frame-terceiros"];
  const missing = need.filter((id) => !rec?.checks.some((c) => c.id === id && c.identity && c.ok === true));
  if (missing.length) return { file, sha256: st.sha256, ok: false, reason: `SEM REVISÃO DE IDENTIDADE 'pass' (itens ausentes/reprovados: ${missing.join(", ")}). Refaça frame_review_prepare + frame_review_record com a checklist atual` };
  return st;
}

/** Imagens que o usuário forneceu (assets do cast) ou âncoras já APROVADAS pelo fluxo próprio: referências confiáveis, fora do gate de quadros. */
export async function isTrustedReference(file: string, projectsRoot = PROJECTS()): Promise<boolean> {
  const abs = path.resolve(file);
  let names: string[] = [];
  try { names = (await fs.readdir(projectsRoot, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return false; }
  for (const n of names) {
    const cast: Cast | null = await readCast(path.join(projectsRoot, n)).catch(() => null);
    for (const e of cast?.entities ?? []) {
      if (e.assets.some((a) => path.resolve(a.path) === abs)) return true;
      if (e.anchors.some((a) => a.status === "approved" && path.resolve(a.path) === abs)) return true;
    }
  }
  return false;
}

export interface GateItem { path: string; role: "first" | "last" | "reference" | "upload" }

/**
 * Barra (ReviewGateError) se algum arquivo não tiver aprovação 'pass' válida. first/last/upload: sempre exigem.
 * reference: dispensa só fotos do cast e âncoras aprovadas. Override explícito: FLOW_SKIP_FRAME_REVIEW=1 (grava aviso em
 * .flow-state/review-overrides.log e no stderr). dryRun também passa por aqui (anexar ao composer = subir a imagem).
 */
export async function assertFramesReviewed(items: GateItem[], o: { projectsRoot?: string; env?: NodeJS.ProcessEnv; logFile?: string } = {}): Promise<void> {
  const root = o.projectsRoot ?? PROJECTS();
  const failures: string[] = [];
  for (const it of items) {
    if (it.role === "reference" && (await isTrustedReference(it.path, root))) continue;
    const st = await checkFrameReview(it.path, root);
    if (!st.ok) failures.push(`${it.role}: ${it.path} -> ${st.reason}`);
  }
  if (!failures.length) return;
  if ((o.env ?? process.env).FLOW_SKIP_FRAME_REVIEW === "1") {
    const msg = `${new Date().toISOString()} FLOW_SKIP_FRAME_REVIEW=1: gate de revisão IGNORADO para ${failures.length} arquivo(s):\n  ${failures.join("\n  ")}\n`;
    console.error(`[AVISO] ${msg}`);
    const lf = o.logFile ?? path.join(STATE(), "review-overrides.log");
    await fs.mkdir(path.dirname(lf), { recursive: true });
    await fs.appendFile(lf, msg, "utf8");
    return;
  }
  throw new ReviewGateError(`Gate de revisão de quadros: nada foi enviado ao Flow. ${failures.join(" || ")}`);
}

// ---------------------------------------------------------------- preparação e registro
/** Checklist de um quadro: itens do cast (incl. anatomia/regras de personagem) + itens do quadro. Ids determinísticos. */
export function buildFrameChecklist(cast: Cast, entityIds?: string[]): ChecklistItem[] {
  const ents = cast.entities.filter((e) => (entityIds?.length ? entityIds.includes(e.id) : e.type === "character"));
  const items = ents.flatMap((e) => buildChecklist(e, {}));
  items.push(...buildIdentityItems(ents, "frame"));
  items.push({ id: "frame-1", kind: "regra", text: "NÃO PODE QUEBRAR: nenhum membro extra, fundido ou cortado; personagem(ns) inteiro(s) no quadro, sem texto/legenda/marca." });
  items.push({ id: "frame-2", kind: "verificar", text: "Pose e posição coerentes com a ação do beat e com o quadro vizinho (início/fim); estilo e cenário iguais." });
  return items;
}

export interface FrameReviewPrep {
  file: string; sha256: string; sheetPath: string; layout: string;
  checklist: ChecklistItem[]; reviewStatus: FrameReviewStatus; proximo: string;
  /** Personagens SEM folha/âncora/foto em disco: a identidade não pode ser conferida (cadastre a folha antes). */
  semReferencia: string[];
}

export async function prepareFrameReview(projectDir: string, file: string, entityIds?: string[]): Promise<FrameReviewPrep> {
  const cast = await readCast(projectDir);
  if (!cast) throw new Error(`Projeto sem cast.json em ${projectDir}.`);
  const abs = path.resolve(file);
  if (!(await exists(abs))) throw new Error(`Arquivo não encontrado: ${file}`);
  for (const id of entityIds ?? []) if (!cast.entities.some((e) => e.id === id)) throw new Error(`Entidade "${id}" não existe.`);
  const sha = await sha256File(abs);
  const ents = cast.entities.filter((e) => (entityIds?.length ? entityIds.includes(e.id) : e.type === "character"));
  const anchors: string[] = [];
  const semReferencia: string[] = [];
  for (const e of ents) {
    const ok = e.anchors.filter((x) => x.status === "approved");
    const cands = [...ok.filter((a) => a.kind === "sheet").slice(-1), ...ok.slice(-1), ...e.assets.slice(0, 1)];
    let found: string | undefined;
    for (const c of cands) if (await exists(c.path)) { found = c.path; break; }
    if (found) anchors.push(found); else if (e.type === "character") semReferencia.push(e.id);
  }
  const size = await probeImageSize(abs);
  const landscape = !size || size.width >= size.height;
  // UMA linha: folha(s) de referência dos personagens AO LADO do quadro (comparação lado a lado)
  const rows = [[...anchors.slice(0, 3), abs]];
  const outDir = reviewDir(projectDir);
  await fs.mkdir(outDir, { recursive: true });
  const sheetPath = path.join(outDir, `${sha}.contact.png`);
  await contactSheet(rows, sheetPath, landscape ? 640 : 400, landscape ? 400 : 640);
  return {
    file: abs, sha256: sha, sheetPath,
    layout: anchors.length ? `Uma linha: ${anchors.slice(0, 3).length} folha(s)/âncora(s) de referência dos personagens (esquerda) + o quadro a revisar (ÚLTIMA célula, à direita). Compare lado a lado.` : "Uma célula = o quadro a revisar (SEM folha/âncora de referência para comparar identidade).",
    checklist: buildFrameChecklist(cast, entityIds), reviewStatus: await checkFrameReview(abs),
    semReferencia,
    proximo: "Abra a folha (Read em sheetPath) e o próprio arquivo; responda TODOS os itens da checklist (ok true/false, comment se preciso) e grave com frame_review_record. Sem 'pass' o driver recusa o upload.",
  };
}

export interface RecordFrameInput {
  file: string; verdict: "pass" | "fail"; notes: string;
  /** Resposta item a item (ids da checklist de frame_review_prepare). */
  checks: Array<{ id: string; ok: boolean; comment?: string }>;
  entities?: string[];
}

export interface RecordFrameResult { file: string; record: ReviewRecord; keyframeUpdated?: { id: string; approved: boolean } }

export async function recordFrameReview(projectDir: string, v: RecordFrameInput, now = new Date()): Promise<RecordFrameResult> {
  const cast = await readCast(projectDir);
  if (!cast) throw new Error(`Projeto sem cast.json em ${projectDir}.`);
  const abs = path.resolve(v.file);
  if (!(await exists(abs))) throw new Error(`Arquivo não encontrado: ${v.file}`);
  const sha = await sha256File(abs);
  const list = buildFrameChecklist(cast, v.entities);
  const answers = new Map(v.checks.map((c) => [c.id, c]));
  for (const id of answers.keys()) if (!list.some((i) => i.id === id)) throw new Error(`Item "${id}" não existe na checklist (ids válidos: ${list.map((i) => i.id).join(", ")}).`);
  const checks: ReviewCheck[] = list.map((i) => ({ id: i.id, kind: i.kind, text: i.text, ok: answers.get(i.id)?.ok ?? null, comment: answers.get(i.id)?.comment, identity: i.identity }));
  const notes = v.notes.trim();
  let failReasons: string[] = [];
  if (v.verdict === "pass") {
    const problems = approvalProblems(checks, notes);
    if (problems.length) throw new Error(`Aprovação recusada: ${problems.join("; ")}.`);
  } else {
    failReasons = [...checks.filter((c) => c.ok === false).map((c) => `${c.id}: ${c.text}${c.comment ? ` (${c.comment})` : ""}`), ...(notes ? [notes] : [])];
    if (!failReasons.length) throw new Error("Reprovação exige motivo: marque ao menos um item ok=false e/ou escreva notes.");
  }
  const record = ReviewRecord.parse({
    sha256: sha, file: abs, verdict: v.verdict, checks, notes, failReasons,
    entities: v.entities ?? cast.entities.filter((e) => e.type === "character").map((e) => e.id),
    sheetPath: path.join(reviewDir(projectDir), `${sha}.contact.png`), reviewedAt: now.toISOString(),
  });
  const out = path.join(reviewDir(projectDir), `${sha}.json`);
  await fs.mkdir(reviewDir(projectDir), { recursive: true });
  await fs.writeFile(out, JSON.stringify(record, null, 2), "utf8");
  // Fecha a lacuna: o veredito também marca keyframe.approved no story.json (antes era edição manual).
  let keyframeUpdated: RecordFrameResult["keyframeUpdated"];
  const story = await readStory(projectDir).catch(() => null);
  const kf = story?.keyframes.find((k) => k.imagePath && path.resolve(projectDir, k.imagePath) === abs);
  if (story && kf) {
    kf.approved = v.verdict === "pass";
    await writeStory(projectDir, story);
    keyframeUpdated = { id: kf.id, approved: kf.approved };
  }
  return { file: out, record, keyframeUpdated };
}
