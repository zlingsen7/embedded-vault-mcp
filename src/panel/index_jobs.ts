import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { ZodError } from "zod";
import { ImportConflictError } from "../ingest/import_plan.js";
import { resolveWorkerPath } from "../runtime_paths.js";
import type { IndexTask } from "./index_worker.js";

const WORKER_CLOSE_TIMEOUT_MS = 5000;

// One writer per panel. Keep the HTTP thread and its SQLite reader available during long imports.
export class IndexJobs {
  private worker?: Worker;
  private tail = Promise.resolve();
  private stopping = false;
  private closePromise?: Promise<void>;
  private queued = 0;
  private active?: IndexTask["op"];

  constructor(private readonly vaultDir: string) {}

  status() {
    return { active: this.active ?? null, queued: this.queued };
  }

  serialize<T>(operation: () => Promise<T> | T): Promise<T> {
    if (this.stopping) return Promise.reject(new Error("Panel is closing"));
    this.queued++;
    const job = this.tail.then(() => {
      this.queued--;
      return operation();
    });
    this.tail = job.then(() => {}, () => {});
    return job;
  }

  async run(task: IndexTask): Promise<unknown> {
    if (this.active) throw new Error("Concurrent panel write");
    const worker = this.worker ??= this.start();
    this.active = task.op;
    try {
      return await new Promise((resolve, reject) => {
        const cleanup = () => {
          worker.off("exit", exit);
          worker.off("message", message);
          worker.off("error", error);
        };
        const error = (err: Error) => { cleanup(); reject(err); };
        const exit = (code: number) => error(new Error("Index worker exited with code " + code));
        const message = (reply: { ok: boolean; result?: unknown; message: string; preview?: ImportConflictError["preview"]; issues?: ZodError["issues"] }) => {
          cleanup();
          if (reply.ok) resolve(reply.result);
          else if (reply.preview) reject(new ImportConflictError(reply.message, reply.preview));
          else if (reply.issues) reject(new ZodError(reply.issues));
          else reject(new Error(reply.message));
        };
        worker.once("exit", exit);
        worker.once("error", error);
        worker.once("message", message);
        try { worker.postMessage(task); } catch (err) { cleanup(); reject(err); }
      });
    } finally {
      this.active = undefined;
    }
  }

  private start() {
    const worker = new Worker(pathToFileURL(resolveWorkerPath(import.meta.url)), {
      workerData: { vaultDir: this.vaultDir }, execArgv: [],
    });
    const reset = () => { if (this.worker === worker) this.worker = undefined; };
    worker.once("error", reset);
    worker.once("exit", reset);
    return worker;
  }

  close(): Promise<void> {
    return (this.closePromise ??= this.closeOnce());
  }

  private async closeOnce(): Promise<void> {
    this.stopping = true;
    await this.tail;
    const worker = this.worker;
    if (!worker || worker.threadId === -1) {
      this.worker = undefined;
      return;
    }
    this.worker = undefined;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.off("exit", finish);
        worker.off("error", finish);
        resolve();
      };
      const forceTerminate = () => {
        void worker.terminate().catch(() => {}).finally(finish);
      };
      const timer = setTimeout(forceTerminate, WORKER_CLOSE_TIMEOUT_MS);
      timer.unref?.();

      worker.once("exit", finish);
      worker.once("error", finish);
      try {
        worker.postMessage(null);
      } catch {
        forceTerminate();
      }
    });
  }
}
