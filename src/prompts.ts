import type { Beat, Cast, Entity, VideoAspect } from "./schemas.js";
import { resolveScene } from "./references.js";
import { LABEL_TEXT_CLAUSE, NO_TEXT_CLAUSE } from "./driver/selectors.js";
import { anatomyBlock, formatLint, isBipedal, lintIdentity, lintPrompt, negativeClause, type LintTerm } from "./lint.js";

export type PromptKind = "keyframe-start" | "keyframe-end" | "clip";

export interface BuiltPrompt { prompt: string; warnings: string[]; /** true = o texto da ação/câmera induz anatomia errada em personagem bípede; o chamador deve recusar (ou ignorar de forma explícita). */ blocked?: boolean }

/** Cláusula de identidade (sempre que há personagem): o mesmo ator da folha de referência; nada de rostos/reflexos de terceiros. */
export const identityClause = (name: string) => `${name} must be the exact same person as the reference sheet: same face, beard, hairstyle, skin tone, build, outfit; not a generic person; no other faces or face reflections of unknown people.`;
/** Presença em quadro: rosto visível no primeiro e no último quadro e em quadro durante todo o beat (salvo exceções explícitas). */
export const presenceClause = (name: string, o: { offscreen?: boolean; silhouette?: boolean }) =>
  `${name} stays in frame${o.offscreen ? " (may leave frame only as the script explicitly requires)" : " for the whole shot"}${o.silhouette ? "" : ", face clearly visible (frontal or three-quarter view) in the first frame and in the final frame"}.`;

export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
export const dot = (s: string) => { const t = oneLine(s); return !t ? "" : /[.!?]$/.test(t) ? t : `${t}.`; };

export function describeEntity(e: Entity, extra: string[], warnings: string[]): string {
  if (!e.description.trim()) warnings.push(`entidade "${e.id}" sem descrição canônica`);
  return dot(`${e.name} (${e.type}${extra.length ? `, ${extra.join(", ")}` : ""}): ${e.description}${e.notes.wardrobe ? ` Wardrobe: ${e.notes.wardrobe}` : ""}${e.type === "character" && e.notes.anatomy?.trim() ? ` Anatomy: ${e.notes.anatomy.trim()}` : ""}`);
}

/** Enquadramento no aspecto do VÍDEO (keyframes gerados já em 16:9/9:16 evitam o corte da âncora 3:4 pelo Flow). */
export function framingClause(aspect: VideoAspect | undefined, kind: PromptKind): string {
  if (!aspect) return "";
  const shape = aspect === "9:16" ? "vertical 9:16 portrait" : "horizontal 16:9 widescreen";
  return kind === "clip" ? `Framing: ${shape} video, subject fully inside the frame with safe margins.` : `Composition: ${shape} frame, subject fully inside the frame with safe margins, full-bleed background.`;
}

/**
 * Monta o prompt (UMA linha, para o ProseMirror) de keyframe/clipe: descrições canônicas de TODAS as entidades em cena,
 * uma ação, câmera, continuidade e cláusula "no text".
 */
