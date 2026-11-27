import { Beat, Cast, CastRef, type VideoSettings } from "./schemas.js";
import { splitDurations, validateDuration } from "./models.js";
import { resolveScene } from "./references.js";

export const kid = (i: number) => `K${String(i).padStart(2, "0")}`;

export interface BeatInput {
  action: string;
  cast?: Array<{ entityId: string; role?: string; angle?: string }>;
  location?: string; props?: string[]; style?: string; camera?: string;
  setting?: string; dialogueOrNarration?: string;
  allowOffscreen?: boolean; silhouetteOk?: boolean;
}

/** Nº de beats e duração de cada um a partir das settings: n = ceil(target/clip), o último leva o resto; cada duração é validada contra o modelo. */
export function planDurations(s: Pick<VideoSettings, "targetDurationSec" | "clipDurationSec" | "model">): { count: number; durations: number[]; problems: string[] } {
  const durations = splitDurations(s.targetDurationSec, s.clipDurationSec);
  const problems: string[] = [];
  durations.forEach((d, i) => { const e = validateDuration(s.model, d); if (e) problems.push(`beat ${i}: ${e}`); });
  return { count: durations.length, durations, problems };
}

/** Monta os beats (clipe N: K(N) -> K(N+1)) e valida os ids de entidade contra o cast. `beatSeconds` pode ser uma duração única ou uma por beat. */
export function planBeats(inputs: BeatInput[], beatSeconds: number | number[], cast: Cast | null): { beats: Beat[]; problems: string[] } {
  const problems: string[] = [];
  const beats = inputs.map((b, i) => {
    const beat = Beat.parse({
      index: i, durationSec: Array.isArray(beatSeconds) ? beatSeconds[i] ?? beatSeconds[beatSeconds.length - 1] ?? 10 : beatSeconds, action: b.action,
      cast: (b.cast ?? []).map((c) => CastRef.parse({ role: "", ...c })),
      location: b.location, props: b.props ?? [], style: b.style, camera: b.camera,
      setting: b.setting ?? "", dialogueOrNarration: b.dialogueOrNarration, allowOffscreen: b.allowOffscreen, silhouetteOk: b.silhouetteOk,
      firstKeyframeId: kid(i), lastKeyframeId: kid(i + 1),
    });
    const hasRefs = beat.cast.length || beat.location || beat.props.length || beat.style;
    if (hasRefs && !cast) problems.push(`beat ${i}: referencia entidades mas o projeto não tem cast.json`);
    else if (cast) for (const p of resolveScene(beat, cast).problems) problems.push(`beat ${i}: ${p}`);
    return beat;
  });
  return { beats, problems };
}
