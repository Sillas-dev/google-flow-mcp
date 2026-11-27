import { promises as fs } from "node:fs";
import path from "node:path";
import { CHARACTER_CHECKLIST, normalizeAngle } from "./angles.js";
import { Anchor, Cast, Entity, type EntityType } from "./schemas.js";
import { datedNote, readCast, slugify, writeCast, PROJECTS_ROOT } from "./state.js";

export interface PhotoInput { path: string; angle?: string; label?: string }

async function mustCast(dir: string): Promise<Cast> {
  const c = await readCast(dir);
  if (!c) throw new Error(`Projeto sem cast.json em ${dir}. Rode project_create (ou entity_add).`);
  return c;
}
const find = (c: Cast, id: string) => {
  const e = c.entities.find((x) => x.id === id);
  if (!e) throw new Error(`Entidade "${id}" não existe. Existentes: ${c.entities.map((x) => x.id).join(", ") || "(nenhuma)"}`);
  return e;
};

/** Copia um arquivo para destDir sem sobrescrever (sufixo -2, -3...). Se já está dentro de destDir, só devolve. */
async function copyUnique(src: string, destDir: string): Promise<string> {
  const abs = path.resolve(src);
  await fs.access(abs).catch(() => { throw new Error(`Arquivo não encontrado: ${src}`); });
  await fs.mkdir(destDir, { recursive: true });
  if (path.dirname(abs) === path.resolve(destDir)) return abs;
  const ext = path.extname(abs), base = path.basename(abs, ext);
  for (let i = 1; ; i++) {
    const dest = path.join(destDir, i === 1 ? `${base}${ext}` : `${base}-${i}${ext}`);
    try { await fs.copyFile(abs, dest, fs.constants.COPYFILE_EXCL); return dest; }
    catch (e: any) { if (e?.code !== "EEXIST") throw e; }
  }
}

const toAsset = async (p: PhotoInput, dest: string) => ({
  path: await copyUnique(p.path, dest), angle: normalizeAngle(p.angle ?? p.label), label: p.label ?? p.angle,
});

export async function createProject(slugOrTitle: string, root = PROJECTS_ROOT): Promise<{ slug: string; dir: string; created: boolean }> {
  const slug = slugify(slugOrTitle);
  const dir = path.join(root, slug);
  if (await readCast(dir)) return { slug, dir, created: false };
  await fs.mkdir(path.join(dir, "assets"), { recursive: true });
  await writeCast(dir, Cast.parse({ slug, entities: [], updatedAt: "" }));
  return { slug, dir, created: true };
}

