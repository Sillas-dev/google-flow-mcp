import { promises as fs } from "node:fs";
import path from "node:path";
import type { CDPSession } from "playwright-core";

export interface FileType { ext: string; mime: string }

export function detectType(b: Buffer): FileType | null {
  const starts = (...bytes: number[]) => bytes.every((v, i) => b[i] === v);
  if (starts(0xff, 0xd8, 0xff)) return { ext: "jpg", mime: "image/jpeg" };
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { ext: "png", mime: "image/png" };
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return { ext: "webp", mime: "image/webp" };
  if (b.length >= 8 && b.toString("latin1", 4, 8) === "ftyp") return { ext: "mp4", mime: "video/mp4" };
  if (b.length >= 6 && ["GIF87a", "GIF89a"].includes(b.toString("latin1", 0, 6))) return { ext: "gif", mime: "image/gif" };
  if (starts(0x50, 0x4b, 0x03, 0x04)) return { ext: "zip", mime: "application/zip" };
  return null;
}

export async function detectFileType(file: string): Promise<FileType | null> {
  const fh = await fs.open(file, "r");
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    return detectType(buf.subarray(0, bytesRead));
  } finally { await fh.close(); }
}

const PARTIAL = /\.(crdownload|tmp|part)$/i;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Espera surgir um arquivo novo em dir (fora de `before`) e o tamanho ficar estável por stableMs. */
export async function waitForStableNewFile(
  dir: string, before: Set<string>,
  o: { timeoutMs?: number; stableMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const { timeoutMs = 120_000, stableMs = 250, pollMs = 100 } = o;
  const deadline = Date.now() + timeoutMs;
  let cand: string | null = null, lastSize = -1, since = 0;
  while (Date.now() < deadline) {
    if (o.signal?.aborted) throw new Error("download abortado");
    const all = (await fs.readdir(dir)).filter((n) => !before.has(n));
    const names = all.filter((n) => !PARTIAL.test(n));
    const partial = all.some((n) => PARTIAL.test(n));
    if (names.length && !partial) {
      const f = path.join(dir, names[0]);
      const size = (await fs.stat(f)).size;
      if (f === cand && size === lastSize && size > 0) {
        if (Date.now() - since >= stableMs) return f;
      } else { cand = f; lastSize = size; since = Date.now(); }
    } else cand = null;
    await sleep(pollMs);
  }
  throw new Error(`Nenhum download estável em ${dir} após ${timeoutMs} ms.`);
}

/** Renomeia para destBase + extensão detectada por magic bytes. */
export async function finalizeDownload(file: string, destBase: string): Promise<string> {
  const t = await detectFileType(file);
  if (!t) throw new Error(`Tipo de arquivo desconhecido (magic bytes): ${file}`);
  const dest = `${destBase}.${t.ext}`;
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.rm(dest, { force: true });
  await fs.rename(file, dest).catch(async () => { await fs.copyFile(file, dest); await fs.rm(file); });
  return dest;
}

/** Downloads via CDP Browser.setDownloadBehavior. `cdp` deve ser a sessão do browser (browser.newBrowserCDPSession()). */
export class Downloader {
  private dir: string;
  /** `dir` é normalizado com path.resolve: o Chrome no Windows ignora downloadPath com "/" (VERIFIED 2026-11-26: o download do vídeo não caía na pasta). */
  constructor(private cdp: CDPSession | null, dir: string) { this.dir = path.resolve(dir); }

  private async setBehavior() {
    await fs.mkdir(this.dir, { recursive: true });
    // Reafirmar antes de CADA download: o Chrome pode ter voltado ao padrão.
    await this.cdp?.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: this.dir, eventsEnabled: true });
  }

  async download(trigger: () => Promise<void>, destBase: string, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string> {
    await this.setBehavior();
    const before = new Set(await fs.readdir(this.dir));
    await trigger();
    const f = await waitForStableNewFile(this.dir, before, o);
    return finalizeDownload(f, destBase);
  }
}
