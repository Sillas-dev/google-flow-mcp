import { CreditGuardError } from "./errors.js";

const UNIT = String.raw`(?:ai\s*)?cr[eé]ditos?|credits?`;
const NUM = String.raw`(\d[\d.,]*)`;
/** Extrai saldo/custo de "1,250 credits", "1.000 créditos", "Créditos: 87", "Generate (20 credits)". null se não achar.
 *  Milhar: "." (pt-BR) ou "," (en) em grupos de 3; senão o último separador é decimal. */
export function parseCredits(text: string): number | null {
  const t = text.replace(/[  ]/g, " ");
  const m = new RegExp(String.raw`${NUM}\s*(?:${UNIT})(?![a-z])`, "i").exec(t)
    ?? new RegExp(String.raw`(?:${UNIT})(?![a-z])\s*[:=]?\s*${NUM}`, "i").exec(t);
  if (!m) return null;
  let s = m[1].replace(/[.,]$/, "");
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) s = s.replace(/[.,]/g, "");
  else s = s.replace(",", ".");
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Cotação do popover de configurações (VERIFIED pt): "A geração vai usar 0 créditos" / en "Generation will use 20 credits". */
export function parseQuote(text: string): number | null {
  const m = /(?:vai usar|will use|uses?)\s*([\s\S]{0,40})/i.exec(text.replace(/[  ]/g, " "));
  return m ? parseCredits(m[1]) : null;
}

export const DEFAULT_MAX_CREDITS = Number(process.env.FLOW_MAX_CREDITS ?? 25);

export interface GuardInput {
  quote: number | null; // custo cotado pela UI antes de enviar
  maxCredits?: number;
  acknowledge?: boolean; // aceita custo desconhecido
  assumeFreeIfUnknown?: boolean; // imagens
  requireQuote?: boolean; // cotação ilegível => barra, mesmo em imagem (vence assumeFreeIfUnknown e acknowledge)
}

/** Lança CreditGuardError se o envio não deve acontecer. Devolve o custo esperado (0 se desconhecido-assumido). */
export function guardCost(g: GuardInput): number {
  const max = g.maxCredits ?? DEFAULT_MAX_CREDITS;
  if (g.quote == null) {
    if (g.requireQuote) throw new CreditGuardError("Cotação ilegível na UI e requireQuote=true: nada foi enviado.");
    if (g.acknowledge || g.assumeFreeIfUnknown) return 0;
    throw new CreditGuardError("Custo sem cotação na UI: repita com acknowledge=true para aceitar o risco.");
  }
  if (g.quote > max) throw new CreditGuardError(`Custo ${g.quote} excede max_credits=${max}.`);
  return g.quote;
}

export function spentBetween(before: number | null, after: number | null): number | null {
  if (before == null || after == null) return null;
  return Math.max(0, before - after);
}

/** Repete `read` até `parse` devolver valor (saldo/cotação carregam depois que o painel abre). null se esgotar as tentativas. */
export async function pollValue<T>(
  read: () => Promise<string>, parse: (t: string) => T | null, attempts = 12, delayMs = 500,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T | null> {
  for (let i = 0; i < attempts; i++) {
    const v = parse(await read());
    if (v != null) return v;
    if (i < attempts - 1) await sleep(delayMs);
  }
  return null;
}
