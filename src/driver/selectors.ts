/**
 * TODOS os seletores/rótulos do Flow ficam aqui. Rótulos bilíngues pt-BR + en (ver docs/FLOW_DRIVER_NOTES.md, seção Idiomas).
 * Marcação: `VERIFIED pt 2026-11-25` = visto no snapshot real; `UNVERIFIED` = inferido/não validado ao vivo.
 */
// VERIFIED 2026-11-25: host real = flow.google.com (projeto em /project/<uuid>)
export const FLOW_URL = process.env.FLOW_URL ?? "https://flow.google.com";
/** URL de um projeto específico (opcional): se definida, o driver abre direto nela. */
export const FLOW_PROJECT_URL = process.env.FLOW_PROJECT_URL || undefined;
export const PROJECT_URL_RE = /^https:\/\/[^/]+\/(?:fx\/[a-z-]+\/)?(?:tools\/flow\/)?project\/[0-9a-f-]{36}/i;
export const isProjectUrl = (u: string) => PROJECT_URL_RE.test(u);

export type Name = string | RegExp; // string => exact match

// ---------------------------------------------------------------- matchers bilíngues
/** Remove acentos (NFD) e põe em minúsculas: base de toda comparação textual. */
export const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const ACCENTS: Record<string, string> = { a: "aàáâãä", e: "eèéêë", i: "iìíîï", o: "oòóôõö", u: "uùúûü", c: "cç", n: "nñ" };
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Troca cada letra base por classe com variantes acentuadas (Playwright não normaliza NFD; a regex precisa fazê-lo). */
function accentify(src: string, literal: boolean): string {
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (!literal && ch === "[") { // classe [ií]: expande dentro dela, sem aninhar
      const end = src.indexOf("]", i);
      const inner = fold(src.slice(i + 1, end));
      out += `[${[...inner].map((c) => ACCENTS[c] ?? c).join("")}]`;
      i = end;
      continue;
    }
    if (!literal && ch === "\\") { out += ch + (src[++i] ?? ""); continue; } // escapes (\b, \d...) intactos
    const cls = ACCENTS[ch];
    out += cls ? `[${cls}]` : literal ? escapeRe(ch) : ch;
  }
  return out;
}
/** Nome exato (ancorado, case/acento-insensível) para qualquer uma das variantes literais. */
export const lbl = (...variants: string[]): RegExp =>
  new RegExp(`^(?:${variants.map((v) => accentify(fold(v).trim(), true)).join("|")})$`, "i");
/** Regex a partir de fontes de regex (alternativas), com acentos tolerados. Ancore você mesmo (^...$). */
export const rxl = (...sources: string[]): RegExp =>
  new RegExp(sources.map((x) => `(?:${accentify(fold(x), false)})`).join("|"), "i");
/** Testa um matcher contra um texto (usado em testes e detecção de estado por texto). */
export const nameMatches = (m: Name, text: string): boolean =>
  typeof m === "string" ? fold(m) === fold(text.trim()) : m.test(text) || m.test(fold(text));

export const SEL = {
  // VERIFIED 2026-11-25: ProseMirror contenteditable do prompt (1 match)
  promptBox: '[contenteditable="true"].ProseMirror, [contenteditable="true"][role="textbox"]',
  // VERIFIED 2026-11-25: ancestral = composer (4 botões: adicionar, configurações, agente, iniciar geração)
  composerXpath: "xpath=ancestor::*[.//button][1]",
  // UNVERIFIED: backdrop dos overlays Angular CDK
  overlayBackdrop: ".cdk-overlay-backdrop",
  // VERIFIED pt 2026-11-26: painel do overlay (o popover de configurações não tem backdrop)
  overlayPane: ".cdk-overlay-pane",
  // VERIFIED pt 2026-11-26: tile = <flow-tile-container> (> flow-image-tile > img.image[data-media-id]); o ID só existe no <img> quando a mídia terminou
  tile: "flow-tile-container",
  tileIdAttr: "data-media-id",
  mediaIdAttr: "data-media-id",
  // VERIFIED pt 2026-11-26 (só leitura): slider da duração do Omni 1.2 = input[type=range] aria-label "Duração" (value = índice 0..12 => s = índice+3); o valor "Ns" aparece em .duration-slider-value
  durationRange: 'input[type="range"]',
  durationValue: ".duration-slider-value",
  // VERIFIED pt 2026-11-26: texto do popover/overlays (modelo, cotação "A geração vai usar N créditos")
  overlayContainer: ".cdk-overlay-container",
  // UNVERIFIED (fallback; o saldo real está no dialog de conta, ver ROLE.account): aria-label contendo credit/crédito (pt "créditos" não contém "credit": 2 seletores)
  creditsBadge: '[aria-label*="credit" i], [aria-label*="crédit" i], [data-testid*="credit" i]',
} as const;

