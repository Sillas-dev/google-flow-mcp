import { promises as fs } from "node:fs";
import path from "node:path";
import { FlowFailure, FlowTimeout, LockError, PolicyRefusal } from "./errors.js";

export type JobKind = "image" | "video";
export type JobStatus = "queued" | "running" | "done" | "failed" | "refused" | "timeout" | "interrupted";

export interface JobRecord<P = unknown, R = unknown> {
  id: string;
  kind: JobKind;
  params: P;
  status: JobStatus;
  attempts: number;
  error?: string;
  result?: R;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface QueueOptions<P, R> {
  stateFile: string;
  runner: (job: JobRecord<P, R>, signal: AbortSignal) => Promise<R>;
  pauseMs?: () => number;
  timeouts?: Record<JobKind, number>;
  maxRetries?: number; // só para FlowFailure
  onFinish?: (job: JobRecord<P, R>) => Promise<void> | void;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_TIMEOUTS: Record<JobKind, number> = { image: 3 * 60_000, video: 12 * 60_000 };

/** Pausa aleatória entre jobs (padrão 25-70 s; FLOW_PAUSE_MIN_S / FLOW_PAUSE_MAX_S). */
export function randomPause(env: NodeJS.ProcessEnv = process.env, rnd: () => number = Math.random): number {
  const min = Number(env.FLOW_PAUSE_MIN_S ?? 25) * 1000;
  const max = Math.max(min, Number(env.FLOW_PAUSE_MAX_S ?? 70) * 1000);
  return Math.round(min + rnd() * (max - min));
}

/** Retry só para falha explícita do Flow. Timeout/recusa/qualquer outra coisa: não (pode já ter cobrado). */
export function isRetryable(e: unknown): boolean {
  return e instanceof FlowFailure;
}

export class JobQueue<P = unknown, R = unknown> {
  private jobs: JobRecord<P, R>[] = [];
  private loop: Promise<void> | null = null;
  private waiters = new Map<string, Array<() => void>>();
  private sleep: (ms: number) => Promise<void>;
  private loaded = false;

  constructor(private o: QueueOptions<P, R>) {
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try { this.jobs = JSON.parse(await fs.readFile(this.o.stateFile, "utf8")); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
    for (const j of this.jobs) {
      // Processo morreu no meio: pode ter cobrado. Nunca reexecutar sozinho.
      if (j.status === "running") { j.status = "interrupted"; j.error = "processo encerrou durante a execução; verifique o Flow antes de repetir"; }
    }
    await this.persist();
    if (this.jobs.some((j) => j.status === "queued")) this.kick();
  }

  private writing: Promise<void> = Promise.resolve();
  /** Gravações serializadas (mesmo arquivo tmp) e atômicas via rename. */
  private persist(): Promise<void> {
    this.writing = this.writing.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(this.o.stateFile), { recursive: true });
      const tmp = `${this.o.stateFile}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.jobs, null, 2), "utf8");
      await fs.rename(tmp, this.o.stateFile);
    });
    return this.writing;
  }

  list(): JobRecord<P, R>[] { return this.jobs; }
  get(id: string) { return this.jobs.find((j) => j.id === id); }
  busy() { return this.jobs.some((j) => j.status === "running"); }

  async enqueue(kind: JobKind, params: P, id = `${kind[0]}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`): Promise<JobRecord<P, R>> {
    await this.load();
    const job: JobRecord<P, R> = { id, kind, params, status: "queued", attempts: 0, createdAt: new Date().toISOString() };
    this.jobs.push(job);
    await this.persist();
    this.kick();
    return job;
  }

  /** Cancela jobs ainda na fila (nunca o que está rodando). Devolve quantos. Usado quando o saldo de créditos cai numa geração "grátis". */
  async cancelQueued(reason: string): Promise<number> {
    const q = this.jobs.filter((j) => j.status === "queued");
    for (const j of q) { j.status = "failed"; j.error = `cancelado: ${reason}`; j.finishedAt = new Date().toISOString(); }
    if (q.length) await this.persist();
    for (const j of q) { for (const w of this.waiters.get(j.id) ?? []) w(); this.waiters.delete(j.id); }
    return q.length;
  }

  /** Espera o job terminar (qualquer status final) ou o tempo acabar. Devolve o estado atual. */
  async wait(id: string, ms: number): Promise<JobRecord<P, R> | undefined> {
    const j = this.get(id);
    if (!j || this.isFinal(j)) return j;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      const list = this.waiters.get(id) ?? [];
      list.push(() => { clearTimeout(t); resolve(); });
      this.waiters.set(id, list);
    });
    return this.get(id);
  }

  private isFinal(j: JobRecord<P, R>) { return j.status !== "queued" && j.status !== "running"; }
  private kick() { if (!this.loop) this.loop = this.run().finally(() => { this.loop = null; }); }

  /** Aguarda a fila esvaziar (testes). */
  async idle() { while (this.loop) await this.loop; }

  private async run() {
    let first = true;
    for (;;) {
      const job = this.jobs.find((j) => j.status === "queued");
      if (!job) return;
      if (!first) await this.sleep(this.o.pauseMs ? this.o.pauseMs() : randomPause());
      first = false;
      await this.execute(job);
    }
  }

  private async execute(job: JobRecord<P, R>) {
    const maxRetries = this.o.maxRetries ?? 1;
    const timeoutMs = (this.o.timeouts ?? DEFAULT_TIMEOUTS)[job.kind];
    job.startedAt = new Date().toISOString();
    for (;;) {
      job.status = "running"; job.attempts++;
      await this.persist();
      const ac = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<never>((_, rej) => {
          timer = setTimeout(() => { ac.abort(); rej(new FlowTimeout(`timeout de ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
        });
        job.result = await Promise.race([this.o.runner(job, ac.signal), timeout]);
        job.status = "done"; job.error = undefined;
        break;
      } catch (e: any) {
        job.error = String(e?.message ?? e);
        if (e instanceof FlowTimeout) { job.status = "timeout"; break; }
        if (e instanceof PolicyRefusal) { job.status = "refused"; break; }
        if (isRetryable(e) && job.attempts <= maxRetries) { await this.persist(); await this.sleep(this.o.pauseMs ? this.o.pauseMs() : randomPause()); continue; }
        job.status = "failed"; break;
      } finally { clearTimeout(timer); }
    }
    job.finishedAt = new Date().toISOString();
    await this.persist();
    try { await this.o.onFinish?.(job); } catch { /* sincronização de story não pode derrubar a fila */ }
    for (const w of this.waiters.get(job.id) ?? []) w();
    this.waiters.delete(job.id);
  }
}

// ---- lock de processo único (arquivo com PID; recupera lock órfão)
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } }

export async function acquireLock(file: string): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const release = async () => { await fs.rm(file, { force: true }); };
  for (let i = 0; i < 2; i++) {
    try {
      const fh = await fs.open(file, "wx");
      await fh.writeFile(String(process.pid));
      await fh.close();
      return release;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      const pid = Number(await fs.readFile(file, "utf8").catch(() => "0"));
      if (pid === process.pid) return release;
      if (pid && alive(pid)) throw new LockError(`Outra instância (PID ${pid}) já controla a fila; evita gasto duplicado.`);
      await fs.rm(file, { force: true }); // órfão
    }
  }
  throw new LockError("Não foi possível adquirir o lock da fila.");
}
