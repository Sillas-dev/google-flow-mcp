import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Beat, Cast, Entity } from "./schemas.js";

/**
 * Anatomia do cast + lint de prompts. Função: impedir que um personagem bípede/antropomórfico vire quadrúpede
 * (verbos de corrida lateral + "sheep" geram quatro apoios no modelo). Macete: o lint ignora termos NEGADOS
 * ("never on all fours") — senão a própria cláusula de anatomia injetada no prompt se bloquearia.
 */

/** Personagem bípede: `notes.anatomy` fala de bípede/em pé/duas pernas, ou a descrição diz anthropomorphic/bipedal. */
export function isBipedal(e: Entity): boolean {
  if (e.type !== "character") return false;
  return /biped|upright|two legs|duas pernas|b[íi]pede/i.test(e.notes.anatomy ?? "") || /anthropomorphic|bipedal|antropom[óo]rf/i.test(e.description);
}

/** Cláusula negativa derivada da anatomia (só para bípedes). */
export function negativeClause(e: Entity): string {
  return isBipedal(e) ? `${e.name}: not a quadruped, never on all fours, no four-legged gait, no front hooves or forelegs (hands instead), exactly two legs and two arms.` : "";
}

/** Bloco de anatomia + regras de estilo do personagem, repetido no INÍCIO e no FIM do prompt (o modelo perde texto longo). */
export function anatomyBlock(e: Entity): string {
  if (e.type !== "character") return "";
  const a = (e.notes.anatomy ?? "").trim();
  const r = (e.notes.styleRules ?? "").trim();
  if (!a && !r) return "";
  return [a && `${e.name} anatomy: ${a.replace(/\.$/, "")}.`, r && `${e.name} rules: ${r.replace(/\.$/, "")}.`].filter(Boolean).join(" ");
}

// ---------------------------------------------------------------- lint
export type LintSeverity = "warn" | "block";
export interface LintTerm {
  /** Regex (string, flags "i"). */
  pattern: string;
  severity: LintSeverity;
  why: string;
  /** Se verdadeiro, só dispara quando a MESMA frase não traz qualificador bípede (upright/two legs/human/biped). */
  unlessQualified?: boolean;
}
export interface LintIssue { term: string; match: string; severity: LintSeverity; why: string }
export interface LintResult { issues: LintIssue[]; blocked: boolean }

export const DEFAULT_QUADRUPED_TERMS: LintTerm[] = [
  { pattern: String.raw`\bon all fours\b`, severity: "block", why: "quatro apoios" },
  { pattern: String.raw`\ball (four|4) (limbs|legs|paws|hooves|feet)\b`, severity: "block", why: "verbo de quadrúpede (todas as 4 patas)" },
  { pattern: String.raw`\bgallop\w*`, severity: "block", why: "galope é marcha de quadrúpede" },
  { pattern: String.raw`\bcanter\w*`, severity: "block", why: "marcha de quadrúpede" },
  { pattern: String.raw`\bquadruped\w*|\bfour[- ]legged\b`, severity: "block", why: "quadrúpede" },
  { pattern: String.raw`\bsnout and leading leg\b`, severity: "block", why: "foco em focinho/pata dianteira (postura de quadrúpede)" },
  { pattern: String.raw`\b(fore|front) ?(legs?|hooves|paws)\b`, severity: "block", why: "patas dianteiras (o personagem tem braços e mãos)" },
  { pattern: String.raw`\bsheep (is |are |was )?(running|sprinting|dashing|bounding|racing|galloping)\b`, severity: "block", why: "\"sheep running\" sem qualificador gera quadrúpede; diga \"upright bipedal sheep runs on two legs like a human sprinter\"", unlessQualified: true },
  { pattern: String.raw`\b(sprint|sprints|sprinting|bounding|bounds|trot|trots|trotting)\b`, severity: "warn", why: "verbo de corrida lateral tende a quadrúpede; prefira \"runs upright on two legs, arms pumping\"", unlessQualified: true },
  { pattern: String.raw`\b(leading leg|snout|paws?)\b`, severity: "warn", why: "vocabulário de animal em quatro patas; use mãos/braços/pernas" },
];

const QUALIFIER = /biped|upright|two legs|on two|human|two-legged|duas pernas/i;
const NEGATION = /\b(not|never|no|nor|without|avoid|nunca|sem|n[ãa]o)\b[^.;]{0,30}$/i;

