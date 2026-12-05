import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { executionOutcome } from "../../../packages/protocol/src/execution-outcome.ts";
import { correlationHash } from "../../../packages/protocol/src/diagnostic-context.ts";
import type { AgentClient, AgentEndpointContext } from "./agent-client.ts";

import { classifyToolEffect, isObservationFailureKind, observationFailureKind, readOnlyTools, toolEffectContract, type ToolEffect } from "./tool-effects.ts";
const identity = z.enum(["owner", "root", "interactive"]);
const contextKeepReference = z.object({ projectId: z.string().uuid(), taskId: z.string().uuid(), runId: z.string().uuid() });
export const jobReferenceSchema = z.object({ device: z.string().max(256), identity, jobId: z.string().min(1).max(256) }).strict();
export type JobReference = z.infer<typeof jobReferenceSchema>;
const sameJob = (a: JobReference, b: JobReference) => a.device === b.device && a.identity === b.identity && a.jobId === b.jobId;
const eventSchema = z.object({ stage: z.enum(["handler_started", "agent_dispatch", "agent_response", "handler_returned"]), at: z.string().datetime(), device: z.string().max(256).optional(), identity: identity.optional(), successful: z.boolean().optional() }).strict();
const operationSchema = z.object({
  version: z.literal(1), traceId: z.string().uuid(), controllerInstanceId: z.string().uuid(), tool: z.string().max(128),
  diagnosticScopeId: z.string().uuid().optional(), associationSource: z.enum(["explicit", "contextkeep_task"]).optional(), requestHash: z.string().length(64).optional(), sessionHash: z.string().length(64).optional(),
  contextKeep: contextKeepReference.optional(),
  startedAt: z.string().datetime(), updatedAt: z.string().datetime(), state: z.enum(["running", "returned", "unknown"]),
  terminalJobs: z.array(jobReferenceSchema).max(64).optional(),
  events: z.array(eventSchema).max(128), eventsPartial: z.boolean(), jobs: z.array(jobReferenceSchema).max(64), jobsPartial: z.boolean(),
  requestSucceeded: z.boolean().optional(), executionOutcome: z.string().max(32).optional(), exitCode: z.number().int().nullable().optional(),
  callerDisconnected: z.boolean().optional(), clientAcceptance: z.literal("unknown"), effectVerification: z.literal("unverified"),
  recoveryId: z.string().uuid().optional(),
  failure: z.object({ kind: z.string().max(64).optional(), agentCode: z.string().max(64).optional(), status: z.number().int().optional() }).strict().optional(),
  terminationReason: z.string().max(128).optional(),
  terminationVerified: z.boolean().optional(),
  persistence: z.enum(["confirmed", "unconfirmed"]).optional(),
}).strict();
export type ObservedOperation = z.infer<typeof operationSchema>;
const markedReadFailure = (record: ObservedOperation) => record.requestSucceeded === false &&
  toolEffectContract(record.tool) !== "effectful" && isObservationFailureKind(record.failure?.kind);

/** Read-only assessment, never a migration. Historical mixed calls have no
 * arguments, so their effect cannot be recovered from a tool name or error.
 * A candidate still requires the deployed contract/version to be reviewed.
 */
