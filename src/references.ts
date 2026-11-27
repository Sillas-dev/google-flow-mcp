import { angleDistance, angleFromCamera, normalizeAngle, type Angle } from "./angles.js";
import type { Beat, Cast, Entity } from "./schemas.js";

/** Limite de imagens de referência por geração (Flow: 3). Configurável via FLOW_MAX_REFS. */
export const DEFAULT_MAX_REFS = 3;
export const maxReferences = (): number => {
  const n = Number(process.env.FLOW_MAX_REFS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_REFS;
};

export interface SceneChar { entity: Entity; role: string; angle?: Angle }
export interface Scene {
  characters: SceneChar[];
  location?: Entity;
  props: Entity[];
  style?: Entity;
  /** Ids referenciados no beat que não existem / têm tipo errado. */
  problems: string[];
}

/** Resolve os ids do beat contra o cast. Estilo: beat.style ou a única entidade style do projeto. */
export function resolveScene(beat: Pick<Beat, "cast" | "location" | "props" | "style" | "camera">, cast: Cast): Scene {
  const byId = new Map(cast.entities.map((e) => [e.id, e]));
  const problems: string[] = [];
  const get = (id: string, type: Entity["type"]) => {
    const e = byId.get(id);
    if (!e) { problems.push(`entidade "${id}" não existe no cast`); return undefined; }
    if (e.type !== type) { problems.push(`entidade "${id}" é ${e.type}, esperado ${type}`); return undefined; }
    return e;
  };
  const camAngle = angleFromCamera(beat.camera);
  const characters: SceneChar[] = [];
  for (const c of beat.cast) {
    const e = get(c.entityId, "character");
    if (e) characters.push({ entity: e, role: c.role, angle: normalizeAngle(c.angle) ?? camAngle });
  }
  const location = beat.location ? get(beat.location, "location") : undefined;
  const props = beat.props.map((id) => get(id, "prop")).filter((e): e is Entity => !!e);
  let style = beat.style ? get(beat.style, "style") : undefined;
  if (!beat.style) {
    const styles = cast.entities.filter((e) => e.type === "style");
    if (styles.length === 1) style = styles[0];
  }
  return { characters, location, props, style, problems };
}

export interface RefPick { entityId: string; path: string; source: "anchor" | "asset"; angle?: string; width?: number; height?: number }
export interface RefSelection {
  /** Imagens a anexar (<= max). Vazio quando policy = "keyframes". */
  references: RefPick[];
  /** Entidades em cena sem imagem anexada: o prompt carrega só a descrição textual. */
  textOnly: Array<{ entityId: string; reason: string }>;
  policy: "references" | "keyframes";
  note: string;
}

/** Lado maior (px) a partir de width/height opcionais; 0 = desconhecido. */
export const maxSide = (x: { width?: number; height?: number }): number => Math.max(x.width ?? 0, x.height ?? 0);
/** Âncora aprovada com lado maior >= HIRES_PX (ou de resolução desconhecida) passa na frente de qualquer foto. */
export const HIRES_PX = 1024;

/**
 * Candidatas de imagem de uma entidade, melhor primeiro.
 * tier 0 = âncora aprovada de alta resolução (>= HIRES_PX, ou sem dimensão registrada); tier 1 = fotos de entrada e âncoras aprovadas pequenas.
 * Dentro do tier: ângulo mais próximo de `want`, depois maior resolução. Âncora pendente/rejeitada nunca entra.
 */
export function rankImages(e: Entity, want?: Angle): RefPick[] {
  const anchors = e.anchors.filter((a) => a.status === "approved").map((a) => ({
    pick: { entityId: e.id, path: a.path, source: "anchor" as const, angle: normalizeAngle(a.angle) ?? (a.kind === "sheet" ? "sheet" : undefined), width: a.width, height: a.height },
    tier: maxSide(a) === 0 || maxSide(a) >= HIRES_PX ? 0 : 1,
  }));
  const assets = e.assets.map((a) => ({
    pick: { entityId: e.id, path: a.path, source: "asset" as const, angle: normalizeAngle(a.angle ?? a.label), width: a.width, height: a.height },
    tier: 1,
  }));
  return [...anchors, ...assets]
    .map((x) => ({ ...x, d: angleDistance(want, x.pick.angle as Angle | undefined) }))
    // tier (âncora aprovada de alta resolução) manda primeiro; depois o ângulo; depois a resolução
    .sort((a, b) => a.tier - b.tier || a.d - b.d || maxSide(b.pick) - maxSide(a.pick))
    .map((x) => x.pick);
}

export interface SelectOpts {
  max?: number;
  /**
   * "references" (keyframes de imagem ou clipe com ingredients) anexa imagens.
   * "keyframes": clipe com first/last frame — o composer do Flow não aceita ingredients junto de frames,
   * então as entidades vêm dos keyframes (gerados com referências) e nenhuma imagem extra é anexada.
   */
  mode?: "references" | "keyframes";
}

/**
 * Seleciona até `max` imagens: 1) personagens em cena (na ordem do beat), 2) local, 3) props, 4) estilo.
 * Primeira passada: 1 imagem por entidade até encher; sobrando vaga, 2ª imagem (outro ângulo) para personagens.
 */
export function selectReferences(beat: Pick<Beat, "cast" | "location" | "props" | "style" | "camera">, cast: Cast, opts: SelectOpts = {}): RefSelection {
  const max = opts.max ?? maxReferences();
  const scene = resolveScene(beat, cast);
  const ordered: Array<{ e: Entity; want?: Angle; isChar: boolean }> = [
    ...scene.characters.map((c) => ({ e: c.entity, want: c.angle, isChar: true })),
    ...(scene.location ? [{ e: scene.location, isChar: false }] : []),
    ...scene.props.map((e) => ({ e, isChar: false })),
    ...(scene.style ? [{ e: scene.style, isChar: false }] : []),
  ];
  const all = ordered.map((o) => o.e.id);

  if (opts.mode === "keyframes") {
    return {
      references: [], policy: "keyframes",
      textOnly: all.map((entityId) => ({ entityId, reason: "vem dos keyframes first/last (sem ingredients junto de frames)" })),
      note: "Clipe com first/last frame: nenhuma imagem extra; a identidade vem dos keyframes gerados com referências.",
    };
  }

  const picks: RefPick[] = [];
  const used = new Set<string>();
  const add = (p: RefPick | undefined) => {
    if (!p || picks.length >= max || used.has(p.path)) return false;
    picks.push(p); used.add(p.path); return true;
  };
  const ranked = ordered.map((o) => rankImages(o.e, o.want));
  ranked.forEach((r) => add(r[0]));
  // 2ª passada: vagas restantes -> segunda imagem de personagens (ângulo diferente), na ordem de prioridade
  ordered.forEach((o, i) => { if (o.isChar) for (const p of ranked[i].slice(1)) { if (picks.length >= max) break; if (p.angle && picks.some((x) => x.entityId === o.e.id && x.angle === p.angle)) continue; if (add(p)) break; } });

  const withImage = new Set(picks.map((p) => p.entityId));
  const textOnly = ordered.filter((o) => !withImage.has(o.e.id)).map((o) => ({
    entityId: o.e.id,
    reason: ranked[ordered.indexOf(o)].length ? `limite de ${max} referências` : "sem imagem (âncora aprovada ou foto)",
  }));
  return {
    references: picks, textOnly, policy: "references",
    note: scene.problems.length ? `Atenção: ${scene.problems.join("; ")}` : `${picks.length}/${max} referências.`,
  };
}