export async function listProjects(root = PROJECTS_ROOT) {
  let names: string[] = [];
  try { names = (await fs.readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { /* sem pasta */ }
  const out = [];
  for (const slug of names) {
    const dir = path.join(root, slug);
    const cast = await readCast(dir).catch(() => null);
    const hasStory = await fs.access(path.join(dir, "story.json")).then(() => true, () => false);
    if (cast || hasStory) out.push({ slug, dir, entidades: cast?.entities.length ?? 0, temStory: hasStory });
  }
  return out;
}

export async function addEntity(dir: string, a: {
  type: EntityType; name: string; id?: string; description?: string; photos?: PhotoInput[]; notes?: Entity["notes"];
}): Promise<Entity> {
  const cast = (await readCast(dir)) ?? Cast.parse({ slug: path.basename(dir), entities: [], updatedAt: "" });
  const id = slugify(a.id ?? a.name);
  if (cast.entities.some((e) => e.id === id)) throw new Error(`Entidade "${id}" já existe; use entity_update.`);
  const assets = [];
  for (const p of a.photos ?? []) assets.push(await toAsset(p, path.join(dir, "assets", id)));
  const e = Entity.parse({ id, name: a.name, type: a.type, description: a.description ?? "", assets, notes: a.notes ?? {}, createdAt: new Date().toISOString() });
  cast.entities.push(e);
  await writeCast(dir, cast);
  return e;
}

export async function updateEntity(dir: string, id: string, a: {
  name?: string; description?: string; notes?: Entity["notes"]; addPhotos?: PhotoInput[]; removePhotos?: string[];
}): Promise<Entity> {
  const cast = await mustCast(dir);
  const e = find(cast, id);
  if (a.name !== undefined) e.name = a.name;
  if (a.description !== undefined) e.description = a.description;
  if (a.notes) e.notes = { ...e.notes, ...a.notes };
  if (a.removePhotos?.length) {
    const rm = new Set(a.removePhotos.map((p) => path.resolve(p)));
    e.assets = e.assets.filter((x) => !rm.has(path.resolve(x.path))); // arquivo permanece em disco
  }
  for (const p of a.addPhotos ?? []) e.assets.push(await toAsset(p, path.join(dir, "assets", id)));
  await writeCast(dir, cast);
  return e;
}

export async function listEntities(dir: string, type?: EntityType): Promise<Entity[]> {
  const cast = await readCast(dir);
  return (cast?.entities ?? []).filter((e) => !type || e.type === type);
}

export interface PhotoReview {
  entityId: string; type: EntityType; descricaoCanonica: boolean;
  fotos: Array<{ path: string; existe: boolean; bytes?: number; width?: number; height?: number; angulo?: string; rotulo?: string }>;
  checklistAngulos: Array<{ angulo: string; coberto: boolean }>;
  faltando: string[];
  orientacao: string;
}

/** Metadados das fotos + checklist de ângulos. O Claude abre as imagens (visão) e valida qualidade; aqui só fatos. */
export async function reviewPhotos(
  dir: string, id: string,
  probe: (f: string) => Promise<{ width: number; height: number } | null> = async () => null,
): Promise<PhotoReview> {
  const e = find(await mustCast(dir), id);
  const fotos: PhotoReview["fotos"] = [];
  for (const a of e.assets) {
    const st = await fs.stat(a.path).catch(() => null);
    const size = st ? await probe(a.path) : null;
    fotos.push({ path: a.path, existe: !!st, bytes: st?.size, width: size?.width, height: size?.height, angulo: a.angle, rotulo: a.label });
  }
  const have = new Set(fotos.filter((f) => f.existe).map((f) => f.angulo));
  const checklistAngulos = e.type === "character" ? CHARACTER_CHECKLIST.map((c) => ({ angulo: c.label, coberto: have.has(c.angle) })) : [];
  const faltando = checklistAngulos.filter((c) => !c.coberto).map((c) => c.angulo);
  const unlabeled = fotos.filter((f) => !f.angulo).length;
  const orientacao = [
    "Abra cada imagem e valide: nitidez, resolução (>= ~1024px no lado maior), iluminação neutra, sem oclusão, mesmo sujeito em todas.",
    unlabeled ? `${unlabeled} foto(s) sem ângulo: rotule via entity_update (addPhotos com angle) após olhar.` : "",
    "Depois grave a descrição canônica com entity_update.",
    faltando.length ? `Faltando: ${faltando.join(", ")} (peça ao usuário ou cubra com âncoras geradas).` : "",
    !fotos.length ? "Sem fotos: aceitável para entidade só textual, mas a consistência visual será menor." : "",
  ].filter(Boolean).join(" ");
  return { entityId: e.id, type: e.type, descricaoCanonica: !!e.description.trim(), fotos, checklistAngulos, faltando, orientacao };
}

/** Registra uma âncora gerada (copiada para anchors/<id>/) ou aprova (approved:true) / rejeita (approved:false + rejectionNote) uma existente (sem path). */
export async function setAnchor(dir: string, id: string, a: {
  anchorId?: string; kind?: Anchor["kind"]; path?: string; angle?: string; prompt?: string; approved?: boolean; rejectionNote?: string; approvalNote?: string;
}): Promise<Anchor> {
  const cast = await mustCast(dir);
  const e = find(cast, id);
  const existing = a.anchorId ? e.anchors.find((x) => x.id === a.anchorId) : undefined;
  let anchor: Anchor;
  if (!a.path) {
    if (!existing) throw new Error(a.anchorId ? `Âncora "${a.anchorId}" não existe em "${id}".` : "Informe path (nova âncora) ou anchorId existente.");
    if (a.approved === true) { existing.status = "approved"; existing.rejectionNote = undefined; existing.approvalNote = datedNote(a.approvalNote); }
    else if (a.approved === false) {
      if (!a.rejectionNote?.trim()) throw new Error("Rejeitar exige rejectionNote (ex.: \"rosto mudou\"); use anchor_reject para regerar com a correção.");
      existing.status = "rejected"; existing.rejectionNote = a.rejectionNote.trim();
      existing.approvalNote = datedNote(a.approvalNote ?? a.rejectionNote) ?? existing.approvalNote;
    }
    if (a.angle) existing.angle = normalizeAngle(a.angle);
    anchor = existing;
  } else {
    const kind = a.kind ?? existing?.kind ?? "other";
    const newPath = await copyUnique(a.path, path.join(dir, "anchors", id));
    anchor = Anchor.parse({
      id: a.anchorId ?? `${kind}-${e.anchors.filter((x) => x.kind === kind).length + 1}`, kind, path: newPath,
      angle: normalizeAngle(a.angle) ?? (kind === "sheet" ? "sheet" : undefined), prompt: a.prompt,
      status: a.approved ? "approved" : "pending", approvalNote: datedNote(a.approvalNote),
    });
    if (existing) Object.assign(existing, anchor); else e.anchors.push(anchor);
  }
  await writeCast(dir, cast);
  return anchor;
}
