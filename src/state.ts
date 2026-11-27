import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Cast, Entity, LegacyCharacter, Story, VideoSettings } from "./schemas.js";

async function atomicWrite(file: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, data, "utf8");
  await fs.rename(tmp, file); // rename é atômico no mesmo volume
}

async function readJson<T>(file: string, schema: { parse: (v: unknown) => T }): Promise<T | null> {
  try {
    return schema.parse(JSON.parse(await fs.readFile(file, "utf8")));
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

/** Raiz dos projetos: <repo>/projects (ou FLOW_PROJECTS_DIR). */
export const PROJECTS_ROOT = path.resolve(
  process.env.FLOW_PROJECTS_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "projects"),
);

/** "AAAA-MM-DD: texto" (data local do servidor); vazio -> undefined. Usado em Anchor.approvalNote. */
export function datedNote(note: string | undefined, now = new Date()): string | undefined {
  const t = note?.trim();
  if (!t) return undefined;
  const d = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return `${d}: ${t}`;
}

export function slugify(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "item";
}

/** Aceita slug (-> PROJECTS_ROOT/<slug>) ou caminho de pasta (absoluto ou com separador). */
export function resolveProjectDir(projectOrDir: string, root = PROJECTS_ROOT): string {
  if (/[\/]/.test(projectOrDir) || path.isAbsolute(projectOrDir)) return path.resolve(projectOrDir);
  return path.resolve(root, slugify(projectOrDir));
}

export const storyPath = (dir: string) => path.join(dir, "story.json");
export const castPath = (dir: string) => path.join(dir, "cast.json");
export const legacyCharacterPath = (dir: string) => path.join(dir, "character.json");

export const readStory = (dir: string) => readJson(storyPath(dir), Story);

export async function writeStory(dir: string, s: Story): Promise<void> {
  s.updatedAt = new Date().toISOString();
  await atomicWrite(storyPath(dir), JSON.stringify(Story.parse(s), null, 2));
}

/** character.json (modelo antigo) -> Cast: personagem + (se houver styleNotes) entidade de estilo. Puro. */
export function migrateLegacyCharacter(c: LegacyCharacter, slug = ""): Cast {
  const now = new Date().toISOString();
  const id = c.name ? slugify(c.name) : "personagem";
  const anchors = [
    ...(c.characterSheet ? [{ id: "sheet-1", kind: "sheet" as const, path: c.characterSheet, angle: "sheet", status: "approved" as const }] : []),
    ...c.anchorPortraits.map((p, i) => ({ id: `portrait-${i + 1}`, kind: "portrait" as const, path: p, status: "approved" as const })),
  ];
  const entities: Entity[] = [Entity.parse({
    id, name: c.name, type: "character", description: c.canonicalDescription,
    assets: c.sourcePhotos.map((p) => ({ path: p })), anchors, createdAt: c.createdAt,
  })];
  if (c.styleNotes.trim()) entities.push(Entity.parse({ id: "estilo", name: "Estilo", type: "style", description: c.styleNotes, createdAt: c.createdAt }));
  return Cast.parse({ slug, entities, updatedAt: now });
}

/** Lê cast.json; se não existe mas há character.json legado, migra e grava cast.json (character.json permanece). */
export async function readCast(dir: string): Promise<Cast | null> {
  const cast = await readJson(castPath(dir), Cast);
  if (cast) return cast;
  const legacy = await readJson(legacyCharacterPath(dir), LegacyCharacter);
  if (!legacy) return null;
  const migrated = migrateLegacyCharacter(legacy, path.basename(dir));
  await writeCast(dir, migrated);
  return migrated;
}

export async function writeCast(dir: string, c: Cast): Promise<void> {
  c.updatedAt = new Date().toISOString();
  await atomicWrite(castPath(dir), JSON.stringify(Cast.parse(c), null, 2));
}

export const settingsPath = (dir: string) => path.join(dir, "settings.json");

/**
 * Especificação do vídeo do projeto. Migração: sem settings.json, devolve os defaults e (se a pasta do projeto existe)
 * grava o arquivo; campos novos ausentes num arquivo antigo recebem default pelo schema.
 */
export async function readSettings(dir: string, opts: { persist?: boolean } = {}): Promise<{ settings: VideoSettings; migrated: boolean }> {
  const found = await readJson(settingsPath(dir), VideoSettings);
  if (found) return { settings: found, migrated: false };
  const settings = VideoSettings.parse({});
  if (opts.persist !== false) {
    const exists = await fs.stat(dir).then((s) => s.isDirectory(), () => false);
    if (exists) await writeSettings(dir, settings);
  }
  return { settings, migrated: true };
}

export async function writeSettings(dir: string, s: VideoSettings): Promise<void> {
  await atomicWrite(settingsPath(dir), JSON.stringify(VideoSettings.parse(s), null, 2));
}
