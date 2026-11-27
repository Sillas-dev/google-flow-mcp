import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { addEntity, createProject, listEntities, listProjects, reviewPhotos, setAnchor, updateEntity } from "./cast.js";
import { migrateLegacyCharacter, readCast, resolveProjectDir, slugify } from "./state.js";

const tmp = () => mkdtemp(path.join(os.tmpdir(), "flowcast-"));

test("slugify e resolveProjectDir", () => {
  assert.equal(slugify("Ação Épica 2!"), "acao-epica-2");
  assert.equal(resolveProjectDir("meu video", "/r"), path.join(path.resolve("/r"), "meu-video"));
  assert.equal(resolveProjectDir("D:/x/proj"), path.resolve("D:/x/proj"));
});

test("migração: character.json legado -> cast.json (personagem + estilo)", async () => {
  const dir = await tmp();
  try {
    await writeFile(path.join(dir, "character.json"), JSON.stringify({
      name: "Maria José", sourcePhotos: ["a.jpg"], canonicalDescription: "woman", characterSheet: "sheet.png",
      anchorPortraits: ["p1.png"], styleNotes: "warm light", createdAt: "2026-01-01T00:00:00Z" }));
    const cast = await readCast(dir);
    assert.deepEqual(cast!.entities.map((e) => [e.id, e.type]), [["maria-jose", "character"], ["estilo", "style"]]);
    const ch = cast!.entities[0];
    assert.equal(ch.description, "woman");
    assert.deepEqual(ch.anchors.map((a) => [a.kind, a.status]), [["sheet", "approved"], ["portrait", "approved"]]);
    await access(path.join(dir, "cast.json")); // gravado
    assert.equal(migrateLegacyCharacter({ name: "X", sourcePhotos: [], canonicalDescription: "", anchorPortraits: [], styleNotes: "", createdAt: "x" }).entities.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("projeto, entidades, fotos copiadas, review e âncoras", async () => {
  const root = await tmp(), src = await tmp();
  try {
    const { dir, slug } = await createProject("Meu Vídeo", root);
    assert.equal(slug, "meu-video");
    assert.equal((await createProject("Meu Vídeo", root)).created, false);
    assert.deepEqual((await listProjects(root)).map((p) => p.slug), ["meu-video"]);

    await writeFile(path.join(src, "f.jpg"), "x"); await writeFile(path.join(src, "p.jpg"), "yy");
    const e = await addEntity(dir, { type: "character", name: "Ana", photos: [{ path: path.join(src, "f.jpg"), angle: "frente" }, { path: path.join(src, "p.jpg"), label: "perfil" }] });
    assert.equal(e.id, "ana");
    assert.ok(e.assets[0].path.includes(path.join("assets", "ana")));
    assert.deepEqual(e.assets.map((a) => a.angle), ["front", "profile"]);
    await assert.rejects(addEntity(dir, { type: "character", name: "Ana" }), /já existe/);
    await assert.rejects(addEntity(dir, { type: "prop", name: "Z", photos: [{ path: path.join(src, "nope.jpg") }] }), /não encontrado/);

    const rev = await reviewPhotos(dir, "ana", async () => ({ width: 1024, height: 768 }));
    assert.equal(rev.fotos[0].width, 1024);
    assert.deepEqual(rev.faltando, ["3/4", "costas", "corpo inteiro", "expressões"]);
    assert.equal(rev.descricaoCanonica, false);

    await updateEntity(dir, "ana", { description: "woman, red hair", notes: { voice: "alto" }, removePhotos: [e.assets[1].path] });
    const upd = (await listEntities(dir, "character"))[0];
    assert.equal(upd.assets.length, 1);
    assert.equal(upd.notes.voice, "alto");

    await writeFile(path.join(src, "sheet.png"), "s");
    const a = await setAnchor(dir, "ana", { kind: "sheet", path: path.join(src, "sheet.png"), prompt: "p" });
    assert.equal(a.status, "pending");
    assert.equal(a.angle, "sheet");
    assert.ok(a.path.includes(path.join("anchors", "ana")));
    const ap = await setAnchor(dir, "ana", { anchorId: a.id, approved: true });
    assert.equal(ap.status, "approved");
    assert.equal(JSON.parse(await readFile(path.join(dir, "cast.json"), "utf8")).entities[0].anchors[0].status, "approved");
    await assert.rejects(setAnchor(dir, "ana", { anchorId: "nada" }), /não existe/);
    await assert.rejects(setAnchor(dir, "zz", { path: "x" }), /não existe/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(src, { recursive: true, force: true }); }
});
