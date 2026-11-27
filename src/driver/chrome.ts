import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright-core";

export const CDP_HOST = "127.0.0.1";
export const CDP_PORT = Number(process.env.FLOW_CDP_PORT ?? 9333);
/** Raiz do projeto (dist/driver -> ../..). */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** NÃO usar pasta sincronizada (OneDrive/Dropbox/Drive): corrompe o perfil e vaza cookies. */
export const PROFILE_DIR = path.resolve(process.env.FLOW_PROFILE_DIR ?? path.join(PROJECT_ROOT, ".flow-profile"));

export function findChrome(): string {
  const env = process.env.CHROME_PATH;
  const candidates = [
    env,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((p): p is string => !!p);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error("Chrome não encontrado. Defina CHROME_PATH.");
  return found;
}

/** Sem --no-sandbox e sem --disable-web-security, de propósito. Debug só em loopback. */
export function buildChromeArgs(o: { profile: string; port: number; url?: string }): string[] {
  return [
    `--user-data-dir=${o.profile}`,
    `--remote-debugging-port=${o.port}`,
    `--remote-debugging-address=${CDP_HOST}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(o.url ? [o.url] : []),
  ];
}

export async function isCdpUp(port = CDP_PORT): Promise<boolean> {
  try {
    const r = await fetch(`http://${CDP_HOST}:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Anexa ao Chrome dedicado se já estiver de pé; senão lança (detached) e espera a porta. */
export async function ensureChrome(opts: { url?: string; waitMs?: number } = {}): Promise<{ launched: boolean }> {
  if (await isCdpUp()) return { launched: false };
  const child = spawn(findChrome(), buildChromeArgs({ profile: PROFILE_DIR, port: CDP_PORT, url: opts.url }), {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  const deadline = Date.now() + (opts.waitMs ?? 20_000);
  while (Date.now() < deadline) {
    if (await isCdpUp()) return { launched: true };
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Chrome não abriu a porta de debug ${CDP_PORT} a tempo.`);
}

export function connect(): Promise<Browser> {
  return chromium.connectOverCDP(`http://${CDP_HOST}:${CDP_PORT}`);
}
