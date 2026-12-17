import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  FingerprintCalendarCell,
  FingerprintRun,
  LabRun,
  MonitorPlan,
  TokenUsage,
  UsageLedgerEntry,
} from '../types.ts';

export interface PreviewArtifact {
  id: string;
  runId: string;
  itemId: string;
  kind: 'svg' | 'html';
  code: string;
  challengeCode: string;
  createdAt: string;
}

export interface IdempotentReceipt {
  id: string;
  planId: string;
  slotKey: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  startedAt: string;
  finishedAt?: string;
  runId?: string;
  error?: string;
}

export interface PersistedState {
  schema: 'model-lab-pro-state-v1';
  runs: LabRun[];
  plans: MonitorPlan[];
  usageLedger: Record<string, UsageLedgerEntry>;
  receipts: IdempotentReceipt[];
  settings: {
    retentionMaxRuns: number;
    maskAccountsByDefault: boolean;
    visualJudgeEnabled: boolean;
    defaultJudgeTargetId?: string;
  };
  damagedNotes: string[];
}

const MAX_PREVIEW_TOTAL_BYTES = 8 * 1024 * 1024;
const DEFAULT_RETENTION_MAX_RUNS = 200;

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  const staging = `${filePath}.tmp-${randomBytes(8).toString('hex')}`;
  const fh = await open(staging, 'wx', 0o600);
  try {
    await fh.writeFile(JSON.stringify(payload, null, 2), 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await rename(staging, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      await rm(staging, { force: true }).catch(() => {});
      throw err;
    }
  }
}