// Cada matcher casa en e pt. Comentário por linha: estado de verificação das variantes.
export const ROLE = {
  // pt VERIFIED pt 2026-11-25: "Iniciar geração"; en UNVERIFIED; "Gerar" UNVERIFIED pt (inferido)
  generate: { role: "button", name: rxl(String.raw`^(generate|create)\b`, "^iniciar geração$", String.raw`^gerar\b`) },
  // pt VERIFIED pt 2026-11-26: radios "Imagem"/"Vídeo" dentro do popover "Gatilho de configurações" (NÃO são tabs do composer); en UNVERIFIED
  modeImage: { role: "radio", name: lbl("Image", "Imagem", "Imagens") },
  modeVideo: { role: "radio", name: lbl("Video", "Vídeo", "Vídeos") },
  // pt VERIFIED pt 2026-11-26: no popover do gatilho (modo Vídeo) são role=radio "Frames" e "Elementos" (não tabs); en UNVERIFIED
  modeFrames: { role: "radio", name: rxl("^frames( to video)?$", "^(quadros?|frames?)( para v[ií]deo)?$") },
  modeIngredients: { role: "radio", name: rxl("^ingredients( to video)?$", "^(elementos|ingredientes)( para v[ií]deo)?$") },
  // pt VERIFIED pt 2026-11-26 (modo Frames): botões "Início" e "Fim" no composer (+ "Trocar o primeiro e o último frame"); abrem o picker "Selecione uma imagem de frame" (aba Imagens/Envios, "Fazer upload de mídia", "Incluir no comando"). en UNVERIFIED
  startFrame: { role: "button", name: rxl("^start$", "^in[ií]cio$", "^(quadro|frame) inicial") },
  endFrame: { role: "button", name: rxl("^end$", "^fim$", "^(quadro|frame) final") },
  swapFrames: { role: "button", name: lbl("Swap first and last frame", "Trocar o primeiro e o último frame") }, // pt VERIFIED pt 2026-11-26
  // pt VERIFIED pt 2026-11-26: Omni 1.1 = radios 4s/6s/8s/10s; Omni 1.2 Flash = slider (input range aria-label "Duração", 3s..15s, valor = índice 0..12 => segundos = índice + 3); Veo 3.1 = sem controle. Resolução: radios 360p (com ícone info) / 720p (sem 1080p no plano PRO)
  durationSlider: { role: "slider", name: lbl("Duration", "Duração") },
  resolution360: { role: "radio", name: rxl("^360p") },
  resolution720: { role: "radio", name: rxl("^720p") },
  // pt VERIFIED pt 2026-11-26: menu aberto por "Selecionar família de modelos": menuitems "Omni 1.2 Flash", "Omni 1.1 Flash", "Veo 3.1 - Lite", "Veo 3.1 - Fast", "Veo 3.1 - Quality" (alguns com "Disponível até 5 de dez.")
  modelPicker: { role: "button", name: lbl("Select model family", "Selecionar família de modelos") },
  // pt VERIFIED pt 2026-11-25: "Adicionar elementos à caixa de comando"; demais variantes UNVERIFIED pt (inferido)
  addMedia: { role: "button", name: rxl("add media|add reference|^add$", "^adicionar elementos", "^adicionar (mídia|referência)", "^adicionar$") },
  // pt VERIFIED pt 2026-11-26: menuitem "Enviar" do "Menu para adicionar arquivos" (menu: Enviar, Nova coleção, Criar personagem, Nova cena).
  // O picker de "Adicionar elementos à caixa de comando" tem ainda o botão "Fazer upload de mídia" (VERIFIED pt) e "Incluir no comando" (anexa o recurso).
  uploadItem: { role: "menuitem", name: rxl("upload", "^fazer upload( de mídia)?", String.raw`^enviar\b`, String.raw`^carregar\b`) },
  // pt VERIFIED 2026-11-26: picker do composer: botão "Fazer upload de mídia"; opção da lista "<arquivo> Imagem"; botão "Incluir no comando" anexa
  uploadButton: { role: "button", name: rxl("^upload", "^fazer upload( de mídia)?") },
  includeInPrompt: { role: "button", name: rxl("^include in (the )?prompt", "^incluir no comando") },
  // pt "Apagar comando" VERIFIED pt 2026-11-26 (botão único do composer; limpa anexos + prompt); remove/limpar/excluir UNVERIFIED. Frame anexado: o botão "Início" vira button "Elemento de imagem"
  removeSlot: { role: "button", name: rxl(String.raw`^(remove|clear)\b`, String.raw`^(remover|limpar|excluir|apagar)\b`) },
  // pt VERIFIED pt 2026-11-25: "Gatilho de configurações" (texto: modelo, ícone de proporção, "x2"); en UNVERIFIED; "proporção" inferido
  // Popover (pt VERIFIED 2026-11-26): radios Imagem/Vídeo; 16:9, 4:3, 1:1, 3:4, 9:16; botão "Selecionar família de modelos"; "Nível de raciocínio" Baixo/Médio/Alto;
  // quantidade x1..x4; rodapé "A geração vai usar N créditos". Aba Vídeo (VERIFIED pt 2026-11-26): Frames/Elementos, 16:9/9:16, resolução, duração (ver modeFrames abaixo); custos em docs/FLOW_DRIVER_NOTES.md.
  settings: { role: "button", name: rxl("settings|aspect ratio", "gatilho de configurações", "^configurações$", "proporção") },
  // pt VERIFIED pt 2026-11-26: "Detalhes da conta" (botão "PRO") abre dialog "Configurações da conta" com link "N créditos do Google Flow"; fecha por "Fechar painel da conta"
  account: { role: "button", name: lbl("Account details", "Detalhes da conta") },
  closeAccount: { role: "button", name: lbl("Close account panel", "Fechar painel da conta") },
  // pt VERIFIED pt 2026-11-26: gatilho do menu Enviar/Nova coleção/...
  filesMenu: { role: "button", name: lbl("Menu to add files", "Menu para adicionar arquivos") },
  // pt VERIFIED 2026-11-26: "Mais opções" do tile (hover real) -> menuitem "Fazer o download" (hover abre submenu) -> "1K Tamanho original" | "2K Aprimorada" (upscale: NÃO usar) | "4K Aprimorada" (desabilitado)
  tileDownload: { role: "menuitem", name: rxl("^download", "^fazer o download", "^fazer download", String.raw`^baixar\b`) },
  // pt "1K Tamanho original" VERIFIED 2026-11-26 (en inferido); vídeo UNVERIFIED
  downloadImageOption: { role: "menuitem", name: rxl(String.raw`^1k\b`, "tamanho original", "^original") },
  // vídeo pt VERIFIED 2026-11-26: submenu "270p GIF animado" | "360p Tamanho original" (MP4) | "720p Aprimorada" (upscale: NÃO usar); só "Tamanho original"
  downloadVideoOption: { role: "menuitem", name: rxl("tamanho original", "^original", "original size") },
  // Rótulos de apoio (ainda não usados no fluxo; centralizados para novos recursos)
  moreOptions: { role: "button", name: lbl("More options", "Mais opções") }, // pt VERIFIED pt 2026-11-25
  reusePrompt: { role: "menuitem", name: lbl("Reuse prompt", "Reutilizar comando") }, // UNVERIFIED pt (inferido)
  addToPrompt: { role: "menuitem", name: lbl("Add to prompt", "Adicionar à caixa de comando") }, // UNVERIFIED pt (inferido)
  downloadScene: { role: "button", name: lbl("Download scene", "Baixar cena", "Fazer download da cena") }, // UNVERIFIED pt (inferido)
  trash: { role: "button", name: lbl("Trash", "Lixeira") }, // pt "Lixeira" VERIFIED pt 2026-11-25
  flowAgent: { role: "button", name: lbl("Flow agent", "Agente do Flow") }, // pt VERIFIED pt 2026-11-25
  mediaTabs: { role: "button", name: lbl("All media", "Todas as mídias", "Characters", "Personagens", "Scenes", "Cenas") }, // pt VERIFIED pt 2026-11-25
} as const;

