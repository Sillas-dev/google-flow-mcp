/** Ângulos canônicos das fotos/âncoras. Rótulos livres (pt/en) são normalizados para um destes. */
export const ANGLES = ["front", "three_quarter", "profile", "back", "full_body", "expression", "wide", "detail", "sheet", "other"] as const;
export type Angle = (typeof ANGLES)[number];

const RULES: Array<[RegExp, Angle]> = [
  [/3\s*\/\s*4|three.?quarter|tres quartos|três quartos|3-4/i, "three_quarter"],
  [/profile|perfil|side/i, "profile"],
  [/back|behind|costas|rear/i, "back"],
  [/full.?body|corpo inteiro|corpo todo|long shot/i, "full_body"],
  [/express|smile|sorri|angry|sad|rindo|emo/i, "expression"],
  [/sheet|turnaround|folha/i, "sheet"],
  [/wide|panor|establishing|estabelec|aberto/i, "wide"],
  [/detail|detalhe|close.?up de|textura/i, "detail"],
  [/front|frente|frontal|close.?up|portrait|retrato|primeiro plano/i, "front"],
];

/** Normaliza um rótulo livre; undefined se vazio. Desconhecido vira "other". */
export function normalizeAngle(label?: string | null): Angle | undefined {
  const s = (label ?? "").trim();
  if (!s) return undefined;
  if ((ANGLES as readonly string[]).includes(s)) return s as Angle;
  for (const [re, a] of RULES) if (re.test(s)) return a;
  return "other";
}

/** Infere o ângulo desejado a partir do texto de câmera/plano do beat. */
export function angleFromCamera(camera?: string): Angle | undefined {
  const s = (camera ?? "").trim();
  if (!s) return undefined;
  for (const [re, a] of RULES) if (a !== "expression" && a !== "sheet" && a !== "detail" && re.test(s)) return a;
  return undefined;
}

const LINE: Partial<Record<Angle, number>> = { front: 0, three_quarter: 1, profile: 2, back: 3 };

/** Distância entre ângulo desejado e disponível (menor = melhor). Sem rótulo = pior. */
export function angleDistance(want: Angle | undefined, have: Angle | undefined): number {
  const w = want ?? "front";
  if (!have || have === "other") return 6;
  if (have === "sheet") return 1.5; // folha multi-ângulo serve para qualquer plano, mas perde para o ângulo exato
  if (w === have) return 0;
  if (w === "full_body" || have === "full_body") return 2.5;
  if (LINE[w] !== undefined && LINE[have] !== undefined) return Math.abs(LINE[w]! - LINE[have]!);
  if (have === "expression" || w === "expression") return 2;
  return 5;
}

/** Checklist de cobertura para fotos de personagem. */
export const CHARACTER_CHECKLIST: Array<{ angle: Angle; label: string }> = [
  { angle: "front", label: "frente" },
  { angle: "three_quarter", label: "3/4" },
  { angle: "profile", label: "perfil" },
  { angle: "back", label: "costas" },
  { angle: "full_body", label: "corpo inteiro" },
  { angle: "expression", label: "expressões" },
];
