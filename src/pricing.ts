import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MODELS, splitDurations } from "./models.js";
import type { ModelId, VideoSettings } from "./schemas.js";

const Rule = z.discriminatedUnion("type", [
  /** Preço por segundo em degraus: segundos até `upToSec` custam `perSec` cada (incremental). */
  z.object({ type: z.literal("tiered"), tiers: z.array(z.object({ upToSec: z.number(), perSec: z.number() })).min(1) }),
  z.object({ type: z.literal("table"), byDuration: z.record(z.number()) }),
  z.object({ type: z.literal("flat"), credits: z.number() }),
]);
export type PriceRule = z.infer<typeof Rule>;

export const PricingTable = z.object({
  verifiedAt: z.string(),
  note: z.string().optional(),
  imageCredits: z.number().default(0),
  models: z.record(z.record(Rule)),
});
export type PricingTable = z.infer<typeof PricingTable>;

export const PRICING_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config", "pricing.json");
export const PRICING_MAX_AGE_DAYS = Number(process.env.FLOW_PRICING_MAX_AGE_DAYS ?? 14);

export function loadPricing(file = PRICING_FILE): PricingTable {
  return PricingTable.parse(JSON.parse(readFileSync(file, "utf8")));
}

const DAY = 86_400_000;
/** Idade (dias) da tabela; null se verifiedAt for ilegível. */
export function pricingAgeDays(t: PricingTable, now = new Date()): number | null {
  const ms = Date.parse(t.verifiedAt);
  return Number.isNaN(ms) ? null : Math.floor((now.getTime() - ms) / DAY);
}
export function pricingWarning(t: PricingTable, now = new Date(), maxDays = PRICING_MAX_AGE_DAYS): string | null {
  const age = pricingAgeDays(t, now);
  if (age == null) return "pricing.json: verifiedAt ilegível; confira a cotação na UI.";
  return age > maxDays ? `Tabela de preços verificada há ${age} dias (verifiedAt ${t.verifiedAt}, limite ${maxDays}): confirme na UI do Flow (a cotação lida prevalece).` : null;
}

export interface ClipSpec { model: ModelId; resolution: string; durationSec: number; variants: number }
export interface ClipEstimate { credits: number | null; perVariant: number | null; problem?: string }

function ruleCost(r: PriceRule, sec: number): number | null {
  if (r.type === "flat") return r.credits;
  if (r.type === "table") return r.byDuration[String(sec)] ?? null;
  let cost = 0, prev = 0;
  for (const t of r.tiers) {
    if (sec > prev) cost += (Math.min(sec, t.upToSec) - prev) * t.perSec;
    prev = t.upToSec;
  }
  return sec > prev ? null : cost; // acima do último degrau = fora da tabela
}

/** Custo de UM clipe (x variants). null + problem quando a tabela não cobre o caso. Sem rede. */
export function estimateClip(c: ClipSpec, table: PricingTable): ClipEstimate {
  const prices = table.models[c.model];
  const m = MODELS[c.model];
  const key = m.resolutions === "fixed" ? "any" : m.fixedResolution ?? c.resolution;
  const rule = prices?.[key] ?? prices?.["any"];
  if (!rule) return { credits: null, perVariant: null, problem: `Sem preço para ${m.uiName} ${key} na tabela.` };
  const per = ruleCost(rule, c.durationSec);
  if (per == null) return { credits: null, perVariant: null, problem: `Sem preço para ${m.uiName} ${key} com ${c.durationSec}s.` };
  return { perVariant: per, credits: per * c.variants };
}

export interface StoryEstimate {
  perClip: Array<{ beat: number; durationSec: number; credits: number | null; skipped?: boolean }>;
  total: number;
  /** Beats sem preço na tabela (Veo sempre depende da cotação lida). */
  unknownBeats: number[];
  balance?: { informado: number; sobra: number; suficiente: boolean };
  maxCreditsTotal?: { limite: number; dentro: boolean };
  maxCreditsPerClip?: { limite: number; excedem: number[] };
  warnings: string[];
}

export interface StoryEstimateOpts {
  /** Saldo informado (créditos). */
  balance?: number;
  /** Beats a ignorar (já gerados), p.ex. para "custo restante". */
  skipBeats?: number[];
  now?: Date;
}

/** Soma por beat; compara com saldo e tetos. `durations` = duração de cada beat (padrão: derivada das settings). */
export function estimateStory(s: VideoSettings, table: PricingTable, durations: number[] = splitDurations(s.targetDurationSec, s.clipDurationSec), opts: StoryEstimateOpts = {}): StoryEstimate {
  const warnings: string[] = [];
  const pw = pricingWarning(table, opts.now);
  if (pw) warnings.push(pw);
  const skip = new Set(opts.skipBeats ?? []);
  const perClip = durations.map((d, beat) => {
    if (skip.has(beat)) return { beat, durationSec: d, credits: 0, skipped: true };
    return { beat, durationSec: d, credits: estimateClip({ model: s.model, resolution: s.resolution, durationSec: d, variants: s.variants }, table).credits };
  });
  const unknownBeats = perClip.filter((p) => p.credits == null).map((p) => p.beat);
  if (unknownBeats.length) warnings.push(`Sem estimativa para beat(s) ${unknownBeats.join(", ")}: o total é parcial (use a cotação lida na UI).`);
  const total = perClip.reduce((a, p) => a + (p.credits ?? 0), 0);
  const out: StoryEstimate = { perClip, total, unknownBeats, warnings };
  if (opts.balance != null) {
    out.balance = { informado: opts.balance, sobra: opts.balance - total, suficiente: opts.balance >= total };
    if (!out.balance.suficiente) warnings.push(`Saldo informado (${opts.balance}) é menor que o custo estimado (${total}).`);
  }
  if (s.maxCreditsTotal != null) {
    out.maxCreditsTotal = { limite: s.maxCreditsTotal, dentro: total <= s.maxCreditsTotal };
    if (!out.maxCreditsTotal.dentro) warnings.push(`Custo estimado (${total}) excede maxCreditsTotal (${s.maxCreditsTotal}).`);
  }
  if (s.maxCreditsPerClip != null) {
    const excedem = perClip.filter((p) => (p.credits ?? 0) > s.maxCreditsPerClip!).map((p) => p.beat);
    out.maxCreditsPerClip = { limite: s.maxCreditsPerClip, excedem };
    if (excedem.length) warnings.push(`Beat(s) ${excedem.join(", ")} excedem maxCreditsPerClip (${s.maxCreditsPerClip}).`);
  }
  return out;
}

/**
 * Guarda antes de gastar: devolve erro (string) se a cotação lida (ou, sem cotação, a estimativa) passa de um teto,
 * ou se a cotação lida é maior que a estimativa da tabela. null = pode enviar.
 */
export function checkCostGuard(g: { quote: number | null; estimate: number | null; maxCredits?: number }): string | null {
  const cost = g.quote ?? g.estimate;
  if (cost == null) return null; // sem nenhum dado: quem chama aplica requireQuote/acknowledge
  if (g.maxCredits != null && cost > g.maxCredits) return `Custo ${cost} (${g.quote != null ? "cotação" : "estimativa"}) excede o teto de ${g.maxCredits} créditos.`;
  if (g.quote != null && g.estimate != null && g.quote > g.estimate) return `Cotação lida (${g.quote}) é maior que a estimativa (${g.estimate}): a tabela de preços pode estar desatualizada ou a UI está configurada diferente do esperado.`;
  return null;
}
