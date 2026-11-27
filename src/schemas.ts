import { z } from "zod";

export const EntityType = z.enum(["character", "location", "prop", "style"]);
export type EntityType = z.infer<typeof EntityType>;

/** Foto de entrada (copiada para projects/<slug>/assets/<id>/). */
export const Asset = z.object({
  path: z.string(),
  /** Ângulo normalizado (ver angles.ts); ausente = sem rótulo. */
  angle: z.string().optional(),
  label: z.string().optional(),
  /** Dimensões em px (opcional; preenchidas por probe). Usadas para priorizar alta resolução. */
  width: z.number().optional(),
  height: z.number().optional(),
});
export type Asset = z.infer<typeof Asset>;

/**
 * Âncora gerada (sheet, retrato, pose, expressão, plate, swatch). Só `approved` vira referência.
 * Fluxo: gerada -> `pending` -> o Claude olha e aprova (`approved`) ou rejeita (`rejected` + nota).
 */
export const Anchor = z.object({
  id: z.string(), // ex.: "three-quarter-1"
  kind: z.enum(["sheet", "portrait", "pose", "expression", "plate", "swatch", "other"]).default("other"),
  path: z.string(),
  angle: z.string().optional(),
  prompt: z.string().optional(),
  status: z.enum(["pending", "approved", "rejected"]).default("pending"),
  /** Pedido do catálogo que originou a âncora (ex.: "expression-smile"); permite regerar. */
  request: z.string().optional(),
  /** Motivo da rejeição ("rosto mudou"...). */
  rejectionNote: z.string().optional(),
  /** Motivo da decisão (aprovação OU rejeição), com data: "AAAA-MM-DD: texto". Opcional; cast.json antigo continua válido. */
  approvalNote: z.string().optional(),
  /** Instrução corretiva anexada ao prompt desta geração (vem de rejeições anteriores). */
  correction: z.string().optional(),
  /** Âncora rejeitada da qual esta é a regeração. */
  regenOf: z.string().optional(),
  /** Referências (caminhos) usadas na geração. */
  refs: z.array(z.string()).optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  jobId: z.string().optional(),
  creditsBefore: z.number().nullable().optional(),
  creditsAfter: z.number().nullable().optional(),
  creditsSpent: z.number().optional(),
  createdAt: z.string().optional(),
});
export type Anchor = z.infer<typeof Anchor>;

export const Entity = z.object({
  id: z.string(), // slug
  name: z.string(),
  type: EntityType,
  /** Descrição canônica — texto repetido em TODO prompt em que a entidade aparece. */
  description: z.string().default(""),
  assets: z.array(Asset).default([]),
  anchors: z.array(Anchor).default([]),
  notes: z.object({
    voice: z.string().optional(),
    wardrobe: z.string().optional(),
    styleRules: z.string().optional(),
    /** Anatomia obrigatória do personagem (ex.: bípede/antropomórfico). Injetada no início e no fim de TODO prompt, vira regra de QA e de revisão de quadros, e alimenta o lint de prompts. */
    anatomy: z.string().optional(),
    other: z.string().optional(),
    /** Lacunas da sheet/fotos de origem (o que NÃO cobrem). Informativo: nunca é regra nem entra no cruzamento de contradições. */
    sourceGaps: z.array(z.string()).optional(),
  }).default({}),
  createdAt: z.string(),
});
export type Entity = z.infer<typeof Entity>;

export const Cast = z.object({
  slug: z.string().default(""),
  entities: z.array(Entity).default([]),
  updatedAt: z.string(),
});
export type Cast = z.infer<typeof Cast>;

/** Legado (character.json de versões antigas) — só para migração. */
export const LegacyCharacter = z.object({
  name: z.string(),
  sourcePhotos: z.array(z.string()).default([]),
  canonicalDescription: z.string().default(""),
  characterSheet: z.string().optional(),
  anchorPortraits: z.array(z.string()).default([]),
  styleNotes: z.string().default(""),
  createdAt: z.string(),
});
export type LegacyCharacter = z.infer<typeof LegacyCharacter>;

export const Keyframe = z.object({
  id: z.string(), // ex.: "K03"
  prompt: z.string().default(""),
  imagePath: z.string().optional(),
  /** Imagens de referência (limite do Flow, padrão 3; ver references.ts). */
  references: z.array(z.string()).default([]),
  approved: z.boolean().default(false),
  identityScore: z.number().min(0).max(10).optional(),
});
export type Keyframe = z.infer<typeof Keyframe>;

