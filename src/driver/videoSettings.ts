import { MODELS } from "../models.js";
import type { ModelId, VideoAspect, VideoMode } from "../schemas.js";

/** Configuração de vídeo que o driver deve ESCOLHER no popover e conferir antes de enviar. */
export interface VideoSpec {
  model: ModelId;
  aspect: VideoAspect;
  resolution: string; // "360p" | "720p" (ignorada em modelos sem controle)
  durationSec: number; // ignorada no Veo (fixa)
  variants: number; // x1..x4
  mode: VideoMode;
  /** Estimativa (créditos, já multiplicada por variants) da tabela de preços; a cotação lida deve bater. */
  expectedCredits?: number | null;
}

// ------------------------------------------------------------ nomes de modelo
const rx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Regex do item do menu "Selecionar família de modelos" (pt VERIFIED 2026-11-26): ancorada no início, pois o nome acessível pode ter "Disponível até 5 de dez." no fim. */
export function modelMenuRegex(m: ModelId): RegExp {
  const words = MODELS[m].uiName.split(/[\s\-–]+/).filter(Boolean).map(rx);
  return new RegExp(`^${words.join(String.raw`[\s\-–]*`)}`, "i");
}
/** Mesma regex sem âncora, para achar o modelo no texto do popover. */
export function modelTextRegex(m: ModelId): RegExp {
  return new RegExp(modelMenuRegex(m).source.slice(1), "i");
}

// ------------------------------------------------------------ slider de duração (Omni 1.2: 3..15 s, value = índice 0..12)
export const SLIDER_MIN_SEC = 3;
export const sliderIndexForSeconds = (sec: number) => sec - SLIDER_MIN_SEC;
/** Teclas para levar o slider de `from` a `to` (índices). null = já está. */
export function sliderKeyPresses(from: number, to: number): { key: "ArrowRight" | "ArrowLeft"; count: number } | null {
  if (from === to) return null;
  return to > from ? { key: "ArrowRight", count: to - from } : { key: "ArrowLeft", count: from - to };
}
/** "15s" / "15 s" / "15 seg" -> 15. */
export function parseDurationLabel(text: string): number | null {
  const m = /(\d+(?:[.,]\d+)?)\s*s\b/i.exec(text.replace(/\s+/g, " "));
  return m ? Number(m[1].replace(",", ".")) : null;
}

// ------------------------------------------------------------ gatilho "Vídeo · 360p · 15s | crop | x1"
export interface ParsedTrigger {
  mode: "video" | "image" | null;
  resolution: string | null;
  durationSec: number | null;
  qty: number | null;
  /** Só se o ícone vier como texto com razão (ex.: "crop_9_16"); o texto real visto foi apenas "crop" (aspecto UNVERIFIED no gatilho). */
  aspect: VideoAspect | null;
}

export function parseTrigger(raw: string): ParsedTrigger {
  const t = raw.replace(/[   ]/g, " ").replace(/\s+/g, " ").trim();
  const fold = t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const mode = /\bvideo\b/.test(fold) ? "video" : /\bimagem\b|\bimage\b/.test(fold) ? "image" : null;
  const res = /\b(\d{3,4}p)\b/i.exec(t);
  const dur = /(?:^|[\s·|])(\d{1,3})\s*s(?=$|[\s·|])/i.exec(t);
  const qty = /(?:^|[\s·|])x\s*([1-4])(?=$|[\s·|])/i.exec(t);
  let aspect: VideoAspect | null = null;
  if (/(?<!\d)9[_:]16(?!\d)|crop_portrait/i.test(t)) aspect = "9:16";
  else if (/(?<!\d)16[_:]9(?!\d)|crop_landscape/i.test(t)) aspect = "16:9";
  return { mode, resolution: res ? res[1].toLowerCase() : null, durationSec: dur ? Number(dur[1]) : null, qty: qty ? Number(qty[1]) : null, aspect };
}

/** Aspecto a partir dos nomes dos radios marcados no popover ("crop_9_16 9:16" VERIFIED pt 2026-11-26). Autoritativo: o gatilho só mostra o ícone. */
export function aspectFromRadios(checked: string[]): VideoAspect | null {
  return (["16:9", "9:16"] as const).find((a) => checked.some((c) => new RegExp(String.raw`(?<!\d)${a}(?!\d)`).test(c))) ?? null;
}

/** Nome da opção de um recurso já existente no picker: "<nome>" (picker de frame) ou "<nome> Imagem|Vídeo" (picker de elementos). */
export function assetOptionRegex(name: string): RegExp {
  return new RegExp(`^${rx(name)}(?: (?:imagem|image|v[ií]deo|video))?$`, "i");
}

// ------------------------------------------------------------ esperado x lido
export interface ReadBack { trigger: ParsedTrigger; popoverText: string; quote: number | null }
export interface Comparison { ok: boolean; mismatches: string[]; unverified: string[] }

/** Valor esperado no gatilho para cada campo (null = o modelo não mostra/controla). */
export function expectedTrigger(spec: VideoSpec): { resolution: string | null; durationSec: number | null } {
  const m = MODELS[spec.model];
  return {
    resolution: m.resolutions === "fixed" ? null : m.fixedResolution ?? spec.resolution,
    durationSec: m.duration.kind === "fixed" ? null : spec.durationSec,
  };
}

/** Compara a configuração esperada com o que foi LIDO de volta (gatilho, popover, cotação). Pura. */
export function compareExpected(spec: VideoSpec, rb: ReadBack): Comparison {
  const mismatches: string[] = [];
  const unverified: string[] = [];
  const exp = expectedTrigger(spec);
  const t = rb.trigger;
  if (t.mode !== "video") mismatches.push(`modo: esperado Vídeo, lido ${t.mode ?? "?"}`);
  if (exp.resolution) { if (t.resolution !== exp.resolution) mismatches.push(`resolução: esperado ${exp.resolution}, lido ${t.resolution ?? "?"}`); }
  else unverified.push("resolução (modelo sem controle)");
  if (exp.durationSec != null) { if (t.durationSec !== exp.durationSec) mismatches.push(`duração: esperado ${exp.durationSec}s, lido ${t.durationSec == null ? "?" : `${t.durationSec}s`}`); }
  else unverified.push("duração (fixa/desconhecida no modelo)");
  if (t.qty !== spec.variants) mismatches.push(`quantidade: esperado x${spec.variants}, lido ${t.qty == null ? "?" : `x${t.qty}`}`);
  if (t.aspect) { if (t.aspect !== spec.aspect) mismatches.push(`aspecto: esperado ${spec.aspect}, lido ${t.aspect}`); }
  else unverified.push("aspecto (o gatilho só mostra um ícone)");
  if (!modelTextRegex(spec.model).test(rb.popoverText.replace(/\s+/g, " "))) mismatches.push(`modelo: "${MODELS[spec.model].uiName}" não aparece no popover`);
  if (spec.expectedCredits != null && rb.quote != null && rb.quote !== spec.expectedCredits)
    mismatches.push(`cotação: lida ${rb.quote} créditos, estimativa ${spec.expectedCredits} (confira config/pricing.json ou a UI)`);
  return { ok: mismatches.length === 0, mismatches, unverified };
}
