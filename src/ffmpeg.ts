import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH ?? "ffprobe";

export async function probeDuration(file: string): Promise<number> {
  const { stdout } = await run(FFPROBE, [
    "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file,
  ]);
  return parseFloat(stdout.trim());
}

async function probeFps(file: string): Promise<number> {
  const { stdout } = await run(FFPROBE, [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate",
    "-of", "default=nw=1:nk=1", file,
  ]);
  const [n, d] = stdout.trim().split("/").map(Number);
  return d ? n / d : n || 24;
}

export async function hasAudio(file: string): Promise<boolean> {
  const { stdout } = await run(FFPROBE, ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file]);
  return stdout.trim().length > 0;
}

/** Extrai um frame. at: segundos, ou "last" para o último frame. */
export async function extractFrame(video: string, out: string, at: number | "last" = "last"): Promise<string> {
  const args = ["-y"];
  if (at === "last") args.push("-sseof", "-0.1", "-i", video, "-update", "1", "-frames:v", "1", "-q:v", "2", out);
  else args.push("-ss", String(at), "-i", video, "-frames:v", "1", "-q:v", "2", out);
  await run(FFMPEG, args);
  return out;
}

/** Nº de frames de vídeo do clipe (nb_frames; fallback duração do stream de vídeo * fps). */
async function probeVideoFrames(file: string, fps: number): Promise<number> {
  const { stdout } = await run(FFPROBE, [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames,duration",
    "-of", "default=nw=1", file,
  ]);
  const nb = parseInt(/nb_frames=(\d+)/.exec(stdout)?.[1] ?? "", 10);
  if (nb > 0) return nb;
  const d = parseFloat(/duration=([\d.]+)/.exec(stdout)?.[1] ?? "");
  return Math.round((d > 0 ? d : await probeDuration(file)) * fps);
}