export function lintPrompt(text: string, terms: LintTerm[] = DEFAULT_QUADRUPED_TERMS): LintResult {
  const issues: LintIssue[] = [];
  for (const t of terms) {
    const re = new RegExp(t.pattern, "gi");
    for (const m of text.matchAll(re)) {
      const idx = m.index ?? 0;
      if (NEGATION.test(text.slice(Math.max(0, idx - 40), idx))) continue; // termo negado
      if (t.unlessQualified) {
        const start = Math.max(text.lastIndexOf(".", idx), text.lastIndexOf(";", idx)) + 1;
        const endCand = [text.indexOf(".", idx), text.indexOf(";", idx)].filter((i) => i >= 0);
        const end = endCand.length ? Math.min(...endCand) : text.length;
        if (QUALIFIER.test(text.slice(start, end))) continue;
      }
      issues.push({ term: t.pattern, match: m[0], severity: t.severity, why: t.why });
    }
  }
  return { issues, blocked: issues.some((i) => i.severity === "block") };
}

/** Termos extras/overrides em config/prompt-lint.json ({"terms":[LintTerm...], "replaceDefaults":false}); ausente = padrão. */
export async function loadLintTerms(file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config", "prompt-lint.json")): Promise<LintTerm[]> {
  try {
    const j = JSON.parse(await fs.readFile(file, "utf8"));
    const extra: LintTerm[] = Array.isArray(j.terms) ? j.terms : [];
    return j.replaceDefaults ? extra : [...DEFAULT_QUADRUPED_TERMS, ...extra];
  } catch { return DEFAULT_QUADRUPED_TERMS; }
}

// ---------------------------------------------------------------- identidade do personagem
/**
 * Lint de IDENTIDADE. Função: um personagem cadastrado nunca vira silhueta/costas/rosto oculto/"a man" genérico nem sai de quadro
 * (o modo Frames do Flow só tem identidade pelo quadro inicial + texto). Macete: roda só sobre texto de AUTORIA (ação/câmera/papel/ângulo)
 * ou prompt final; termos negados são ignorados; exceção só com flags explícitas do beat (silhouetteOk/allowOffscreen).
 */
export interface IdentityFlags { allowOffscreen?: boolean; silhouetteOk?: boolean }
const SIL = "silhouette";
export const IDENTITY_TERMS: LintTerm[] = [
  { pattern: String.raw`\bsilhouett\w*|\bsilhueta\w*|\bbacklit figure\b|\bshadow figure\b`, severity: "block", why: "silhueta apaga a identidade do personagem cadastrado (exige rosto visível)" },
  { pattern: String.raw`\bfrom behind\b|\bseen from (the )?(back|behind)\b|\bback (is |turned )?(to|toward|towards) (the )?(camera|viewer)\b|\bback of (his|her|their|the) head\b|\brear view\b|\bback view\b|\bde costas\b|\bcostas para a c[âa]mera\b|\bfrom the rear\b`, severity: "block", why: "personagem de costas: rosto não aparece e a identidade se perde" },
  { pattern: String.raw`\bfaceless\b|\bno (visible )?face\b(?! reflection)|\bwithout (a |his |her )?(visible )?face\b|\bface (is |are )?(not visible|hidden|obscured|out of frame|in shadow)\b|\b(hidden|obscured) face\b|\brosto (n[ãa]o vis[ií]vel|oculto|escondido|fora)\b|\bsem rosto\b`, severity: "block", why: "rosto não visível: o personagem precisa aparecer com rosto visível (frontal ou 3/4)" },
];
export const OFFSCREEN_TERMS: LintTerm[] = [
  { pattern: String.raw`\b(exit|exits|exiting|leave|leaves|leaving|walks? away from)\b[^.;]{0,20}\b(frame|scene|shot|screen)\b|\bwalks? (out of|off) (the )?(frame|screen|shot)\b|\bout of (the )?(frame|shot)\b|\boff-?(screen|camera)\b|\bdisappears?\b|\bvanish\w*|\bsai (do )?quadro\b|\bsai de cena\b|\bfora de quadro\b`, severity: "block", why: "o personagem deve permanecer em quadro durante todo o beat (use allowOffscreen só se o usuário pediu)" },
];
const GENERIC = String.raw`\b(a|an|the|some)\s+(?:(?:young|old|elderly|middle-aged|tall|bearded|male|female|lone|mysterious)\s+)*(man|woman|person|engineer|guy|figure|worker|developer|scientist|doctor)\b|\b(someone|somebody)\b|\b(um|uma) (homem|mulher|pessoa|engenheir[oa])\b`;
const FACE_VISIBLE = /\bfaces?\b[^.;]{0,25}\bvisible\b|\brosto[^.;]{0,20}vis[ií]vel/gi;

const sentences = (t: string) => t.split(/(?<=[.!?;])\s+|\n+/);

