import path from "node:path";
import { PROJECT_ROOT } from "./driver/chrome.js";
import { spentBetween } from "./driver/credits.js";
import { FlowDriver, type GenRequest } from "./driver/flow.js";
import type { VideoSpec } from "./driver/videoSettings.js";
import { acquireLock, JobQueue, type JobRecord } from "./driver/queue.js";

/** Interface de backend de geração trocável. Implementação atual: driver próprio da UI do Flow (Playwright via CDP). */
export interface GenerateImageOpts {
  prompt: string;
  references?: string[]; // até 3
  aspect?: string;
  maxCredits?: number;
  acknowledge?: boolean;
  requireQuote?: boolean; // cotação ilegível barra o envio
  expectModel?: string; // ex.: "Nano Banana 2.1"
  reuseAssets?: Record<string, string>; // caminho local -> nome de recurso já existente no projeto (sem reupload)
  out: string; // caminho SEM extensão ou com; a extensão real vem dos magic bytes
}
export interface GenerateVideoOpts {
  prompt: string;
  firstFrame?: string;
  lastFrame?: string;
  referenceImages?: string[]; // até 3; exclusivo com first/last frame
  aspect?: string;
  durationSec?: number;
  resolution?: string;
  noText?: boolean; // padrão true: cláusula "no text"
  maxCredits?: number;
  acknowledge?: boolean;
  /** Configuração completa a escolher/conferir no Flow (modelo, aspecto, resolução, duração, x, modo) + estimativa. */
  video?: VideoSpec;
  requireQuote?: boolean; // Veo: duração/custo só se conhecem pela cotação
  out: string;
}

export interface FlowBackend {
  generateImage(o: GenerateImageOpts): Promise<{ path: string; creditsSpent: number }>;
  generateVideo(o: GenerateVideoOpts): Promise<{ path: string; creditsSpent: number }>;
  download(remoteId: string, out: string): Promise<string>;
  credits(): Promise<{ remaining: number | null }>;
}

/** Vínculo do job com o story.json (para atualizar estado ao terminar). */
export interface AnchorTarget {
  type: "anchor"; entityId: string; request: string; anchorKind: string; angle?: string;
  prompt: string; refs: string[]; correction?: string; regenOf?: string;
}
export type JobTarget = { type: "keyframe"; id: string } | { type: "clip"; beatIndex: number } | AnchorTarget;
export interface JobParams {
  req: Omit<GenRequest, "jobId" | "signal">;
  out: string;
  projectDir?: string;
  target?: JobTarget;
}
export interface JobResult { path: string; mediaId: string; creditsSpent: number; creditsBefore: number | null; creditsAfter: number | null }
export type FlowJob = JobRecord<JobParams, JobResult>;

const stripExt = (p: string) => p.replace(/\.(png|jpe?g|webp|mp4|gif|zip)$/i, "");

export const STATE_DIR = path.resolve(process.env.FLOW_STATE_DIR ?? path.join(PROJECT_ROOT, ".flow-state"));

export class FlowDriverBackend implements FlowBackend {
  private queue?: JobQueue<JobParams, JobResult>;
  private driver?: FlowDriver;
  lastCredits: number | null = null;

  constructor(private opts: { onFinish?: (j: FlowJob) => Promise<void> | void; getDriver?: () => Promise<FlowDriver> } = {}) {}

  /** Adquire o lock de processo único e abre a fila (lazy: só quando há trabalho). */
  async ensureQueue(): Promise<JobQueue<JobParams, JobResult>> {
    if (this.queue) return this.queue;
    await acquireLock(path.join(STATE_DIR, "queue.lock"));
    this.queue = new JobQueue<JobParams, JobResult>({
      stateFile: path.join(STATE_DIR, "jobs.json"),
      runner: (job, signal) => this.run(job, signal),
      onFinish: this.opts.onFinish,
    });
    await this.queue.load();
    return this.queue;
  }

  queueIfOpen() { return this.queue; }

  private async getDriver(): Promise<FlowDriver> {
    this.driver ??= await (this.opts.getDriver ?? (() => FlowDriver.attach()))();
    return this.driver;
  }

  private async run(job: FlowJob, signal: AbortSignal): Promise<JobResult> {
    const p = job.params;
    try {
      const d = await this.getDriver();
      const before = await d.readCredits();
      const res = await d.generate({ ...p.req, jobId: job.id, signal });
      const file = await d.download({ mediaId: res.mediaId, title: res.title }, p.req.kind, stripExt(p.out), signal);
      const after = await d.readCredits();
      this.lastCredits = after ?? this.lastCredits;
      const spent = spentBetween(before, after) ?? res.quote ?? 0;
      return { path: file, mediaId: res.mediaId, creditsSpent: spent, creditsBefore: before, creditsAfter: after };
    } catch (e: any) {
      if (!(e?.name === "FlowFailure" || e?.name === "PolicyRefusal" || e?.name === "CreditGuardError")) this.driver = undefined; // reanexa na próxima
      throw e;
    }
  }

  async submitImage(o: GenerateImageOpts, extra: Pick<JobParams, "projectDir" | "target"> = {}): Promise<string> {
    const q = await this.ensureQueue();
    const j = await q.enqueue("image", {
      req: { kind: "image", prompt: o.prompt, references: o.references, aspect: o.aspect, maxCredits: o.maxCredits, acknowledge: o.acknowledge, requireQuote: o.requireQuote, expectModel: o.expectModel, reuseAssets: o.reuseAssets },
      out: o.out, ...extra,
    });
    return j.id;
  }

  async submitVideo(o: GenerateVideoOpts, extra: Pick<JobParams, "projectDir" | "target"> = {}): Promise<string> {
    const q = await this.ensureQueue();
    const j = await q.enqueue("video", {
      req: {
        kind: "video", prompt: o.prompt, firstFrame: o.firstFrame, lastFrame: o.lastFrame, references: o.referenceImages,
        aspect: o.aspect, durationSec: o.durationSec, resolution: o.resolution, noText: o.noText ?? true,
        maxCredits: o.maxCredits, acknowledge: o.acknowledge, video: o.video, requireQuote: o.requireQuote,
      },
      out: o.out, ...extra,
    });
    return j.id;
  }

  private async finish(id: string): Promise<{ path: string; creditsSpent: number }> {
    const q = await this.ensureQueue();
    for (;;) {
      const j = await q.wait(id, 30_000);
      if (!j) throw new Error(`job ${id} não existe`);
      if (j.status === "done") return { path: j.result!.path, creditsSpent: j.result!.creditsSpent };
      if (j.status !== "queued" && j.status !== "running") throw new Error(`job ${id} terminou como ${j.status}: ${j.error ?? ""}`);
    }
  }

  async generateImage(o: GenerateImageOpts) { return this.finish(await this.submitImage(o)); }
  async generateVideo(o: GenerateVideoOpts) { return this.finish(await this.submitVideo(o)); }

  async download(remoteId: string, out: string): Promise<string> {
    await this.ensureQueue();
    const d = await this.getDriver();
    const kind = /\.mp4$/i.test(out) ? "video" : "image";
    return d.downloadById(remoteId, kind, stripExt(out));
  }

  /** Lê o saldo na UI; se há job rodando, devolve o último saldo conhecido (não mexe na página). */
  async credits(): Promise<{ remaining: number | null }> {
    if (this.queue?.busy()) return { remaining: this.lastCredits };
    const d = await this.getDriver();
    this.lastCredits = (await d.readCredits()) ?? this.lastCredits;
    return { remaining: this.lastCredits };
  }
}
