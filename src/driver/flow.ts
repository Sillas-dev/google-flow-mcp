import { promises as fs } from "node:fs";
import path from "node:path";
import type { Browser, CDPSession, Locator, Page } from "playwright-core";
import { connect, ensureChrome, PROJECT_ROOT } from "./chrome.js";
import { guardCost, parseCredits, parseQuote, pollValue } from "./credits.js";
import { Downloader } from "./download.js";
import { CreditGuardError, FlowFailure, PolicyRefusal, ReviewGateError, SettingsMismatchError } from "./errors.js";
import { assertFramesReviewed, type GateItem } from "../review.js";
import { aspectFromRadios, assetOptionRegex, compareExpected, modelMenuRegex, parseDurationLabel, parseTrigger, sliderIndexForSeconds, sliderKeyPresses, type VideoSpec } from "./videoSettings.js";
import { checkCostGuard } from "../pricing.js";
import { MODELS } from "../models.js";
import { FAILED_TEXT, FLOW_PROJECT_URL, FLOW_URL, isProjectUrl, NO_TEXT_CLAUSE, optionName, pickerItem, POLICY_TEXT, ROLE, SEL } from "./selectors.js";

// Toda a lógica abaixo depende de seletores UNVERIFIED (ver selectors.ts): validar com o Flow ao vivo.

