import { ensureChrome, PROFILE_DIR, CDP_PORT } from "./driver/chrome.js";
import { FLOW_PROJECT_URL, FLOW_URL } from "./driver/selectors.js";

// Só abre a janela do Chrome dedicado. O login é 100% manual: este script nunca digita senha.
const { launched } = await ensureChrome({ url: FLOW_PROJECT_URL ?? FLOW_URL });
console.log(launched ? "Chrome dedicado aberto." : `Chrome dedicado já estava aberto (porta ${CDP_PORT}).`);
console.log(`Perfil: ${PROFILE_DIR}`);
console.log("Faça login manualmente na janela e deixe-a aberta. A sessão fica salva no perfil.");
