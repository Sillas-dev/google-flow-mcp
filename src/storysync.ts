import type { FlowJob } from "./backend.js";
import type { Story } from "./schemas.js";

/** Aplica o resultado de um job ao story (puro; quem chama grava). Devolve true se algo mudou. */
export function applyJobResult(story: Story, job: FlowJob): boolean {
  const t = job.params.target;
  if (!t || t.type === "anchor") return false; // âncoras são tratadas em anchors.ts (cast.json)
  const spent = job.result?.creditsSpent ?? 0;
  if (t.type === "keyframe") {
    const k = story.keyframes.find((x) => x.id === t.id);
    if (!k) return false;
    if (job.status === "done" && job.result) k.imagePath = job.result.path;
  } else {
    const c = story.clips.find((x) => x.beatIndex === t.beatIndex);
    if (!c) return false;
    c.attempts += 1;
    if (job.status === "done" && job.result) { c.videoPath = job.result.path; c.status = "generated"; c.creditsSpent += spent; }
    else { c.status = "pending"; c.notes = `job ${job.id} ${job.status}: ${job.error ?? ""}`; }
    // timeout/interrupted podem ter cobrado: sinalizar em vez de assumir
    if (job.status === "timeout") c.notes += " (pode ter sido cobrado: confira o Flow antes de repetir)";
  }
  story.creditsSpent += spent;
  return true;
}