export const CastRef = z.object({
  entityId: z.string(),
  /** Papel na cena (ex.: "protagonista", "ao fundo"). A ordem na lista define a prioridade. */
  role: z.string().default(""),
  /** Ângulo desejado (frente, 3/4, perfil, costas, corpo inteiro); senão inferido de `camera`. */
  angle: z.string().optional(),
});
export type CastRef = z.infer<typeof CastRef>;

export const Beat = z.object({
  index: z.number().int().nonnegative(),
  durationSec: z.number().default(10),
  /** UMA ação por clipe. */
  action: z.string(),
  /** Entidades (character) em cena, por id. */
  cast: z.array(CastRef).default([]),
  /** id de entidade tipo location. */
  location: z.string().optional(),
  /** ids de entidades tipo prop. */
  props: z.array(z.string()).default([]),
  /** id de entidade tipo style (padrão: a única entidade style do projeto, se houver). */
  style: z.string().optional(),
  camera: z.string().optional(),
  /** Legado/texto livre de cenário quando não há entidade location. */
  setting: z.string().default(""),
  dialogueOrNarration: z.string().optional(),
  /** EXCEÇÃO EXPLÍCITA (só por pedido do usuário): permite o personagem sair de quadro durante o beat. Registrada no clipe. */
  allowOffscreen: z.boolean().optional(),
  /** EXCEÇÃO EXPLÍCITA (só por pedido do usuário): permite silhueta/de costas/rosto não visível. Sem isto o lint BLOQUEIA. */
  silhouetteOk: z.boolean().optional(),
  firstKeyframeId: z.string(),
  lastKeyframeId: z.string(),
});
export type Beat = z.infer<typeof Beat>;

export const ClipStatus = z.enum(["pending", "generating", "generated", "qa_failed", "approved"]);

export const ClipJob = z.object({
  beatIndex: z.number().int().nonnegative(),
  prompt: z.string().default(""),
  firstFrame: z.string().optional(),
  lastFrame: z.string().optional(),
  status: ClipStatus.default("pending"),
  attempts: z.number().int().default(0),
  videoPath: z.string().optional(),
  identityScore: z.number().min(0).max(10).optional(),
  creditsSpent: z.number().default(0),
  notes: z.string().optional(),
});
export type ClipJob = z.infer<typeof ClipJob>;

export const Story = z.object({
  title: z.string(),
  script: z.string(),
  beatSeconds: z.number().default(10),
  beats: z.array(Beat).default([]),
  keyframes: z.array(Keyframe).default([]),
  clips: z.array(ClipJob).default([]),
  /** Guarda de créditos. */
  creditBudget: z.number().optional(),
  creditsSpent: z.number().default(0),
  identityThreshold: z.number().default(7),
  updatedAt: z.string(),
});
export type Story = z.infer<typeof Story>;

// ---------------------------------------------------------------- especificação do vídeo (INPUT da ferramenta)
export const VideoAspect = z.enum(["16:9", "9:16"]);
export type VideoAspect = z.infer<typeof VideoAspect>;
export const VideoResolution = z.enum(["360p", "720p"]);
export type VideoResolution = z.infer<typeof VideoResolution>;
export const ModelId = z.enum(["omni-1.2-flash", "omni-1.1-flash", "veo-3.1-lite", "veo-3.1-fast", "veo-3.1-quality"]);
export type ModelId = z.infer<typeof ModelId>;
export const VideoMode = z.enum(["frames", "ingredients"]);
export type VideoMode = z.infer<typeof VideoMode>;

/**
 * Especificação do vídeo, por projeto (projects/<slug>/settings.json; existe antes do story.json, que só nasce no planejamento).
 * Projetos sem o arquivo ganham os defaults (readSettings migra e grava).
 */
export const VideoSettings = z.object({
  /** Duração total da história (s). Nº de beats = ceil(target / clip). */
  targetDurationSec: z.number().positive().default(30),
  /** Duração de cada clipe (s); o último beat pode ser menor. */
  clipDurationSec: z.number().positive().default(10),
  aspect: VideoAspect.default("16:9"),
  resolution: VideoResolution.default("720p"),
  model: ModelId.default("omni-1.2-flash"),
  /** Quantidade por geração (x1..x4); multiplica o custo. */
  variants: z.number().int().min(1).max(4).default(1),
  mode: VideoMode.default("frames"),
  /** Tetos opcionais de créditos (guarda). */
  maxCreditsPerClip: z.number().positive().optional(),
  maxCreditsTotal: z.number().positive().optional(),
});
export type VideoSettings = z.infer<typeof VideoSettings>;