export class LabStore {
  private dataDir: string;
  private previewsDir: string;
  private stateFile: string;
  private state: PersistedState;
  private previews = new Map<string, PreviewArtifact>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.previewsDir = join(dataDir, 'previews');
    this.stateFile = join(dataDir, 'state.json');
    this.state = this.defaultState();
  }

  private defaultState(): PersistedState {
    return {
      schema: 'model-lab-pro-state-v1',
      runs: [],
      plans: [],
      usageLedger: {},
      receipts: [],
      settings: {
        retentionMaxRuns: DEFAULT_RETENTION_MAX_RUNS,
        maskAccountsByDefault: false,
        visualJudgeEnabled: false,
      },
      damagedNotes: [],
    };
  }

  async load(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await mkdir(this.previewsDir, { recursive: true, mode: 0o700 });

    try {
      const raw = await readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (parsed && parsed.schema === 'model-lab-pro-state-v1') {
        this.state = {
          schema: 'model-lab-pro-state-v1',
          runs: Array.isArray(parsed.runs) ? parsed.runs : [],
          plans: Array.isArray(parsed.plans) ? parsed.plans : [],
          usageLedger: parsed.usageLedger && typeof parsed.usageLedger === 'object' ? parsed.usageLedger : {},
          receipts: Array.isArray(parsed.receipts) ? parsed.receipts : [],
          settings: {
            retentionMaxRuns: parsed.settings?.retentionMaxRuns ?? DEFAULT_RETENTION_MAX_RUNS,
            maskAccountsByDefault: Boolean(parsed.settings?.maskAccountsByDefault),
            visualJudgeEnabled: Boolean(parsed.settings?.visualJudgeEnabled),
            defaultJudgeTargetId: parsed.settings?.defaultJudgeTargetId,
          },
          damagedNotes: Array.isArray(parsed.damagedNotes) ? parsed.damagedNotes : [],
        };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        // Preserve damaged state file instead of silently overwriting
        const backup = join(this.dataDir, `state.damaged-${Date.now()}.json`);
        await rename(this.stateFile, backup).catch(() => {});
        this.state = this.defaultState();
        this.state.damagedNotes.push(`Recovered from unreadable state.json -> ${backup}`);
      }
    }

    // Load preview index metadata lazily or from disk
    try {
      const idxRaw = await readFile(join(this.previewsDir, 'index.json'), 'utf8');
      const idx = JSON.parse(idxRaw) as PreviewArtifact[];
      if (Array.isArray(idx)) {
        for (const item of idx) {
          if (item?.id && typeof item.code === 'string') {
            this.previews.set(item.id, item);
          }
        }
      }
    } catch {
      // Optional preview index
    }
  }

  async flush(): Promise<void> {
    const snapshot = structuredClone(this.state);
    const previewList = Array.from(this.previews.values());
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(async () => {
        await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
        await mkdir(this.previewsDir, { recursive: true, mode: 0o700 });
        await writeJsonAtomic(this.stateFile, snapshot);
        await writeJsonAtomic(join(this.previewsDir, 'index.json'), previewList);
      });
    await this.writeQueue;
  }

  getRuns(moduleFilter?: LabRun['module']): LabRun[] {
    const list = moduleFilter
      ? this.state.runs.filter((r) => r.module === moduleFilter)
      : this.state.runs;
    return [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getRun(id: string): LabRun | undefined {
    return this.state.runs.find((r) => r.id === id);
  }

  async upsertRun(run: LabRun): Promise<void> {
    const idx = this.state.runs.findIndex((r) => r.id === run.id);
    if (idx >= 0) {
      this.state.runs[idx] = run;
    } else {
      this.state.runs.unshift(run);
    }
    this.applyRetention();
    await this.flush();
  }

  async deleteRun(id: string): Promise<boolean> {
    const idx = this.state.runs.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    if (this.state.runs[idx].protected) {
      throw new Error('该记录已开启保护，请先取消保护再删除。');
    }
    this.state.runs.splice(idx, 1);
    for (const [pid, art] of this.previews.entries()) {
      if (art.runId === id) this.previews.delete(pid);
    }
    // NOTE: Usage ledger is intentionally NEVER rolled back on history deletion.
    await this.flush();
    return true;
  }

  async setRunProtected(id: string, isProtected: boolean): Promise<LabRun | undefined> {
    const run = this.state.runs.find((r) => r.id === id);
    if (!run) return undefined;
    run.protected = isProtected;
    await this.flush();
    return run;
  }

  private applyRetention(): void {
    const limit = Math.max(10, this.state.settings.retentionMaxRuns || DEFAULT_RETENTION_MAX_RUNS);
    if (this.state.runs.length <= limit) return;
    const protectedRuns = this.state.runs.filter((r) => r.protected);
    const unprotected = this.state.runs.filter((r) => !r.protected);
    const keepCount = Math.max(0, limit - protectedRuns.length);
    const keptUnprotected = unprotected.slice(0, keepCount);
    const dropped = unprotected.slice(keepCount);
    this.state.runs = [...protectedRuns, ...keptUnprotected].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    const droppedIds = new Set(dropped.map((r) => r.id));
    for (const [pid, art] of this.previews.entries()) {
      if (droppedIds.has(art.runId)) this.previews.delete(pid);
    }
  }

  async savePreview(artifact: Omit<PreviewArtifact, 'id'> & { id?: string }): Promise<PreviewArtifact> {
    const id = artifact.id || randomBytes(24).toString('hex'); // 48-hex read-only capability
    const entry: PreviewArtifact = { ...artifact, id };
    this.previews.set(id, entry);
    this.trimPreviewStorage();
    await this.flush();
    return entry;
  }

  getPreview(id: string): PreviewArtifact | undefined {
    return this.previews.get(id);
  }

  private trimPreviewStorage(): void {
    let total = 0;
    const all = Array.from(this.previews.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const item of all) {
      total += Buffer.byteLength(item.code, 'utf8');
    }
    while (total > MAX_PREVIEW_TOTAL_BYTES && all.length > 1) {
      const oldest = all.pop()!;
      const run = this.getRun(oldest.runId);
      if (run?.protected) continue;
      total -= Buffer.byteLength(oldest.code, 'utf8');
      this.previews.delete(oldest.id);
    }
  }

  async recordUsage(
    provider: string,
    accountLabel: string,
    model: string,
    usage: TokenUsage,
  ): Promise<void> {
    const key = `${provider}::${accountLabel}::${model}`;
    const existing = this.state.usageLedger[key] || {
      provider,
      accountLabel,
      model,
      runs: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      updatedAt: new Date().toISOString(),
    };
    existing.runs += 1;
    existing.promptTokens += usage.promptTokens || 0;
    existing.completionTokens += usage.completionTokens || 0;
    existing.totalTokens += usage.totalTokens || 0;
    if (typeof usage.estimatedCostUsd === 'number' && Number.isFinite(usage.estimatedCostUsd)) {
      existing.estimatedCostUsd = Math.round((existing.estimatedCostUsd + usage.estimatedCostUsd) * 1_000_000) / 1_000_000;
    }
    existing.updatedAt = new Date().toISOString();
    this.state.usageLedger[key] = existing;
    await this.flush();
  }

  getUsageLedger(): UsageLedgerEntry[] {
    return Object.values(this.state.usageLedger).sort((a, b) => b.totalTokens - a.totalTokens);
  }

  getPlans(): MonitorPlan[] {
    return [...this.state.plans];
  }

  async upsertPlan(plan: MonitorPlan): Promise<MonitorPlan> {
    const idx = this.state.plans.findIndex((p) => p.id === plan.id);
    if (idx >= 0) this.state.plans[idx] = plan;
    else this.state.plans.push(plan);
    await this.flush();
    return plan;
  }

  async deletePlan(id: string): Promise<boolean> {
    const idx = this.state.plans.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    this.state.plans.splice(idx, 1);
    await this.flush();
    return true;
  }

  /**
   * Two-phase idempotent receipt: written BEFORE sending any billable gateway request
   * so crashes or restarts never double-execute the same scheduled slot.
   */
  hasReceiptForSlot(planId: string, slotKey: string): boolean {
    return this.state.receipts.some((r) => r.planId === planId && r.slotKey === slotKey);
  }

  async createReceipt(planId: string, slotKey: string): Promise<IdempotentReceipt> {
    const receipt: IdempotentReceipt = {
      id: `rcpt-${randomBytes(8).toString('hex')}`,
      planId,
      slotKey,
      status: 'running',
      startedAt: new Date().toISOString(),
    };
    this.state.receipts.unshift(receipt);
    if (this.state.receipts.length > 500) {
      this.state.receipts.length = 500;
    }
    await this.flush();
    return receipt;
  }

  async finishReceipt(
    receiptId: string,
    status: 'completed' | 'failed' | 'aborted',
    extra?: { runId?: string; error?: string },
  ): Promise<void> {
    const rec = this.state.receipts.find((r) => r.id === receiptId);
    if (!rec) return;
    rec.status = status;
    rec.finishedAt = new Date().toISOString();
    if (extra?.runId) rec.runId = extra.runId;
    if (extra?.error) rec.error = extra.error;
    await this.flush();
  }

  getReceipts(): IdempotentReceipt[] {
    return [...this.state.receipts];
  }

  getSettings(): PersistedState['settings'] {
    return { ...this.state.settings };
  }

  async updateSettings(patch: Partial<PersistedState['settings']>): Promise<PersistedState['settings']> {
    const next = { ...this.state.settings };
    if (patch.retentionMaxRuns !== undefined) {
      const n = Number(patch.retentionMaxRuns);
      if (Number.isFinite(n)) {
        next.retentionMaxRuns = Math.max(10, Math.min(2000, Math.floor(n)));
      }
    }
    if (patch.maskAccountsByDefault !== undefined) {
      next.maskAccountsByDefault = Boolean(patch.maskAccountsByDefault);
    }
    if (patch.visualJudgeEnabled !== undefined) {
      next.visualJudgeEnabled = Boolean(patch.visualJudgeEnabled);
    }
    if (patch.defaultJudgeTargetId !== undefined) {
      next.defaultJudgeTargetId =
        typeof patch.defaultJudgeTargetId === 'string' && patch.defaultJudgeTargetId.trim()
          ? patch.defaultJudgeTargetId.trim()
          : undefined;
    }
    this.state.settings = next;
    this.applyRetention();
    await this.flush();
    return this.getSettings();
  }

  /**
   * Builds fingerprint consistency calendar cells (consistent / changed / route_mismatch / error)
   * grouped by YYYY-MM-DD and targetKey.
   */
  getFingerprintCalendar(days = 30): FingerprintCalendarCell[] {
    const cutoff = Date.now() - days * 86_400_000;
    const fpRuns = this.state.runs.filter(
      (r): r is FingerprintRun => r.module === 'fingerprint' && Date.parse(r.createdAt) >= cutoff,
    );

    const groups = new Map<string, {
      date: string;
      targetKey: string;
      model: string;
      accountLabel: string;
      topSet: Set<string>;
      hasMismatch: boolean;
      hasError: boolean;
      count: number;
    }>();

    for (const run of fpRuns) {
      const date = run.createdAt.slice(0, 10);
      for (const item of run.items) {
        const targetKey = `${item.target.provider}/${item.target.accountLabel}/${item.target.model}`;
        const key = `${date}::${targetKey}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            date,
            targetKey,
            model: item.target.model,
            accountLabel: item.target.accountLabel,
            topSet: new Set<string>(),
            hasMismatch: false,
            hasError: false,
            count: 0,
          };
          groups.set(key, g);
        }
        g.count += 1;
        if (item.decision === 'route_rejected' || item.routeVerification.status === 'violation') {
          g.hasMismatch = true;
        } else if (item.status === 'error' || item.decision === 'error' || item.decision === 'unscorable') {
          g.hasError = true;
        } else if (item.topCandidate) {
          g.topSet.add(item.topCandidate.id);
        }
      }
    }

    const cells: FingerprintCalendarCell[] = [];
    for (const g of groups.values()) {
      const topCandidates = Array.from(g.topSet);
      const status: FingerprintCalendarCell['status'] = g.hasMismatch
        ? 'route_mismatch'
        : topCandidates.length > 1
          ? 'changed'
          : topCandidates.length === 1
            ? 'consistent'
            : 'error';
      cells.push({
        date: g.date,
        targetKey: g.targetKey,
        model: g.model,
        accountLabel: g.accountLabel,
        status,
        topCandidates,
        count: g.count,
      });
    }
    return cells.sort((a, b) => b.date.localeCompare(a.date));
  }

  exportSnapshot(): { exportedAt: string; state: PersistedState } {
    return { exportedAt: new Date().toISOString(), state: structuredClone(this.state) };
  }

  async resetAllForTesting(): Promise<void> {
    this.state = this.defaultState();
    this.previews.clear();
    await rm(this.stateFile, { force: true }).catch(() => {});
  }
}
