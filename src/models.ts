import type { ModelId, VideoSettings } from "./schemas.js";

/** Controle de duração do modelo na UI do Flow (VERIFIED pt 2026-11-26). */
export type DurationRule =
  | { kind: "range"; min: number; max: number; step: number } // Omni 1.2: slider
  | { kind: "set"; values: number[] } // Omni 1.1: radios
  | { kind: "fixed" }; // Veo: sem controle; duração fixa/desconhecida (exige leitura da cotação)

export interface ModelSpec {
  id: ModelId;
  /** Nome no menu "Selecionar família de modelos" (pt). */
  uiName: string;
  family: "omni" | "veo";
  duration: DurationRule;
  /** Resoluções selecionáveis; `fixed` = sem controle (valor único ou desconhecido). */
  resolutions: string[] | "fixed";
  fixedResolution?: string;
  /** ISO date (YYYY-MM-DD): "Disponível até 5 de dez." */
  availableUntil?: string;
}

const UNTIL = "2026-12-05";
export const MODELS: Record<ModelId, ModelSpec> = {
  "omni-1.2-flash": { id: "omni-1.2-flash", uiName: "Omni 1.2 Flash", family: "omni", duration: { kind: "range", min: 3, max: 15, step: 1 }, resolutions: ["360p", "720p"] },
  "omni-1.1-flash": { id: "omni-1.1-flash", uiName: "Omni 1.1 Flash", family: "omni", duration: { kind: "set", values: [4, 6, 8, 10] }, resolutions: ["720p"], fixedResolution: "720p", availableUntil: UNTIL },
  "veo-3.1-lite": { id: "veo-3.1-lite", uiName: "Veo 3.1 - Lite", family: "veo", duration: { kind: "fixed" }, resolutions: "fixed" },
  "veo-3.1-fast": { id: "veo-3.1-fast", uiName: "Veo 3.1 - Fast", family: "veo", duration: { kind: "fixed" }, resolutions: "fixed", availableUntil: UNTIL },
  "veo-3.1-quality": { id: "veo-3.1-quality", uiName: "Veo 3.1 - Quality", family: "veo", duration: { kind: "fixed" }, resolutions: "fixed", availableUntil: UNTIL },
};

export const VIDEO_ASPECTS = ["16:9", "9:16"] as const;
export const isVeo = (m: ModelId) => MODELS[m].family === "veo";
export const hasFixedDuration = (m: ModelId) => MODELS[m].duration.kind === "fixed";

/** Durações aceitas pelo modelo (vazio = fixa/desconhecida). */
export function allowedDurations(m: ModelId): number[] {
  const d = MODELS[m].duration;
  if (d.kind === "set") return d.values;
  if (d.kind === "range") { const out: number[] = []; for (let s = d.min; s <= d.max; s += d.step) out.push(s); return out; }
  return [];
}

/** Valida UMA duração contra o modelo. Devolve mensagem de erro ou null. */
export function validateDuration(m: ModelId, sec: number): string | null {
  const d = MODELS[m].duration;
  if (d.kind === "fixed") return null; // duração não controlável; o aviso é dado em validateSettings
  if (!Number.isInteger(sec)) return `${MODELS[m].uiName}: duração ${sec}s deve ser inteira.`;
  if (d.kind === "range") return sec < d.min || sec > d.max || (sec - d.min) % d.step ? `${MODELS[m].uiName}: duração ${sec}s fora de ${d.min}–${d.max}s (passo ${d.step}).` : null;
  return d.values.includes(sec) ? null : `${MODELS[m].uiName}: duração ${sec}s inválida (aceita ${d.values.join("/")}s).`;
}

/** Divide a duração total em clipes: n = ceil(target/clip); o último leva o resto (pode ser menor). Puro. */
export function splitDurations(targetSec: number, clipSec: number): number[] {
  if (!(targetSec > 0) || !(clipSec > 0)) return [];
  const n = Math.ceil(targetSec / clipSec - 1e-9);
  const out = Array.from({ length: n }, () => clipSec);
  out[n - 1] = Math.round((targetSec - clipSec * (n - 1)) * 1000) / 1000;
  return out;
}

export interface Validation { errors: string[]; warnings: string[] }

const DAY = 86_400_000;
const daysUntil = (iso: string, now: Date) => Math.ceil((Date.parse(`${iso}T23:59:59Z`) - now.getTime()) / DAY);

/** Valida as settings contra o catálogo. errors bloqueiam; warnings informam. */
export function validateSettings(s: VideoSettings, now = new Date()): Validation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const m = MODELS[s.model];
  if (!(VIDEO_ASPECTS as readonly string[]).includes(s.aspect)) errors.push(`Aspecto de vídeo ${s.aspect} inválido (só 16:9 e 9:16).`);

  // resolução
  if (m.resolutions === "fixed") {
    if (s.resolution === "360p") warnings.push(`${m.uiName} não tem controle de resolução: "360p" será ignorada (360p só existe no Omni 1.2 Flash).`);
  } else if (!m.resolutions.includes(s.resolution)) {
    errors.push(m.fixedResolution
      ? `${m.uiName} só gera em ${m.fixedResolution} (resolução ${s.resolution} indisponível; 360p só no Omni 1.2 Flash).`
      : `${m.uiName} não oferece ${s.resolution}.`);
  }

  // duração
  const durations = splitDurations(s.targetDurationSec, s.clipDurationSec);
  if (m.duration.kind === "fixed") {
    warnings.push(`${m.uiName}: duração fixa/desconhecida (definida pelo Flow; clipDurationSec=${s.clipDurationSec}s é nominal). O custo exige a cotação lida na UI e o nº de clipes pode não bater com a duração alvo.`);
  } else {
    const bad = new Map<number, string>();
    durations.forEach((d, i) => { const e = validateDuration(s.model, d); if (e) bad.set(i, e); });
    if (bad.has(0)) errors.push(bad.get(0)!);
    const lastIdx = durations.length - 1;
    if (lastIdx > 0 && bad.has(lastIdx) && durations[lastIdx] !== durations[0]) errors.push(`Último beat (${durations[lastIdx]}s, resto de ${s.targetDurationSec}s em clipes de ${s.clipDurationSec}s): ${bad.get(lastIdx)} Ajuste targetDurationSec/clipDurationSec.`);
  }

  // expiração
  if (m.availableUntil) {
    const d = daysUntil(m.availableUntil, now);
    if (d < 0) errors.push(`${m.uiName} deixou de estar disponível em ${m.availableUntil}.`);
    else warnings.push(`${m.uiName} só está disponível até ${m.availableUntil} (${d} dia(s)).`);
  }
  if (s.variants > 1) warnings.push(`variants=${s.variants}: o custo de cada clipe é multiplicado por ${s.variants}.`);
  if (s.maxCreditsPerClip && s.maxCreditsTotal && s.maxCreditsPerClip > s.maxCreditsTotal) warnings.push("maxCreditsPerClip maior que maxCreditsTotal.");
  return { errors, warnings };
}