/** Lint de identidade num texto, para os personagens `chars`. Devolve também as exceções explícitas que foram usadas. */
export function lintIdentity(text: string, chars: Entity[], flags: IdentityFlags = {}): LintResult & { overrides: string[] } {
  const issues: LintIssue[] = [];
  const overrides: string[] = [];
  if (!chars.length) return { issues, blocked: false, overrides };
  const run = (terms: LintTerm[]) => lintPrompt(text, terms).issues;
  const hidden = run(IDENTITY_TERMS);
  if (flags.silhouetteOk) { if (hidden.length) overrides.push(`silhouetteOk (exceção explícita do usuário): ${hidden.map((h) => `"${h.match}"`).join(", ")}`); }
  else {
    issues.push(...hidden);
    if (hidden.length) for (const m of text.matchAll(FACE_VISIBLE)) {
      const idx = m.index ?? 0;
      if (/\b(not|never|no|n[ãa]o)\b[^.;]{0,15}$/i.test(text.slice(Math.max(0, idx - 20), idx)) || /\bnot\b/i.test(m[0])) continue;
      issues.push({ term: "identity-contradiction", match: m[0], severity: "block", why: `contradição: ${SIL}/de costas/sem rosto pedido junto com rosto visível` });
    }
  }
  const off = run(OFFSCREEN_TERMS);
  if (flags.allowOffscreen) { if (off.length) overrides.push(`allowOffscreen (exceção explícita do usuário): ${off.map((h) => `"${h.match}"`).join(", ")}`); }
  else issues.push(...off);
  // termo genérico no lugar da entidade: bloqueia se a MESMA frase não cita nenhum personagem do cast pelo nome
  const names = chars.map((c) => c.name.toLowerCase()).filter(Boolean);
  for (const sent of sentences(text)) {
    const re = new RegExp(GENERIC, "gi");
    for (const m of sent.matchAll(re)) {
      const idx = m.index ?? 0;
      if (NEGATION.test(sent.slice(Math.max(0, idx - 40), idx))) continue;
      if (/generic$/i.test(sent.slice(Math.max(0, idx - 10), idx).trim())) continue;
      const low = sent.toLowerCase();
      if (names.some((n) => low.includes(n))) continue;
      issues.push({ term: "identity-generic", match: m[0], severity: "block", why: `termo genérico ("${m[0]}") no lugar do personagem cadastrado (${chars.map((c) => c.name).join(", ")}); use o nome/descrição canônica` });
    }
  }
  return { issues, blocked: issues.some((i) => i.severity === "block"), overrides };
}

/** Lint de identidade do BEAT: ação, câmera, cenário, papel e ângulo de cada personagem do cast do beat. */
export function lintBeatIdentity(beat: Pick<Beat, "cast" | "action" | "camera" | "setting" | "allowOffscreen" | "silhouetteOk">, cast: Cast): LintResult & { overrides: string[]; characters: string[] } {
  const chars = beat.cast.map((c) => cast.entities.find((e) => e.id === c.entityId)).filter((e): e is Entity => !!e && e.type === "character");
  const text = [beat.action, beat.camera ?? "", beat.setting ?? "", ...beat.cast.flatMap((c) => [c.role ?? "", c.angle ?? ""])].filter(Boolean).join(". ");
  return { ...lintIdentity(text, chars, beat), characters: chars.map((c) => c.id) };
}

/** Personagens do cast que aparecem no beat. */
export const beatCharacters = (beat: Pick<Beat, "cast">, cast: Cast): Entity[] =>
  beat.cast.map((c) => cast.entities.find((e) => e.id === c.entityId)).filter((e): e is Entity => !!e && e.type === "character");

/** Lint de anatomia (só personagens bípedes) + identidade (todos os personagens dos `entityIds`). Devolve avisos formatados. */
export function lintForCast(prompt: string, cast: Cast, entityIds?: string[], terms?: LintTerm[], flags: IdentityFlags = {}): LintResult & { bipedal: string[]; overrides: string[] } {
  const inScope = cast.entities.filter((e) => !entityIds || entityIds.includes(e.id));
  const bip = inScope.filter((e) => isBipedal(e)).map((e) => e.id);
  const ana = bip.length ? lintPrompt(prompt, terms) : { issues: [], blocked: false };
  const idn = lintIdentity(prompt, inScope.filter((e) => e.type === "character"), flags);
  const issues = [...ana.issues, ...idn.issues];
  return { issues, blocked: issues.some((i) => i.severity === "block"), bipedal: bip, overrides: idn.overrides };
}
export const formatLint = (r: LintResult) => r.issues.map((i) => `${i.severity === "block" ? "BLOQUEIO" : "aviso"} de prompt: "${i.match}" (${i.why})`);
