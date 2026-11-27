import { validateSettings } from "./models.js";
import { estimateClip, type ClipEstimate, type PricingTable } from "./pricing.js";
import type { VideoSpec } from "./driver/videoSettings.js";
import type { VideoSettings } from "./schemas.js";

export interface ClipOverrides {
  durationSec?: number;
  model?: VideoSettings["model"];
  resolution?: VideoSettings["resolution"];
  variants?: number;
  aspect?: VideoSettings["aspect"];
  mode?: VideoSettings["mode"];
  maxCredits?: number;
}

export interface ResolvedClip {
  spec: VideoSpec;
  estimate: ClipEstimate;
  errors: string[];
  warnings: string[];
  /** Teto efetivo por clipe (override da chamada > settings > padrão). */
  maxCredits: number;
}

const drop = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Settings do projeto + override por chamada -> spec do driver, estimativa e validação do clipe. Puro. */
export function resolveClipSpec(settings: VideoSettings, beatDurationSec: number, o: ClipOverrides, table: PricingTable, defaultMax: number, now = new Date()): ResolvedClip {
  const eff = { ...settings, ...drop({ model: o.model, resolution: o.resolution, variants: o.variants, aspect: o.aspect, mode: o.mode }) };
  const durationSec = o.durationSec ?? beatDurationSec;
  const v = validateSettings({ ...eff, targetDurationSec: durationSec, clipDurationSec: durationSec }, now);
  const estimate = estimateClip({ model: eff.model, resolution: eff.resolution, durationSec, variants: eff.variants }, table);
  const spec: VideoSpec = { model: eff.model, aspect: eff.aspect, resolution: eff.resolution, durationSec, variants: eff.variants, mode: eff.mode, expectedCredits: estimate.credits };
  return { spec, estimate, errors: v.errors, warnings: v.warnings, maxCredits: o.maxCredits ?? settings.maxCreditsPerClip ?? defaultMax };
}

/** Erro (string) se o clipe estoura o teto por clipe ou o total acumulado; null = ok. */
export function checkClipBudget(r: { estimate: ClipEstimate; maxCredits: number }, settings: Pick<VideoSettings, "maxCreditsTotal">, creditsSpent: number): string | null {
  const c = r.estimate.credits;
  if (c == null) return null;
  if (c > r.maxCredits) return `Estimativa do clipe (${c} créditos) excede o teto por clipe (${r.maxCredits}).`;
  if (settings.maxCreditsTotal != null && creditsSpent + c > settings.maxCreditsTotal)
    return `Gasto acumulado (${creditsSpent}) + clipe (${c}) excede maxCreditsTotal (${settings.maxCreditsTotal}).`;
  return null;
}