/** Loudness integrada (LUFS, ebur128) do áudio do clipe; null se não medível/silêncio. */
export async function probeLufs(file: string): Promise<number | null> {
  try {
    const { stderr } = await run(FFMPEG, ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128", "-f", "null", "-"], { maxBuffer: 64 * 1024 * 1024 });
    const m = [...String(stderr).matchAll(/I:\s+(-?[\d.]+)\s+LUFS/g)].pop();
    const v = m ? parseFloat(m[1]) : NaN;
    return Number.isFinite(v) && v > -70 ? v : null;
  } catch { return null; }
}

/**
 * Concatena clipes com crossfade e UMA trilha de áudio contínua.
 * - Vídeo: xfade encadeado. Overlap = overlapFrames (2-16) ou, legado, crossfadeFrames (2-4; padrão 3).
 *   trimHead/trimTail (frames) descartam o começo/fim de cada clipe ANTES do xfade: o modelo gera o último frame
 *   (Fim) ≈ primeiro do clipe seguinte (Início) e desacelera ao chegar nele — aparar remove o frame duplicado e a freada.
 * - Áudio: se audioTrack fornecido, usa-o inteiro; senão acrossfade dos áudios dos clipes (já aparados igual ao vídeo),
 *   com duração audioCrossfade (s; padrão = overlap do vídeo) e, com normalizeAudio, ganho por clipe até a loudness média (ebur128).
 *   Clipes mudos entre clipes com áudio recebem silêncio (anullsrc); se nenhum tem áudio, a saída fica muda.
 * Assume clipes com mesma resolução (fps normalizado ao do primeiro).
 */
export async function crossfadeConcat(opts: {
  clips: string[];
  out: string;
  crossfadeFrames?: number; // legado 2-4
  overlapFrames?: number; // 2-16; tem precedência sobre crossfadeFrames
  trimHead?: number; // frames a cortar do início de cada clipe (exceto o 1º é o que importa; o 1º também é aparado se >0)
  trimTail?: number; // frames a cortar do fim de cada clipe
  audioCrossfade?: number; // segundos (0.05-1.5)
  normalizeAudio?: boolean;
  audioTrack?: string;
  upscaleTo?: string; // ex.: "1920:1080" (lanczos local)
}): Promise<string> {
  const { clips, out, audioTrack, upscaleTo } = opts;
  if (clips.length === 0) throw new Error("Nenhum clipe informado");
  const frames = opts.overlapFrames !== undefined
    ? Math.min(16, Math.max(2, Math.round(opts.overlapFrames)))
    : Math.min(4, Math.max(2, opts.crossfadeFrames ?? 3));
  const fps = await probeFps(clips[0]);
  const xf = frames / fps;
  const head = Math.max(0, Math.round(opts.trimHead ?? 0));
  const tail = Math.max(0, Math.round(opts.trimTail ?? 0));
  const axf = Math.min(1.5, Math.max(0.05, opts.audioCrossfade ?? xf));
  const nFrames = await Promise.all(clips.map((c) => probeVideoFrames(c, fps)));
  const keep = nFrames.map((n) => n - head - tail);
  if (keep.some((k) => k <= frames + 1)) throw new Error("trimHead/trimTail/overlap consomem o clipe inteiro");
  const durs = keep.map((k) => k / fps);

  const inputs = clips.flatMap((c) => ["-i", c]);
  if (audioTrack) inputs.push("-i", audioTrack);
  const filters: string[] = [];
  const scale = upscaleTo ? `,scale=${upscaleTo}:flags=lanczos` : "";
  clips.forEach((_, i) => {
    const t = head || tail ? `,trim=start_frame=${head}:end_frame=${head + keep[i]}` : "";
    filters.push(`[${i}:v]fps=${fps}${t},setpts=PTS-STARTPTS,setsar=1[v${i}]`);
  });

  let vLabel = "v0";
  let acc = durs[0];
  for (let i = 1; i < clips.length; i++) {
    const next = `x${i}`;
    filters.push(`[${vLabel}][v${i}]xfade=transition=fade:duration=${xf.toFixed(4)}:offset=${(acc - xf).toFixed(4)}[${next}]`);
    acc = acc + durs[i] - xf;
    vLabel = next;
  }
  const total = acc;
  filters.push(`[${vLabel}]format=yuv420p${scale}[vout]`);

  const maps = ["-map", "[vout]"];
  if (audioTrack) {
    maps.push("-map", `${clips.length}:a`);
  } else {
    const audible = await Promise.all(clips.map(hasAudio));
    if (audible.some(Boolean)) {
      const lufs = opts.normalizeAudio ? await Promise.all(clips.map((c, i) => (audible[i] ? probeLufs(c) : null))) : [];
      const measured = lufs.filter((v): v is number => v !== null);
      const target = measured.length ? measured.reduce((a, b) => a + b, 0) / measured.length : 0;
      clips.forEach((_, i) => {
        // normaliza formato para o acrossfade aceitar fontes heterogêneas; mudos viram silêncio
        if (!audible[i]) {
          filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${durs[i].toFixed(4)},asetpts=PTS-STARTPTS[ca${i}]`);
          return;
        }
        const g = lufs[i] != null ? Math.max(-6, Math.min(6, target - (lufs[i] as number))) : 0;
        const vol = opts.normalizeAudio && Math.abs(g) > 0.05 ? `,volume=${g.toFixed(2)}dB,alimiter=limit=0.97` : "";
        const tr = `,atrim=start=${(head / fps).toFixed(4)}:end=${((head + keep[i]) / fps).toFixed(4)},asetpts=PTS-STARTPTS`;
        filters.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo${tr}${vol}[ca${i}]`);
      });
      let aLabel = "ca0";
      for (let i = 1; i < clips.length; i++) {
        filters.push(`[${aLabel}][ca${i}]acrossfade=d=${axf.toFixed(4)}:c1=qsin:c2=qsin[a${i}]`);
        aLabel = `a${i}`;
      }
      filters.push(`[${aLabel}]apad[aout]`); // se o acrossfade de áudio for maior que o do vídeo, completa com silêncio até -t
      maps.push("-map", "[aout]");
    }
  }

  const args = ["-y", ...inputs, "-filter_complex", filters.join(";"), ...maps,
    "-c:v", "libx264", "-crf", "16", "-preset", "slow", "-c:a", "aac", "-b:a", "192k"];
  args.push(audioTrack ? "-shortest" : "-t", ...(audioTrack ? [] : [total.toFixed(4)]));
  args.push(out);
  await run(FFMPEG, args, { maxBuffer: 64 * 1024 * 1024 });
  return out;
}

/** Dimensões de uma imagem via ffprobe; null se falhar. */
export async function probeImageSize(file: string): Promise<{ width: number; height: number } | null> {
  try {
    const { stdout } = await run(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", file]);
    const [w, h] = stdout.trim().split("x").map(Number);
    return w && h ? { width: w, height: h } : null;
  } catch { return null; }
}

/** Pixels RGB (rgb24, size x size, média por área) de uma imagem/primeiro frame. Base da métrica de cor do QA. */
export async function rawRgb(file: string, size = 64): Promise<Uint8Array> {
  const { stdout } = await run(FFMPEG, ["-v", "error", "-i", file, "-vf", `scale=${size}:${size}:flags=area`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
    { encoding: "buffer", maxBuffer: size * size * 3 + 1024 });
  if (stdout.length < size * size * 3) throw new Error(`ffmpeg não devolveu pixels de ${file}`);
  return new Uint8Array(stdout.buffer, stdout.byteOffset, size * size * 3);
}

/**
 * Folha de contato PNG: linhas de imagens (cada linha = lista de arquivos), células `cellW x cellH` (letterbox cinza escuro),
 * linhas mais curtas completadas com células vazias. Sem texto desenhado (evita dependência de fontes): a ordem é devolvida pelo chamador.
 */
export async function contactSheet(rows: string[][], out: string, cellW: number, cellH: number): Promise<string> {
  const cols = Math.max(...rows.map((r) => r.length));
  const files = rows.flat();
  const args = ["-y", ...files.flatMap((f) => ["-i", f])];
  const filters: string[] = [];
  const labels: string[] = [];
  files.forEach((_, i) => {
    filters.push(`[${i}:v]scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease,pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2:color=0x202020,setsar=1,format=rgb24[c${i}]`);
    labels.push(`c${i}`);
  });
  const layout: string[] = [];
  const order: string[] = [];
  let k = 0;
  rows.forEach((r, y) => {
    for (let x = 0; x < cols; x++) {
      layout.push(`${x * cellW}_${y * cellH}`);
      if (x < r.length) order.push(labels[k++]);
      else { filters.push(`color=c=0x202020:s=${cellW}x${cellH},format=rgb24[e${y}_${x}]`); order.push(`e${y}_${x}`); }
    }
  });
  if (order.length === 1) filters.push(`[${order[0]}]copy[sheet]`); // xstack exige >= 2 entradas
  else filters.push(`${order.map((l) => `[${l}]`).join("")}xstack=inputs=${order.length}:layout=${layout.join("|")}:shortest=1[sheet]`);
  args.push("-filter_complex", filters.join(";"), "-map", "[sheet]", "-frames:v", "1", out);
  await run(FFMPEG, args, { maxBuffer: 16 * 1024 * 1024 });
  return out;
}