export function assessHistoricalReadFailure(value: unknown) {
  const parsed = operationSchema.safeParse(value);
  if (!parsed.success) return { disposition: "protected", reason: "invalid_record" } as const;
  const record = parsed.data;
  const result = (disposition: "candidate" | "protected" | "not_applicable", reason: string) => ({ disposition, reason, tool: record.tool });
  if (record.state !== "unknown" || record.requestSucceeded !== false) return result("not_applicable", "not_failed_unknown");
  if (toolEffectContract(record.tool) !== "read") return result("protected", "requires_per_call_evidence");
  if (record.persistence === "unconfirmed" || record.eventsPartial || record.jobsPartial) return result("protected", "incomplete_evidence");
  if (record.jobs.length || record.terminalJobs?.length) return result("protected", "job_references");
  if (!record.events.some(event => event.stage === "handler_returned")) return result("protected", "no_handler_return");
  if (record.executionOutcome !== undefined || record.terminationReason !== undefined || record.terminationVerified !== undefined) return result("protected", "execution_evidence");
  return result("candidate", "static_read_contract_requires_deployment_review");
}
type CurrentOperation = { observer: OperationObserver; traceId: string };
export const operationContext = new AsyncLocalStorage<CurrentOperation>();
export const consoleReadTools = new Set(["open_remote_control_console", "dashboard_snapshot", "dashboard_doctor", "operation_inspect"]);
const historySchema = z.object({
  since: z.string().datetime(), legacyGap: z.boolean(), lastCapacityEvictionAt: z.string().datetime().nullable(),
  expired: z.number().int().nonnegative().safe(),
  days: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    started: z.number().int().nonnegative().safe(),
    succeeded: z.number().int().nonnegative().safe(),
    failed: z.number().int().nonnegative().safe(),
  }).strict()).max(8),
}).strict();
const coverageFileSchema = z.object({
  history: historySchema.optional(),
  faults: z.array(z.enum(["coverage_persistence_failed", "coverage_unavailable", "unrecognized_journal_entry", "journal_capacity_or_invalid_entry", "journal_corrupt", "temporary_reconciliation_required", "journal_unavailable", "journal_write_failed", "journal_capacity", "journal_update_over_budget"])).max(10),
  counters: z.object({ admissionRefused: z.number().int().nonnegative().safe(), persistenceFailures: z.number().int().nonnegative().safe(), compacted: z.number().int().nonnegative().safe(), evicted: z.number().int().nonnegative().safe(), recoveredTemporaries: z.number().int().nonnegative().safe() }).strict(),
}).strict();

/** An additive metadata index, not an executor or a replacement for job journals.
 * Every write is bounded and failure is reported as partial coverage, never as
 * a reason to fail/replay the user's operation. One controller owns a directory.
 */