/** Opção (role radio) dentro do popover de settings: aspect "16:9" (pt VERIFIED 2026-11-26); duração "8s" (Omni 1.1) e resolução "720p" VERIFIED pt 2026-11-26 */
export const optionName = (v: string): Name => v;
export const pickerItem = (fileName: string): Name => new RegExp(fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

/** Detecção de erro/recusa por texto do tile. Configurável: FLOW_FAILED_TEXT / FLOW_POLICY_TEXT (regex extra, ex.: "foo|bar"). */
const envRx = (v: string | undefined) => (v ? [v] : []);
export const FAILED_TEXT = rxl(
  "something went wrong|generation failed|failed to generate|try again", // UNVERIFIED en
  "algo deu errado|falha na geração|falha ao gerar|não foi possível gerar|tente novamente", // UNVERIFIED pt (inferido)
  ...envRx(process.env.FLOW_FAILED_TEXT),
);
export const POLICY_TEXT = rxl(
  "violate|policy|can'?t generate|unable to generate.*(safety|policy)|blocked", // UNVERIFIED en
  "violou|violam|violação|política|(não foi possível|não posso|não consigo) gerar.*(segurança|política)|bloquead[ao]", // UNVERIFIED pt (inferido)
  ...envRx(process.env.FLOW_POLICY_TEXT),
);
export const NO_TEXT_CLAUSE = "no text, no subtitles, no watermark";
/** Quando o beat pede rótulos na tela (texto entre aspas na ação): permitir os rótulos, proibir só legenda e marca d'água. */
export const LABEL_TEXT_CLAUSE = "legible on-screen labels exactly as specified, no subtitles, no watermark";