type RoleSpec = { role: string; name: string | RegExp };
const byRole = (scope: Page | Locator, s: RoleSpec) =>
  scope.getByRole(s.role as any, { name: s.name, exact: typeof s.name === "string" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface TileInfo { mediaId: string | null; title: string; index: number; text: string; /** tile tem <video>/flow-video-tile (mesmo sem src ainda) */ hasVideo?: boolean }

/** ID de tile de vídeo a partir de candidatos de URL (src, currentSrc, <source>, href...): 1º http(s) estável, sem query/hash; blob:/data: são descartados. Puro. */
export function videoIdFromCandidates(cands: Array<string | null | undefined>): string | null {
  for (const c of cands) {
    const u = (c ?? "").trim();
    if (/^https?:\/\//i.test(u)) return `video:${u.split(/[?#]/)[0]}`;
  }
  return null;
}

export interface GenRequest {
  jobId: string;
  kind: "image" | "video";
  prompt: string;
  references?: string[]; // ingredients (até 3)
  firstFrame?: string;
  lastFrame?: string;
  aspect?: string; // "16:9"
  durationSec?: number;
  resolution?: string; // "720p"
  noText?: boolean;
  maxCredits?: number;
  acknowledge?: boolean;
  pollMs?: number;
  signal?: AbortSignal;
  /** Cotação ilegível barra o envio (nunca assume grátis). */
  requireQuote?: boolean;
  /** Texto que o popover de configurações deve conter (ex.: "Nano Banana 2.1"); senão barra antes de enviar. */
  expectModel?: string;
  /** caminho local -> nome de um recurso JÁ existente no projeto (ex.: "fm-ovelha3q-ref1"): anexa pelo picker em vez de reenviar. */
  reuseAssets?: Record<string, string>;
  /** Configuração de vídeo a ESCOLHER no popover (modo, aspecto, modelo, resolução, duração, quantidade) e conferir antes de enviar. */
  video?: VideoSpec;
  /** Configura, anexa e roda a guarda, mas NÃO envia (devolve a cotação). */
  dryRun?: boolean;
}
export interface GenResult { mediaId: string; title: string; quote: number | null }

/** Chave estável de tile para diff de snapshots (vídeo em andamento ainda não tem ID). */
/** Idiomas com rótulos em selectors.ts: pt* e en*. */
export const isSupportedLang = (lang: string) => /^(pt|en)(|[-_]|$)/i.test(lang.trim());

/** Seletor interno do tile pelo ID: imagem = img[data-media-id]; vídeo pronto = video[src^=...] (ID "video:<src sem query>"). Puro. */
export function mediaIdSelector(id: string): string {
  const esc = (v: string) => v.replace(/["\\]/g, "\\$&");
  return id.startsWith("video:") ? `video[src^="${esc(id.slice(6))}"]` : `img[${SEL.mediaIdAttr}="${esc(id)}"]`;
}

export const tileKey = (t: TileInfo) => t.mediaId ?? `t:${t.title}`;

/** Acha o tile por media ID; senão por título. Função pura (testável). */
export function findTile(tiles: TileInfo[], ref: { mediaId?: string | null; title?: string }): TileInfo | undefined {
  if (ref.mediaId) { const t = tiles.find((x) => x.mediaId === ref.mediaId); if (t) return t; }
  if (ref.title) return tiles.find((x) => x.title === ref.title);
  return undefined;
}

/** Tiles novos desde o snapshot ANTES do envio. Função pura (testável). */
export function newTiles(before: TileInfo[], now: TileInfo[]): TileInfo[] {
  const seen = new Set(before.flatMap((t) => [tileKey(t), `t:${t.title}`]));
  return now.filter((t) => !seen.has(tileKey(t)) && !(t.mediaId == null && seen.has(`t:${t.title}`)));
}

/** Primeiro tile novo que não é upload de referência (fm-*). Função pura (testável). */
export function pickFreshTile(before: TileInfo[], now: TileInfo[]): TileInfo | undefined {
  return newTiles(before, now).find((t) => !/^fm-/.test(t.title));
}

/** Resultado do poll: o tile novo já com media ID (pronto) ou, senão, o tile novo ainda em geração. Não depende do título. */
export function trackFresh(before: TileInfo[], now: TileInfo[], kind?: "image" | "video"): TileInfo | undefined {
  // Vídeo: ignorar tiles de imagem (o upload do quadro inicial é renomeado pelo Flow e deixa de casar com ^fm-); vídeo pronto tem ID "video:..."
  const fresh = newTiles(before, now).filter((t) => !/^fm-/.test(t.title) && !(kind === "video" && t.mediaId && !t.mediaId.startsWith("video:")));
  return fresh.find((t) => t.mediaId) ?? fresh[0];
}

export function trackedName(jobId: string, label: string, file: string) {
  return `fm-${jobId}-${label}${path.extname(file).toLowerCase()}`;
}

export function oneLine(prompt: string, noText?: boolean): string {
  let p = prompt.replace(/\s+/g, " ").trim(); // Enter envia: uma linha só
  if (noText && !/no text|no subtitles|on-screen label/i.test(p)) p += `. ${NO_TEXT_CLAUSE}`;
  return p;
}

export class FlowDriver {
  private gridUrl: string;
  private downloader: Downloader;
  /** Última leitura da guarda de vídeo (para diagnóstico/relatório). */
  lastGuard?: { quote: number | null; settingsText: string; trigger: string };

  private constructor(private page: Page, private browser: Browser, cdp: CDPSession | null, downloadDir: string) {
    this.gridUrl = page.url();
    this.downloader = new Downloader(cdp, downloadDir);
  }

  static async attach(downloadDir = path.join(PROJECT_ROOT, ".flow-tmp", "downloads")): Promise<FlowDriver> {
    await ensureChrome({ url: FLOW_PROJECT_URL ?? FLOW_URL });
    const browser = await connect();
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find((p) => p.url().startsWith(FLOW_URL)) ?? (await ctx.newPage());
    if (!page.url().startsWith(FLOW_URL)) await page.goto(FLOW_PROJECT_URL ?? FLOW_URL);
    else if (FLOW_PROJECT_URL && !page.url().startsWith(FLOW_PROJECT_URL)) await page.goto(FLOW_PROJECT_URL);
    const cdp = await browser.newBrowserCDPSession().catch(() => null);
    const d = new FlowDriver(page, browser, cdp, downloadDir);
    await d.ensureSupportedLanguage();
    await d.ensureProject();
    d.gridUrl = page.url();
    return d;
  }

  /** Arquivo com a última URL de projeto em que o driver trabalhou (sobrevive a reinício do MCP). */
  private static get lastProjectFile() { return path.join(process.env.FLOW_STATE_DIR ?? path.join(PROJECT_ROOT, ".flow-state"), "last-project-url.txt"); }

  /** Garante que a página está DENTRO de um projeto (composer visível). Se o Chrome ficou na lista de projetos (home), o composer não existe e todo
   *  clique em "Gatilho de configurações" estoura 30 s. Ordem: URL atual (se projeto) > FLOW_PROJECT_URL > última URL salva > projeto mais recente da lista. */
  async ensureProject() {
    const cur = this.page.url();
    if (isProjectUrl(cur)) {
      this.gridUrl = cur;
      await fs.mkdir(path.dirname(FlowDriver.lastProjectFile), { recursive: true }).catch(() => {});
      await fs.writeFile(FlowDriver.lastProjectFile, cur).catch(() => {});
      if (!(await this.promptBox.count())) await this.promptBox.waitFor({ timeout: 15_000 }).catch(() => {});
      return;
    }
    let target = FLOW_PROJECT_URL ?? (await fs.readFile(FlowDriver.lastProjectFile, "utf8").catch(() => "")).trim();
    if (!target || !isProjectUrl(target)) {
      await this.page.locator('a[href*="/project/"]').first().waitFor({ timeout: 15_000 }).catch(() => {});
      target = (await this.page.locator('a[href*="/project/"]').first().getAttribute("href").catch(() => null)) ?? "";
      if (target.startsWith("/")) target = new URL(target, this.page.url()).toString();
    }
    if (!target || !isProjectUrl(target)) throw new Error("Chrome do Flow não está em um projeto e nenhum projeto foi encontrado: abra o projeto no Chrome dedicado (ou defina FLOW_PROJECT_URL).");
    await this.page.goto(target, { waitUntil: "domcontentloaded" });
    await this.promptBox.waitFor({ timeout: 20_000 });
    this.gridUrl = this.page.url();
    await fs.mkdir(path.dirname(FlowDriver.lastProjectFile), { recursive: true }).catch(() => {});
    await fs.writeFile(FlowDriver.lastProjectFile, this.gridUrl).catch(() => {});
  }

  async close() { await this.browser.close().catch(() => {}); } // só desconecta do CDP; o Chrome continua

  // ------------------------------------------------------------ idioma / overlays
  /** Aceita lang pt* ou en* sem recarregar (rótulos bilíngues em selectors.ts). Outro idioma: recarrega com ?hl=en.
   *  FLOW_FORCE_EN=1 força inglês mesmo em pt. */
  async ensureSupportedLanguage() {
    const getLang = () => this.page.evaluate(() => document.documentElement.lang || "").then((l) => l.toLowerCase());
    const forceEn = process.env.FLOW_FORCE_EN === "1";
    const lang = await getLang();
    if (forceEn ? lang.startsWith("en") : isSupportedLang(lang)) return;
    const u = new URL(this.page.url());
    u.searchParams.set("hl", "en");
    await this.page.goto(u.toString(), { waitUntil: "domcontentloaded" });
    const again = await getLang();
    if (!again.startsWith("en")) throw new Error(`Flow não ficou em inglês (lang=${again}); ajuste a conta/idioma.`);
  }

  /** Fecha overlays CDK clicando no backdrop (Escape nem sempre fecha). */
  async closeOverlays() {
    for (let i = 0; i < 5; i++) {
      const bd = this.page.locator(SEL.overlayBackdrop).last();
      if (await bd.count()) { await bd.click({ position: { x: 4, y: 4 }, force: true }).catch(() => {}); await sleep(200); continue; }
      // Popover de configurações = <div popover="manual"> SEM backdrop (VERIFIED pt 2026-11-26): só Escape fecha; deixá-lo aberto faz o próximo clique no gatilho FECHÁ-LO.
      if (!(await this.page.locator(SEL.overlayPane).count())) return;
      await this.page.keyboard.press("Escape");
      await sleep(250);
    }
  }

  // ------------------------------------------------------------ composer
  private get promptBox() { return this.page.locator(SEL.promptBox).first(); }
  /** Tudo é escopado ao composer (ancestral da caixa de prompt) para não pegar botões da grade. */
  private get composer() { return this.promptBox.locator(SEL.composerXpath); }

  private async setPrompt(text: string) {
    await this.promptBox.click();
    await this.page.keyboard.press("Control+A");
    await this.page.keyboard.press("Delete");
    await this.page.keyboard.insertText(text);
    const got = ((await this.promptBox.innerText()) ?? "").replace(/\s+/g, " ").trim();
    if (got !== text) throw new Error("Prompt não foi preenchido corretamente na caixa ProseMirror.");
  }

  private async clearPrompt() {
    try {
      await this.promptBox.click({ timeout: 2000 });
      await this.page.keyboard.press("Control+A");
      await this.page.keyboard.press("Delete");
    } catch { /* melhor esforço */ }
  }

  /** Abre o popover "Gatilho de configurações" e escolhe um radio (Imagem/Vídeo, 16:9, x2...). VERIFIED pt: as opções são role=radio. */
  private async pickOption(name: string | RegExp) {
    await byRole(this.composer, ROLE.settings).click();
    const o = typeof name === "string" ? { name: optionName(name), exact: true } : { name };
    // Corrida (VERIFIED pt 2026-11-26): o popover renderiza depois do clique no gatilho; sem esperar, o `.or(button)` casava o botão "Vídeos" da barra lateral
    // (filtra a grade e NÃO troca o modo). Espera os radios aparecerem e só cai para botão se nenhum radio/opção casar.
    await this.page.getByRole("radiogroup").first().waitFor({ timeout: 8000 }).catch(() => {});
    const strict = this.page.getByRole("radio", o).or(this.page.getByRole("menuitemradio", o)).or(this.page.getByRole("option", o));
    const opt = (await strict.count()) ? strict : this.page.getByRole("button", o);
    await opt.first().click();
    await this.closeOverlays();
  }

  private async clearSlots() {
    const rm = byRole(this.composer, ROLE.removeSlot);
    for (let i = 0; i < 6 && (await rm.count()); i++) await rm.first().click().catch(() => {});
  }

  // ------------------------------------------------------------ grade virtualizada
  /** Tile = <flow-tile-container>; o media ID está no <img data-media-id> interno (VERIFIED pt 2026-11-26). Tile em geração não tem img com ID. */
  async snapshot(): Promise<TileInfo[]> {
    return this.page.locator(SEL.tile).evaluateAll((els, attr) =>
      els.map((el, index) => {
        const e = el as HTMLElement;
        const img = e.querySelector(`img[${attr}]`);
        // Tile de vídeo pronto (VERIFIED pt 2026-11-26): <flow-video-tile><video src=".../asb/<token>">; NÃO há img[data-media-id]. O ID é o src sem query, prefixo "video:".
        // Candidatos em ordem (o src pode aparecer tarde/lazy): attr src, propriedade src/currentSrc, <source>, a[href] /asb/.
        const vid = e.querySelector("video") as HTMLVideoElement | null;
        const hasVideo = !!vid || !!e.querySelector("flow-video-tile");
        const cands = [vid?.getAttribute("src"), vid?.currentSrc, vid?.src, ...Array.from(e.querySelectorAll("video source")).map((s) => s.getAttribute("src")),
          ...Array.from(e.querySelectorAll("a[href*='/asb/']")).map((a) => a.getAttribute("href"))];
        const vsrc = cands.find((c) => !!c && /^https?:\/\//i.test(c));
        const title = (e.querySelector(".footer-title")?.textContent || "").trim().slice(0, 200) || (e.innerText || "").replace(/\s+/g, " ").trim().slice(0, 200);
        return { mediaId: img ? img.getAttribute(attr as string) : vsrc ? `video:${vsrc.split(/[?#]/)[0]}` : null, title, index, hasVideo, text: (e.innerText || "").trim().slice(0, 300) };
      }), SEL.mediaIdAttr);
  }

  private tileLocator(t: { mediaId?: string | null; title?: string }): Locator {
    if (t.mediaId) return this.page.locator(SEL.tile).filter({ has: this.page.locator(mediaIdSelector(t.mediaId)) }).first();
    return this.page.locator(SEL.tile).filter({ hasText: (t.title ?? "").slice(0, 60) }).first();
  }

  // ------------------------------------------------------------ upload de referências / frames
  /** Cópia temp com nome rastreável; sobe pelo picker do composer (VERIFIED pt 2026-11-26): opener abre o picker -> "Fazer upload de mídia" (file chooser)
   *  -> a opção "Enviando <nome>" vira "<nome> Imagem" -> clicar na opção -> "Incluir no comando" anexa ao composer. O upload também cria um tile na grade. */
  /** Arquivos já liberados pelo gate de revisão nesta geração (defesa em profundidade: uploadAsset recusa o que não passou). */
  private cleared = new Set<string>();

  private async uploadAsset(file: string, jobId: string, label: string, opener: Locator, signal?: AbortSignal): Promise<string> {
    if (!this.cleared.has(path.resolve(file))) throw new ReviewGateError(`Upload de ${file} sem passar pelo gate de revisão de quadros: nada foi enviado.`);
    const tmpDir = path.join(PROJECT_ROOT, ".flow-tmp", "uploads");
    await fs.mkdir(tmpDir, { recursive: true });
    // Sufixo único por tentativa: jobId repetido (dryRun -> real) geraria o mesmo nome e a opção antiga seria confundida com o upload novo.
    const base = trackedName(jobId, label, file);
    const ext = path.extname(base);
    const name = `${base.slice(0, base.length - ext.length)}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}${ext}`;
    const tmp = path.join(tmpDir, name);
    await fs.copyFile(file, tmp);
    await opener.click();
    const upBtn = byRole(this.page, ROLE.uploadButton).first();
    await upBtn.waitFor({ timeout: 10_000 });
    const chooser = this.page.waitForEvent("filechooser", { timeout: 15_000 });
    await upBtn.click();
    await (await chooser).setFiles(tmp);
    const opt = this.page.getByRole("option", { name: assetOptionRegex(name) });
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("abortado");
      if (await opt.count()) { await opt.first().click(); await byRole(this.page, ROLE.includeInPrompt).first().click(); return name; }
      await sleep(1000);
    }
    throw new FlowFailure(`Upload de ${name} não terminou em 90 s.`);
  }

  // ------------------------------------------------------------ geração
  /** Saldo real (VERIFIED pt): painel "Detalhes da conta" -> link "1.050 créditos do Google Flow". Só lê e fecha. */
  async readCredits(): Promise<number | null> {
    try {
      await byRole(this.page, ROLE.account).first().click({ timeout: 3000 });
      const dlg = this.page.getByRole("dialog");
      await dlg.first().waitFor({ timeout: 3000 });
      // O dialog abre antes do saldo carregar (VERIFIED pt 2026-11-26): repetir a leitura até o número aparecer.
      const n = await pollValue(() => dlg.first().innerText({ timeout: 3000 }), parseCredits, 12, 500);
      await byRole(this.page, ROLE.closeAccount).first().click({ timeout: 2000 }).catch(() => {});
      await this.closeOverlays();
      if (n != null) return n;
    } catch { await this.closeOverlays(); }
    const txt = await this.page.locator(SEL.creditsBadge).first().innerText({ timeout: 3000 }).catch(() => "");
    return parseCredits(txt);
  }

  /** Cotação (VERIFIED pt): popover de configurações mostra "A geração vai usar N créditos". Botão Gerar não mostra custo.
   *  Devolve também o texto do popover (para conferir o modelo). */
  private async quote(): Promise<{ quote: number | null; text: string; checked: string[] }> {
    let text = "";
    let checked: string[] = [];
    try {
      await byRole(this.composer, ROLE.settings).click({ timeout: 3000 });
      // A cotação carrega depois do popover abrir: repetir a leitura até aparecer (VERIFIED pt 2026-11-26).
      const q = await pollValue(async () => (text = await this.page.locator(".cdk-overlay-container").innerText({ timeout: 3000 })), parseQuote, 12, 400);
      checked = await this.checkedRadios(); // com o popover ainda aberto (o gatilho de vídeo só mostra um ícone de aspecto)
      await this.closeOverlays();
      if (q != null) return { quote: q, text, checked };
    } catch { await this.closeOverlays(); }
    const g = byRole(this.composer, ROLE.generate).first();
    const label = (await g.getAttribute("aria-label").catch(() => null)) ?? (await g.innerText().catch(() => ""));
    return { quote: parseCredits(label ?? ""), text, checked };
  }

  /** Nomes (texto) dos radios marcados (aria-checked=true) no popover aberto: modo, Frames/Elementos, aspecto, resolução, xN. */
  private async checkedRadios(): Promise<string[]> {
    return this.page.locator(".cdk-overlay-container [role=radio]").evaluateAll((els) =>
      els.filter((e) => e.getAttribute("aria-checked") === "true").map((e) => ((e.getAttribute("aria-label") || (e as HTMLElement).innerText || e.textContent || "").replace(/\s+/g, " ").trim())));
  }

  /** Restaura o gatilho (proporção, quantidade e nível de raciocínio) ao padrão do usuário. Devolve o texto do gatilho. */
  async restoreSettings(o: { aspect: string; qty: string; level?: string }): Promise<string> {
    await this.closeOverlays();
    await this.pickOption(o.aspect);
    await this.pickOption(o.qty);
    if (o.level) {
      await byRole(this.composer, ROLE.settings).click();
      const r = this.page.getByRole("radio", { name: o.level, exact: true }).first();
      if ((await r.getAttribute("aria-checked").catch(() => null)) !== "true") await r.click();
      await this.closeOverlays();
    }
    return (await byRole(this.composer, ROLE.settings).first().innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  }

  // ------------------------------------------------------------ configuração de vídeo (popover)
  /** Texto do gatilho de configurações ("Vídeo · 360p · 15s | crop | x1"). */
  private async triggerText(): Promise<string> {
    return (await byRole(this.composer, ROLE.settings).first().innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  }

  /** Botão "Selecionar família de modelos" -> menuitem pelo nome pt (VERIFIED pt 2026-11-26). Trocar de modelo pode reiniciar resolução/duração/quantidade: por isso o modelo é escolhido ANTES. */
  private async pickModel(model: VideoSpec["model"]) {
    await byRole(this.composer, ROLE.settings).click();
    await byRole(this.page, ROLE.modelPicker).first().click();
    const name = modelMenuRegex(model);
    const item = this.page.getByRole("menuitem", { name }).or(this.page.getByRole("menuitemradio", { name })).or(this.page.getByRole("option", { name }));
    await item.first().click({ timeout: 8000 });
    await this.closeOverlays();
  }

  /** Omni 1.2 Flash: slider por TECLADO (setas), valor = índice 0..12 (s = índice+3); conferido em .duration-slider-value. */
  private async setDurationSlider(sec: number) {
    const target = sliderIndexForSeconds(sec);
    await byRole(this.composer, ROLE.settings).click();
    const slider = this.page.getByRole("slider", { name: ROLE.durationSlider.name }).or(this.page.locator(SEL.durationRange)).first();
    await slider.waitFor({ timeout: 8000 });
    await slider.focus();
    for (let attempt = 0; attempt < 3; attempt++) {
      const cur = Number(await slider.inputValue());
      const step = sliderKeyPresses(cur, target);
      if (!step) break;
      for (let i = 0; i < step.count; i++) await this.page.keyboard.press(step.key);
      await sleep(150);
    }
    const shown = parseDurationLabel(await this.page.locator(SEL.durationValue).first().innerText({ timeout: 3000 }).catch(() => ""));
    await this.closeOverlays();
    if (shown !== sec) throw new SettingsMismatchError(`Slider de duração: esperado ${sec}s, lido ${shown ?? "?"}s: nada foi enviado.`);
  }

  /** Escolhe modo Vídeo, aspecto, modelo, resolução, duração e quantidade (nessa ordem: a quantidade volta a x1 ao trocar de modo/modelo). */
  private async configureVideo(spec: VideoSpec) {
    const m = MODELS[spec.model];
    await this.pickOption(ROLE.modeVideo.name);
    await this.pickOption((spec.mode === "frames" ? ROLE.modeFrames : ROLE.modeIngredients).name);
    await this.pickOption(spec.aspect);
    await this.pickModel(spec.model);
    if (m.resolutions !== "fixed" && m.resolutions.length > 1) // Omni 1.2: radios 360p/720p (o 360p tem ícone de info no nome: regex ancorada no início)
      await this.pickOption((spec.resolution === "360p" ? ROLE.resolution360 : ROLE.resolution720).name);
    if (m.duration.kind === "range") await this.setDurationSlider(spec.durationSec);
    else if (m.duration.kind === "set") await this.pickOption(`${spec.durationSec}s`); // Omni 1.1: radios 4s/6s/8s/10s
    await this.pickOption(`x${spec.variants}`); // UNVERIFIED pt: x1..x4 após trocar modelo (era x1 por padrão ao trocar de modo)
  }

  /** Lê de volta gatilho + popover + cotação e confere com o esperado e com a estimativa. Lança SettingsMismatchError/CreditGuardError. Devolve a cotação lida. */
  private async verifyVideo(spec: VideoSpec, maxCredits?: number, requireQuote?: boolean): Promise<{ quote: number | null; settingsText: string; checked: string[] }> {
    const trigger = parseTrigger(await this.triggerText());
    const { quote, text: settingsText, checked } = await this.quote();
    // Aspecto autoritativo = radio marcado no popover (o gatilho mostra só o ícone "crop_9_16"; nunca confiar só nele).
    const fromRadio = aspectFromRadios(checked);
    if (fromRadio) trigger.aspect = fromRadio;
    const cmp = compareExpected(spec, { trigger, popoverText: settingsText, quote });
    if (!cmp.ok) throw new SettingsMismatchError(`Configuração do Flow diferente do esperado (nada foi enviado): ${cmp.mismatches.join("; ")}.`);
    if (quote == null && requireQuote) throw new CreditGuardError("Cotação ilegível na UI e requireQuote=true: nada foi enviado.");
    const g = checkCostGuard({ quote, estimate: spec.expectedCredits ?? null, maxCredits });
    if (g) throw new CreditGuardError(`${g} Nada foi enviado.`);
    return { quote, settingsText, checked };
  }

  async generate(req: GenRequest): Promise<GenResult> {
    const hasFrames = !!(req.firstFrame || req.lastFrame);
    const hasIngr = !!req.references?.length;
    if (hasFrames && hasIngr) throw new Error("first/last frame e referências (ingredients) são mutuamente exclusivos no Flow.");
    if ((req.references?.length ?? 0) > 3) throw new Error("No máximo 3 referências.");
    const prompt = oneLine(req.prompt, req.noText);
    const poll = req.pollMs ?? 4000;

    // GATE DE REVISÃO (antes de tocar na UI; vale também para dryRun e scripts ad-hoc): todo quadro/imagem a subir precisa de aprovação 'pass' do sha256 atual.
    const gate: GateItem[] = [
      ...(req.firstFrame ? [{ path: req.firstFrame, role: "first" as const }] : []),
      ...(req.lastFrame ? [{ path: req.lastFrame, role: "last" as const }] : []),
      ...(req.references ?? []).map((r) => ({ path: r, role: "reference" as const })),
    ];
    await assertFramesReviewed(gate);
    this.cleared = new Set(gate.map((g) => path.resolve(g.path)));

    try {
      await this.ensureSupportedLanguage();
      await this.ensureProject();
      await this.closeOverlays();

      await this.pickOption(req.kind === "image" ? ROLE.modeImage.name : ROLE.modeVideo.name);
      await this.clearSlots();
      if (req.kind === "video" && req.video) {
        if (req.video.mode === "frames" && hasIngr) throw new Error("settings.mode=frames, mas há referências (ingredients): use mode ingredients.");
        if (req.video.mode === "ingredients" && hasFrames) throw new Error("settings.mode=ingredients, mas há first/last frame.");
        await this.configureVideo(req.video);
      } else if (req.kind === "video") {
        await this.pickOption((hasFrames ? ROLE.modeFrames : ROLE.modeIngredients).name); // radios no popover (VERIFIED pt 2026-11-26)
        await this.pickOption("x1"); // custo escala com a quantidade; o gatilho volta em x2
        if (req.aspect) await this.pickOption(req.aspect);
        if (req.durationSec) await this.pickOption(`${req.durationSec}s`);
        if (req.resolution) await this.pickOption(req.resolution);
      } else {
        if (req.aspect) await this.pickOption(req.aspect);
        await this.pickOption("x1"); // uma imagem por job (o gatilho vem em x2 por padrão; VERIFIED pt 2026-11-26)
      }

      if (hasFrames) {
        if (req.firstFrame) await this.useUpload(req.firstFrame, req.jobId, "first", byRole(this.composer, ROLE.startFrame), req.signal, req.reuseAssets?.[req.firstFrame]);
        if (req.lastFrame) await this.useUpload(req.lastFrame, req.jobId, "last", byRole(this.composer, ROLE.endFrame), req.signal, req.reuseAssets?.[req.lastFrame]);
      }
      // Frame anexado = o botão Início/Fim some e vira "Elemento de imagem" (VERIFIED pt 2026-11-26); senão nada foi anexado.
      if (req.firstFrame && (await byRole(this.composer, ROLE.startFrame).count())) throw new SettingsMismatchError("Quadro inicial não foi anexado (botão Início continua no composer): nada foi enviado.");
      if (req.lastFrame && (await byRole(this.composer, ROLE.endFrame).count())) throw new SettingsMismatchError("Quadro final não foi anexado (botão Fim continua no composer): nada foi enviado.");
      for (const [i, r] of (req.references ?? []).entries())
        await this.useUpload(r, req.jobId, `ref${i + 1}`, byRole(this.composer, ROLE.addMedia).first(), req.signal, req.reuseAssets?.[r]);

      await this.setPrompt(prompt);

      // Guarda de créditos ANTES de enviar
      let quote: number | null, settingsText: string;
      if (req.kind === "video" && req.video) {
        ({ quote, settingsText } = await this.verifyVideo(req.video, req.maxCredits, req.requireQuote));
        this.lastGuard = { quote, settingsText, trigger: await this.triggerText() };
      }
      else ({ quote, text: settingsText } = await this.quote());
      if (req.dryRun) return { mediaId: "", title: "(dryRun: nada enviado)", quote };
      if (req.expectModel && !settingsText.toLowerCase().includes(req.expectModel.toLowerCase()))
        throw new CreditGuardError(`Modelo esperado "${req.expectModel}" não aparece no popover de configurações: nada foi enviado.`);
      guardCost({ quote, maxCredits: req.maxCredits, acknowledge: req.acknowledge, assumeFreeIfUnknown: req.kind === "image", requireQuote: req.requireQuote });

      const before = await this.snapshot(); // ANTES de enviar e DEPOIS dos uploads (o upload cria tiles fm-* na grade)
      const gen = byRole(this.composer, ROLE.generate).first();
      if (await gen.count()) await gen.click(); else await this.page.keyboard.press("Enter");

      // Acha o tile novo e acompanha até ter media ID (vídeo só tem ID quando termina)
      // NÃO acompanhar por título: o tile em geração usa "NN% <prompt>" como título e o texto muda a cada poll
      // (VERIFIED pt 2026-11-26: acompanhar por título nunca reencontrava o tile e estourava o timeout com a imagem já pronta).
      for (;;) {
        if (req.signal?.aborted) throw new Error("abortado (timeout)");
        const t = trackFresh(before, await this.snapshot(), req.kind);
        if (t) {
          if (t.mediaId) return { mediaId: t.mediaId, title: t.title, quote };
          // Vídeo pronto (tem <video>) mas src ainda não renderizado: cutuca o tile (scroll + hover) para o Angular/lazy carregar o src.
          if (t.hasVideo) await this.page.locator(SEL.tile).nth(t.index).hover({ timeout: 2000 }).catch(() => {});
          if (POLICY_TEXT.test(t.text)) throw new PolicyRefusal(t.text);
          if (FAILED_TEXT.test(t.text)) throw new FlowFailure(t.text);
        }
        await sleep(poll);
      }
    } finally {
      await this.clearPrompt();
      await this.clearSlots().catch(() => {}); // "Apagar comando" (limpa quadros anexados e o prompt)
      await this.closeOverlays();
      if (this.page.url() !== this.gridUrl) await this.page.goto(this.gridUrl).catch(() => {});
    }
  }

  /** Anexa ao composer um recurso que JÁ está no projeto (picker -> opção "<nome> Imagem" -> "Incluir no comando"), sem novo upload. */
  private async attachExisting(name: string, opener: Locator) {
    await opener.click();
    const opt = this.page.getByRole("option", { name: assetOptionRegex(name) });
    await opt.first().waitFor({ timeout: 10_000 });
    await opt.first().click();
    await byRole(this.page, ROLE.includeInPrompt).first().click();
  }

  private async useUpload(file: string, jobId: string, label: string, opener: Locator, signal?: AbortSignal, existing?: string) {
    if (existing) await this.attachExisting(existing, opener);
    else await this.uploadAsset(file, jobId, label, opener, signal);
    await this.closeOverlays();
  }

  // ------------------------------------------------------------ download
  /** Hover real (page.mouse.move), botão Download do tile e opção de qualidade. */
  async download(ref: { mediaId?: string | null; title?: string }, kind: "image" | "video", destBase: string, signal?: AbortSignal): Promise<string> {
    await this.closeOverlays();
    const tile = this.tileLocator(ref);
    await tile.scrollIntoViewIfNeeded();
    const box = await tile.boundingBox();
    if (!box) throw new Error("Tile não encontrado na grade (virtualizada?).");
    return this.downloader.download(async () => {
      await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await byRole(tile, ROLE.moreOptions).first().click(); // VERIFIED pt: o download fica no menu "Mais opções" do tile
      await this.clickDownloadOption(kind);
    }, destBase, { signal });
  }

  /** Hover em "Fazer o download" abre o submenu (mat-menu animado, re-renderizado): o item "Tamanho original" fica "not stable"/detached e o click do Playwright expira (FALHOU 2026-11-27, vmwza6k6ttg7).
   *  Robusto: re-resolve o locator a cada tentativa, re-hover no pai, espera o submenu estabilizar, click com timeout curto; último recurso = teclado (ArrowRight no pai, ArrowDown até o item, Enter). */
  private async clickDownloadOption(kind: "image" | "video") {
    const optSpec = kind === "image" ? ROLE.downloadImageOption : ROLE.downloadVideoOption;
    const stableRect = async (loc: Locator) => {
      let last = "";
      for (let i = 0; i < 12; i++) {
        const r = await loc.boundingBox({ timeout: 1000 }).catch(() => null);
        const k = r ? `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}` : "";
        if (k && k === last) return r;
        last = k;
        await sleep(150);
      }
      return null;
    };
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const dl = byRole(this.page, ROLE.tileDownload).first();
        await dl.hover({ timeout: 5000 }); // hover abre o submenu de qualidade
        const opt = byRole(this.page, optSpec).first();
        await opt.waitFor({ state: "visible", timeout: 5000 });
        const r = await stableRect(opt);
        if (!r) throw new Error("submenu de download não estabilizou");
        // mouse real, em linha reta do pai para o item, sem passar por outros itens do menu
        await this.page.mouse.move(r.x + r.width / 2, r.y + r.height / 2, { steps: 4 });
        await this.page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
        return;
      } catch (e) { lastErr = e; await sleep(400); }
    }
    // fallback por teclado
    try {
      const dl = byRole(this.page, ROLE.tileDownload).first();
      await dl.focus({ timeout: 3000 });
      await this.page.keyboard.press("ArrowRight");
      await sleep(500);
      for (let i = 0; i < 6; i++) {
        const txt = await this.page.evaluate(() => document.activeElement?.textContent ?? "");
        const rx = (optSpec.name as RegExp);
        if (rx.test(txt.replace(/\s+/g, " ").trim())) { await this.page.keyboard.press("Enter"); return; }
        await this.page.keyboard.press("ArrowDown");
        await sleep(200);
      }
    } catch (e) { lastErr = e; }
    throw new Error(`Falha ao clicar na opção de download: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  }

  /** Re-encontra por media ID e baixa. */
  async downloadById(mediaId: string, kind: "image" | "video", destBase: string): Promise<string> {
    return this.download({ mediaId }, kind, destBase);
  }
}