export class OperationObserver {
  readonly controllerInstanceId = randomUUID();
  private readonly entries = new Map<string, ObservedOperation>();
  // Retain only the classification, never the arguments. The entry bound also
  // bounds this map; keeping it through late disconnects avoids reclassifying a
  // mixed read as an effectful call when finish is invoked a second time.
  private readonly effects = new Map<string, ToolEffect>();
  private readonly sizes = new Map<string, number>();
  private readonly faults = new Set<string>();
  private totalBytes = 0;
  private untrackedBytes = 0;
  private nextPruneAt = 0;
  private history: z.infer<typeof historySchema> = {
    since: new Date().toISOString(), legacyGap: false, lastCapacityEvictionAt: null, expired: 0, days: [],
  };
  private count(field: "started" | "succeeded" | "failed") {
    const date = new Date().toISOString().slice(0, 10);
    let day = this.history.days.find(value => value.date === date);
    if (!day) { day = { date, started: 0, succeeded: 0, failed: 0 }; this.history.days.push(day); }
    day[field]++;
    this.history.days = this.recentDays();
  }
  private recentDays() {
    const cutoff = new Date(Date.now() - 6 * 86400_000).toISOString().slice(0, 10);
    return this.history.days.filter(value => value.date >= cutoff).sort((a,b) => a.date.localeCompare(b.date)).slice(-7);
  }
  private counters = { admissionRefused: 0, persistenceFailures: 0, compacted: 0, evicted: 0, recoveredTemporaries: 0 };
  private canRetire(record: ObservedOperation) {
    const returned = record.state === "returned" || record.events.some(e => e.stage === "handler_returned") &&
      ["job_wait", "job_status", "job_output", "job_output_since"].includes(record.tool);
    const needsLocator = ["job_start", "job_start_many", "project_run", "deploy_run", "batch_exec", "process_start", "pty_start"].includes(record.tool);
    return record.persistence !== "unconfirmed" && returned && (!needsLocator || record.jobs.length > 0 || !record.events.some(e => e.stage === "agent_dispatch")) && !record.jobsPartial && record.jobs.every(job => record.terminalJobs?.some(t => sameJob(job, t))) &&
      (record.jobs.length > 0 || record.requestSucceeded === true || readOnlyTools.has(record.tool) || markedReadFailure(record) || !record.events.some(e => e.stage === "agent_dispatch"));
  }
  private async remove(id: string) {
    if (this.directory) await fs.unlink(path.join(this.directory, `${id}.json`)).catch(error => { if (error.code !== "ENOENT") throw error; });
    this.entries.delete(id); this.effects.delete(id); this.totalBytes -= this.sizes.get(id) ?? 0; this.sizes.delete(id);
  }
  // Routine successful unscoped inventory probes are reconstructible reads.
  // Prefer evicting their detail under pressure, not failures, scoped evidence,
  // job locators, or effectful operations. Keep normal time-based retention.
  private routineProbe(record: ObservedOperation) {
    return (record.tool === "devices_list" || record.tool === "capability_report") &&
      record.state === "returned" && record.requestSucceeded === true && !record.callerDisconnected &&
      !record.failure && !record.diagnosticScopeId && !record.contextKeep &&
      record.jobs.length === 0 && !record.jobsPartial && !record.eventsPartial;
  }
  private async capacity(bytes: number, exclude?: string) {
    if (this.entries.size < this.maxEntries && this.totalBytes + bytes <= this.maxBytes) return;
    for (const [id, record] of [...this.entries].sort((a,b) => Number(this.routineProbe(b[1])) - Number(this.routineProbe(a[1])) || a[1].updatedAt.localeCompare(b[1].updatedAt))) {
      if (this.entries.size < this.maxEntries && this.totalBytes + bytes <= this.maxBytes) break;
      if (id === exclude || !this.canRetire(record)) continue;
      await this.remove(id); this.counters.evicted++; this.history.lastCapacityEvictionAt = new Date().toISOString();
    }
  }
  private async saveHealth() {
    if (!this.directory) return;
    const file = path.join(this.directory, "coverage.json");
    const temporary = `${file}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify({ faults: [...this.faults], counters: this.counters, history: this.history }), { mode: 0o600 });
      await fs.rename(temporary, file);
    } catch { this.faults.add("coverage_persistence_failed"); }
  }
  coverage(id?: string) {
    let oldestRetainedAt: string | null = null, newestRetainedAt: string | null = null;
    for (const row of this.entries.values()) {
      if (!oldestRetainedAt || row.startedAt < oldestRetainedAt) oldestRetainedAt = row.startedAt;
      if (!newestRetainedAt || row.startedAt > newestRetainedAt) newestRetainedAt = row.startedAt;
    }
    const gapAt = this.history.lastCapacityEvictionAt ?? (this.history.legacyGap ? this.history.since : null);
    const historyHasGaps = Boolean(gapAt && Date.now() - Date.parse(gapAt) < this.retentionMs);
    return { partial: this.faults.size > 0 || historyHasGaps || id !== undefined && this.entries.get(id)?.persistence === "unconfirmed",
      historyHasGaps, retentionMs: this.retentionMs, oldestRetainedAt, newestRetainedAt,
      collectionStartedAt: this.history.since,
      completeSince: this.faults.size ? null : this.history.lastCapacityEvictionAt ?? this.history.since,
      lastCapacityEvictionAt: this.history.lastCapacityEvictionAt,
      legacyCoverageUnknown: this.history.legacyGap, expiredEntries: this.history.expired,
      dailySummary: structuredClone(this.recentDays()),
      summarySemantics: "Current UTC date plus six preceding dates of observed start/return; best-effort metadata counters since collectionStartedAt, not workload success or full historical availability.",
      faults: [...this.faults], counters: { ...this.counters }, totalKnown: this.entries.size, retainedBytes: this.totalBytes, untrackedBytes: this.untrackedBytes,
      maxEntries: this.maxEntries, maxBytes: this.maxBytes, saturated: this.entries.size >= this.maxEntries || this.totalBytes >= this.maxBytes,
      persistence: this.directory ? "metadata_journal" : "controller_memory",
      ...(id ? { observationPersistence: this.entries.get(id)?.persistence ?? "unconfirmed" } : {}),
      scope: "Observed handler calls only; association is client-declared; job state must be read from its agent." };
  }
  /** Routine receipts keep safety facts; open_remote_control_console exposes full coverage. */
  compactCoverage(id?: string) {
    const { partial, historyHasGaps, faults, persistence, observationPersistence, saturated } = this.coverage(id);
    return { partial, historyHasGaps, faults, persistence, ...(id ? { observationPersistence } : {}), saturated,
      detailsTool: "open_remote_control_console" as const };
  }
  private queue: Promise<void> = Promise.resolve();
  private readonly ready: Promise<void>;
  readonly directory: string | undefined;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly retentionMs: number;
  constructor(directory?: string, maxEntries = 20_000, maxBytes = 64 * 1024 * 1024, retentionMs = 7 * 86400_000) {
    this.directory = directory; this.maxEntries = maxEntries; this.maxBytes = maxBytes; this.retentionMs = retentionMs;
    this.ready = this.load();
  }
  private async load() {
    if (!this.directory) return;
    try {
      if (!path.isAbsolute(this.directory)) throw new Error("absolute directory required");
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const files = await fs.readdir(this.directory);
      try {
        const file = path.join(this.directory, "coverage.json");
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) throw new Error("invalid coverage file");
        const handle = await fs.open(file, "r");
        let saved;
        try {
          const buffer = Buffer.alloc(16385);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          if (bytesRead > 16384) throw new Error("coverage file too large");
          saved = coverageFileSchema.parse(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
        } finally { await handle.close(); }
        for (const fault of saved.faults) this.faults.add(fault);
        this.counters = saved.counters;
        this.history = saved.history ?? { ...this.history, legacyGap: saved.counters.evicted > 0 || saved.counters.admissionRefused > 0 };
      } catch (error: any) { if (error.code !== "ENOENT") this.faults.add("coverage_unavailable"); }
      const temporaries: string[] = [];
      for (const file of files) {
        if (file === "coverage.json" || file === "coverage.json.tmp") continue;
        if (/^[a-f0-9-]{36}\.json\.[a-f0-9-]{36}\.tmp$/.test(file)) { temporaries.push(file); continue; }
        if (!/^[a-f0-9-]{36}\.json$/.test(file)) { this.faults.add("unrecognized_journal_entry"); continue; }
        const stat = await fs.lstat(path.join(this.directory, file));
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024 || this.entries.size >= this.maxEntries) { this.untrackedBytes += stat.size; this.faults.add("journal_capacity_or_invalid_entry"); continue; }
        try {
          const record = operationSchema.parse(JSON.parse(await fs.readFile(path.join(this.directory, file), "utf8")));
          if (`${record.traceId}.json` !== file) throw new Error("reference mismatch");
          if (record.state === "running") record.state = "unknown";
          record.persistence = "confirmed";
          this.entries.set(record.traceId, record);
          this.sizes.set(record.traceId, stat.size);
          this.totalBytes += stat.size;
        } catch { this.untrackedBytes += stat.size; this.faults.add("journal_corrupt"); }
      }
      // A fsynced temporary may contain the only job locator. Merge references
      // conservatively before replacing/removing anything, never infer execution.
      for (const file of temporaries) {
        try {
          const location = path.join(this.directory, file);
          const stat = await fs.lstat(location);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024) throw new Error("invalid temporary");
          const candidate = operationSchema.parse(JSON.parse(await fs.readFile(location, "utf8")));
          if (!file.startsWith(`${candidate.traceId}.json.`)) throw new Error("reference mismatch");
          const original = this.entries.get(candidate.traceId);
          const merged = structuredClone(original ?? candidate);
          let overflow = false;
          for (const job of candidate.jobs) if (!merged.jobs.some(j => sameJob(j, job))) {
            if (merged.jobs.length < 64) merged.jobs.push(job); else { merged.jobsPartial = true; overflow = true; }
          }
          for (const terminal of candidate.terminalJobs ?? []) {
            merged.terminalJobs ??= [];
            if (merged.jobs.some(j => sameJob(j, terminal)) && !merged.terminalJobs.some(j => sameJob(j, terminal))) merged.terminalJobs.push(terminal);
          }
          merged.jobsPartial ||= candidate.jobsPartial;
          merged.recoveryId ??= candidate.recoveryId;
          merged.state = "unknown";
          merged.persistence = "unconfirmed";
          if (!original && this.entries.size >= this.maxEntries) throw new Error("capacity");
          if (await this.save(merged) === false || overflow) throw new Error("temporary requires retained capacity");
          await fs.unlink(location); this.counters.recoveredTemporaries++;
        } catch { this.faults.add("temporary_reconciliation_required"); }
      }
    } catch { this.faults.add("journal_unavailable"); }
    this.history.days = this.recentDays();
    // Startup reconciliation can evict records before any serialized operation.
    await this.saveHealth();
  }
  private serialize(action: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(action).catch(() => { this.faults.add("journal_write_failed"); this.counters.persistenceFailures++; }).then(() => this.saveHealth());
    return this.queue;
  }
  private async prune() {
    if (Date.now() < this.nextPruneAt) return;
    this.nextPruneAt = Date.now() + Math.min(60_000, this.retentionMs);
    for (const [id, record] of this.entries) {
      if (!this.canRetire(record) || Date.now() - Date.parse(record.updatedAt) < this.retentionMs) continue;
      await this.remove(id); this.history.expired++;
    }
  }
  private async save(record: ObservedOperation) {
    record.persistence = this.directory ? "unconfirmed" : "confirmed";
    let json = JSON.stringify(operationSchema.parse({ ...record, persistence: "confirmed" }));
    let bytes = Buffer.byteLength(json);
    const previous = this.sizes.get(record.traceId) ?? 0;
    if (bytes > 512 * 1024 || this.totalBytes - previous + bytes > this.maxBytes) {
      // Events are diagnostic detail; locators and completion are essential.
      record.events = record.events.filter((e, i, all) => i === 0 || e.stage === "handler_returned" || i === all.length - 1);
      record.eventsPartial = true; this.counters.compacted++;
      json = JSON.stringify(operationSchema.parse({ ...record, persistence: "confirmed" })); bytes = Buffer.byteLength(json);
      await this.capacity(Math.max(0, bytes - previous), record.traceId);
    }
    if (bytes > 512 * 1024 || !this.entries.has(record.traceId) && this.totalBytes + bytes > this.maxBytes) {
      this.faults.add("journal_capacity"); return false;
    }
    // maxBytes is an admission budget. Updates to admitted bounded records must
    // not discard effects already observed. Hard bound remains maxEntries*512KiB.
    if (this.totalBytes - previous + bytes > this.maxBytes) this.faults.add("journal_update_over_budget");
    this.totalBytes += bytes - previous;
    this.sizes.set(record.traceId, bytes);
    this.entries.set(record.traceId, record);
    if (this.directory) {
      if (!path.isAbsolute(this.directory)) throw new Error("absolute directory required");
      const file = path.join(this.directory, `${record.traceId}.json`);
      const temporary = `${file}.${randomUUID()}.tmp`;
      let handle;
      let synchronized = false, published = false;
      try {
        handle = await fs.open(temporary, "wx", 0o600);
        await handle.writeFile(json);
        await handle.sync(); synchronized = true;
        await handle.close(); handle = undefined;
        await fs.rename(temporary, file); published = true;
        if (process.platform !== "win32") {
          const directory = await fs.open(this.directory, "r");
          try { await directory.sync(); } finally { await directory.close(); }
        }
      } finally {
        await handle?.close();
        // A synchronized temporary may be the only durable locator. Preserve it
        // on publication failure for validated reconciliation at reload.
        if (published || !synchronized && handle) await fs.unlink(temporary).catch(() => {});
      }
    }
    record.persistence = "confirmed";
    return true;
  }
  async begin(tool: string, scope: unknown, requestId?: unknown, sessionId?: unknown, workflow?: unknown, effect: ToolEffect = classifyToolEffect(tool)): Promise<string | undefined> {
    await this.ready;
    let id: string | undefined;
    await this.serialize(async () => {
      await this.prune();
      await this.capacity(1024);
      if (this.entries.size >= this.maxEntries || this.totalBytes >= this.maxBytes) { this.faults.add("journal_capacity"); this.counters.admissionRefused++; return; }
      const scopeResult = z.string().uuid().safeParse(scope);
      const workflowResult = contextKeepReference.safeParse(workflow);
      const at = new Date().toISOString();
      const record: ObservedOperation = { version: 1, traceId: randomUUID(), controllerInstanceId: this.controllerInstanceId, tool,
        ...(scopeResult.success ? { diagnosticScopeId: scopeResult.data, associationSource: "explicit" as const } :
          workflowResult.success ? { diagnosticScopeId: workflowResult.data.taskId, associationSource: "contextkeep_task" as const } : {}),
        ...(workflowResult.success ? { contextKeep: workflowResult.data } : {}),
        ...(requestId === undefined ? {} : { requestHash: correlationHash(requestId) }),
        ...(sessionId === undefined ? {} : { sessionHash: correlationHash(sessionId) }),
        startedAt: at, updatedAt: at, state: "running", events: [{ stage: "handler_started", at }], eventsPartial: false, jobs: [], jobsPartial: false,
        clientAcceptance: "unknown", effectVerification: "unverified" };
      id = record.traceId;
      this.effects.set(record.traceId, effect);
      if (await this.save(record) === false) { this.effects.delete(record.traceId); id = undefined; this.counters.admissionRefused++; }
      else this.count("started");
    });
    return id;
  }
  async event(id: string, event: Omit<z.infer<typeof eventSchema>, "at">, job?: JobReference) {
    await this.serialize(async () => {
      const original = this.entries.get(id); if (!original) return;
      const record = structuredClone(original);
      record.updatedAt = new Date().toISOString();
      if (record.events.length < 128) record.events.push({ ...event, at: record.updatedAt }); else record.eventsPartial = true;
      if (job && !record.jobs.some(j => j.device === job.device && j.identity === job.identity && j.jobId === job.jobId)) {
        if (record.jobs.length < 64) {
          record.jobs.push(jobReferenceSchema.parse(job));
          // Job IDs are immutable. Carry already observed terminal evidence to
          // later output reads; EOF alone never creates such evidence.
          if ([...this.entries.values()].some(row => row.terminalJobs?.some(terminal => sameJob(job, terminal)))) {
            (record.terminalJobs ??= []).push(jobReferenceSchema.parse(job));
          }
        } else record.jobsPartial = true;
      }
      await this.save(record);
    });
  }
  async finish(id: string, result: Record<string, unknown> | undefined, requestSucceeded: boolean, disconnected: boolean, recoveryId?: string) {
    await this.serialize(async () => {
      const original = this.entries.get(id); if (!original) return;
      const record = structuredClone(original);
      record.updatedAt = new Date().toISOString(); record.state = "returned";
      const effect = this.effects.get(id) ?? classifyToolEffect(record.tool);
      if (original.requestSucceeded === undefined) this.count(requestSucceeded ? "succeeded" : "failed");
      record.requestSucceeded = requestSucceeded; record.callerDisconnected = disconnected;
      if (!requestSucceeded) record.failure = { kind: result ? "tool_result_error" : "handler_error" };
      if (record.tool === "exec" && result) { record.executionOutcome = executionOutcome(result); if (typeof result.code === "number" || result.code === null) record.exitCode = result.code; }
      if (result) {
        const safeCode = (v: unknown, max: number) => typeof v === "string" && v.length <= max && /^[a-zA-Z0-9_]+$/.test(v) ? v : undefined;
        const nestedError = result.error && typeof result.error === "object" ? result.error as Record<string, unknown> : undefined;
        const kind = safeCode(result.kind, 64) ?? (nestedError ? "domain_error" : "tool_result_error");
        const agentCode = safeCode(result.agentCode ?? nestedError?.code, 64);
        const status = typeof result.status === "number" && Number.isInteger(result.status) ? result.status : undefined;
        if (!requestSucceeded) record.failure = { ...(kind ? { kind } : {}), ...(agentCode ? { agentCode } : {}), ...(status === undefined ? {} : { status }) };
        const reason = safeCode(result.terminationReason, 128);
        if (reason) record.terminationReason = reason;
        if (typeof result.terminationVerified === "boolean") record.terminationVerified = result.terminationVerified;
      }
      // A failed observation is still a failed request; it cannot leave a write
      // effect uncertain. Keep the original category inside a bounded marker
      // and retain agentCode/status, without changing the strict v1 schema.
      if (effect === "read" && !requestSucceeded && record.failure) {
        const kind = observationFailureKind(record.failure.kind);
        if (kind) record.failure.kind = kind;
      }
      // Failed/disconnected effectful calls can leave work running after dispatch.
      // Timeouts must not relabel pure observations as uncertain write effects.
      if (effect !== "read" && (record.executionOutcome === "uncertain" || (result?.timedOut === true && result.terminationVerified !== true) ||
          ((!requestSucceeded || disconnected) && record.events.some(event => event.stage === "agent_dispatch")))) record.state = "unknown";
      if (recoveryId) record.recoveryId = recoveryId;
      if (!record.events.some(event => event.stage === "handler_returned")) {
        if (record.events.length < 128) record.events.push({ stage: "handler_returned", at: record.updatedAt }); else record.eventsPartial = true;
      }
      await this.save(record);
    });
  }
  /** Only a fresh agent status may establish that a referenced job is terminal. */
  async reconcileJob(job: JobReference, state: unknown) {
    await this.ready;
    if (!["running", "cancelling", "completed", "cancelled", "lost"].includes(String(state))) return;
    await this.serialize(async () => {
      for (const original of this.entries.values()) {
        if (!original.jobs.some(candidate => sameJob(candidate, job))) continue;
        const record = structuredClone(original);
        // Terminal evidence for an immutable job identity is monotonic: a stale
        // response arriving later cannot make a completed job active again.
        if (state !== "completed" && state !== "cancelled") continue;
        record.terminalJobs ??= [];
        if (!record.terminalJobs.some(candidate => sameJob(candidate, job))) record.terminalJobs.push(jobReferenceSchema.parse(job));
        if (record.state === "unknown" && ["job_wait", "job_status", "job_output", "job_output_since"].includes(record.tool) &&
            record.events.some(event => event.stage === "handler_returned") && !record.jobsPartial &&
            record.jobs.every(j => record.terminalJobs!.some(t => sameJob(j, t)))) record.state = "returned";
        await this.save(record);
      }
    });
  }
  async snapshot(input: { diagnosticScopeId?: string; cursor?: string; limit?: number } = {}) {
    await this.ready; await this.queue;
    const rows = [...this.entries.values()].filter(r => !input.diagnosticScopeId || r.diagnosticScopeId === input.diagnosticScopeId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.traceId.localeCompare(a.traceId));
    const limit = Math.min(50, Math.max(1, input.limit ?? 25));
    let after: { at: string; id: string } | undefined;
    if (input.cursor) after = z.object({ at: z.string().datetime(), id: z.string().uuid() }).strict().parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")));
    const remaining = after ? rows.filter(r => r.startedAt < after.at || r.startedAt === after.at && r.traceId < after.id) : rows;
    // A row count alone is not a wire-size bound. Keep exact reference/cursor
    // identity while previewing metadata that is available through inspect.
    const selected: ObservedOperation[] = [];
    const previews: Record<string, unknown>[] = [];
    let pageBytes = 0;
    for (const row of remaining.slice(0, limit)) {
      const { events, jobs, terminalJobs, ...r } = row;
      const preview = { ...structuredClone(r), ...this.observationView(row), jobs: structuredClone(jobs.slice(0, 3)),
        jobsPreview: jobs.length > 3, jobCount: jobs.length, eventCount: events.length,
        terminalJobCount: terminalJobs?.length ?? 0 };
      const bytes = Buffer.byteLength(JSON.stringify(preview));
      if (selected.length && pageBytes + bytes > 24 * 1024) break;
      selected.push(row); previews.push(preview); pageBytes += bytes;
    }
    const last = selected.at(-1);
    return { controllerInstanceId: this.controllerInstanceId, observedAt: new Date().toISOString(),
      items: previews,
      nextCursor: remaining.length > selected.length && last ? Buffer.from(JSON.stringify({ at: last.startedAt, id: last.traceId })).toString("base64url") : null,
      coverage: this.coverage() };
  }
  private observationView(record: ObservedOperation) {
    const effect = this.effects.get(record.traceId);
    const read = effect !== undefined ? effect === "read" : record.state === "returned" && (readOnlyTools.has(record.tool) || markedReadFailure(record));
    return record.requestSucceeded === false && read ? { observationOutcome: "failed" as const } : {};
  }
  /** Bounded correlation only. Never export effect keys, leases or arguments. */
  correlation(id: string) {
    const record = this.entries.get(id);
    return record ? {
      traceId: record.traceId,
      ...(record.diagnosticScopeId ? { diagnosticScopeId: record.diagnosticScopeId } : {}),
      ...(record.contextKeep ? { contextKeep: { ...record.contextKeep } } : {}),
    } : {};
  }
  async health() { await this.ready; await this.queue; return this.coverage(); }
  async inspect(id: string) {
    await this.ready; await this.queue;
    const record = this.entries.get(id);
    return record ? { ...structuredClone(record), ...this.observationView(record) } : null;
  }
}

const observers = new WeakMap<object, OperationObserver>();
export function operationsFor(client: AgentClient) {
  let observer = observers.get(client);
  if (!observer) {
    const root = process.env.RCMCP_STATE_DIR;
    const setting = (name: string, fallback: number, min: number, max: number) => {
      const value = Number(process.env[name]);
      return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
    };
    observer = new OperationObserver(root ? path.join(root, "operation-observations-v1") : undefined,
      setting("RCMCP_OBSERVATION_MAX_ENTRIES", 20_000, 100, 100_000),
      setting("RCMCP_OBSERVATION_MAX_BYTES", 64 * 1024 * 1024, 1024 * 1024, 256 * 1024 * 1024),
      setting("RCMCP_OBSERVATION_RETENTION_MS", 7 * 86400_000, 3600_000, 30 * 86400_000));
    observers.set(client, observer);
  }
  return observer;
}
export async function observeAgent(stage: "agent_dispatch" | "agent_response", device: string, context: AgentEndpointContext, successful?: boolean, jobId?: string) {
  const current = operationContext.getStore(); if (!current) return;
  const selected = context === "system" ? "root" : context === "user" ? "owner" : "interactive";
  await current.observer.event(current.traceId, { stage, device, identity: selected, ...(successful === undefined ? {} : { successful }) },
    jobId ? { device, identity: selected, jobId } : undefined);
}