export function buildPrompt(beat: Pick<Beat, "cast" | "location" | "props" | "style" | "camera" | "action" | "setting"> & Partial<Pick<Beat, "allowOffscreen" | "silhouetteOk">>, cast: Cast, kind: PromptKind, opts: { aspect?: VideoAspect; lintTerms?: LintTerm[] } = {}): BuiltPrompt {
  const scene = resolveScene(beat, cast);
  const warnings = [...scene.problems];
  const parts: string[] = [];
  // Anatomia + regras do personagem no INÍCIO (e de novo no fim): o modelo perde texto longo.
  const blocks = scene.characters.map((c) => anatomyBlock(c.entity)).filter(Boolean);
  if (blocks.length) parts.push(`MANDATORY ANATOMY AND RULES (hold in every frame): ${blocks.join(" ")}`);
  if (scene.style) parts.push(dot(`Style: ${scene.style.description}${scene.style.notes.styleRules ? ` ${scene.style.notes.styleRules}` : ""}`));
  for (const c of scene.characters) parts.push(describeEntity(c.entity, c.role ? [c.role] : [], warnings));
  const chars = scene.characters.filter((c) => c.entity.type === "character");
  for (const c of chars) { parts.push(identityClause(c.entity.name)); parts.push(presenceClause(c.entity.name, { offscreen: beat.allowOffscreen, silhouette: beat.silhouetteOk })); }
  if (scene.location) parts.push(describeEntity(scene.location, [], warnings));
  else if (beat.setting.trim()) parts.push(dot(`Setting: ${beat.setting}`));
  for (const p of scene.props) parts.push(describeEntity(p, [], warnings));
  if (!scene.characters.length) warnings.push("beat sem personagens em cena");
  const action = oneLine(beat.action);
  if (!action) warnings.push("beat sem ação");
  const frame = kind === "keyframe-start" ? "Still frame at the START of this action" : kind === "keyframe-end" ? "Still frame at the END of this action" : "Action";
  parts.push(dot(`${frame}: ${action}`));
  if (beat.camera?.trim()) parts.push(dot(`Camera: ${beat.camera}`));
  parts.push(framingClause(opts.aspect, kind));
  // "every character's face clearly visible" sempre que há personagem cadastrado (exceto silhouetteOk explícito); nunca "silhouette".
  const faceVisible = chars.length > 0 && !beat.silhouetteOk && !/no people/i.test(beat.action);
  const faceTail = faceVisible ? (kind === "clip" ? " every character's face clearly visible in the final frame." : " every character's face clearly visible.") : "";
  parts.push(kind === "clip"
    ? `Continuity: same setting, lighting and wardrobe throughout the whole shot;${faceTail || ""}`.replace(/;$/, ".")
    : `Continuity: same setting, lighting and wardrobe as the neighbouring frames;${faceTail || ""}`.replace(/;$/, "."));
  // Rótulos pedidos (texto entre aspas na ação/câmera): não mandar "no text"; só proibir legenda e marca d'água.
  const wantsLabels = /["“][^"”]{2,}["”]/.test(`${beat.action} ${beat.camera ?? ""}`);
  parts.push(`${wantsLabels ? LABEL_TEXT_CLAUSE : NO_TEXT_CLAUSE}.`);
  if (blocks.length) parts.push(`REMINDER (anatomy and rules): ${blocks.join(" ")}`);
  if (chars.length) parts.push(`REMINDER (identity): ${chars.map((c) => identityClause(c.entity.name)).join(" ")}`);
  const neg = scene.characters.map((c) => negativeClause(c.entity)).filter(Boolean);
  if (neg.length) parts.push(`Negative constraints: ${neg.join(" ")}`);
  let blocked = false;
  if (scene.characters.some((c) => isBipedal(c.entity))) {
    const r = lintPrompt(`${action}. ${beat.camera ?? ""}`, opts.lintTerms);
    warnings.push(...formatLint(r));
    blocked = r.blocked;
  }
  if (chars.length) {
    // identidade: só sobre o texto de AUTORIA (ação, câmera, papel, ângulo), nunca sobre as cláusulas injetadas
    const authored = [beat.action, beat.camera ?? "", beat.setting ?? "", ...beat.cast.flatMap((c) => [c.role ?? "", c.angle ?? ""])].filter(Boolean).join(". ");
    const ir = lintIdentity(authored, chars.map((c) => c.entity), beat);
    warnings.push(...formatLint(ir), ...ir.overrides.map((o) => `EXCEÇÃO REGISTRADA: ${o}`));
    blocked = blocked || ir.blocked;
  }
  return { prompt: oneLine(parts.filter(Boolean).join(" ")), warnings, blocked };
}

/** Qual beat/momento um keyframe representa: K(i) = início do beat i; o último K = fim do último beat. */
export function keyframeMoment(beats: Beat[], keyframeId: string): { beat: Beat; kind: "keyframe-start" | "keyframe-end" } | null {
  const m = /^K(\d+)$/.exec(keyframeId);
  if (!m) return null;
  const i = Number(m[1]);
  const start = beats.find((b) => b.index === i);
  if (start) return { beat: start, kind: "keyframe-start" };
  const prev = beats.find((b) => b.index === i - 1);
  return prev ? { beat: prev, kind: "keyframe-end" } : null;
}
