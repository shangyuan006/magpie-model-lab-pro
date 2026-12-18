import type {
  AccountTarget,
  DegradationVerdict,
  FingerprintCalendarCell,
  FingerprintRun,
  LabRun,
  MonitorPlan,
  PelicanRun,
  ReasoningRun,
  UsageLedgerEntry,
  VisualJudgeResult,
} from '../../src/types.ts';

export interface BootstrapPayload {
  demo: boolean;
  chromeAvailable: boolean;
  activeRunIds: string[];
  targets: AccountTarget[];
  warnings: string[];
  runs: LabRun[];
  plans: MonitorPlan[];
  usageLedger: UsageLedgerEntry[];
  fingerprintCalendar: FingerprintCalendarCell[];
  degradationVerdicts: DegradationVerdict[];
  scenes: Array<{ id: string; title: string; setting: string; props: string; lighting: string }>;
  suites: Array<{ id: string; version: string; name: string; description: string }>;
  snapshots: Array<{ sha256: string; builtAt: string; modelCount: number; downloadedAt: string; source: string }>;
  currentSnapshot: { sha256: string; builtAt: string; modelCount: number; downloadedAt: string; source: string } | null;
  settings: {
    retentionMaxRuns: number;
    maskAccountsByDefault: boolean;
    visualJudgeEnabled: boolean;
    defaultJudgeTargetId?: string;
  };
}

export interface SummaryUpdatePayload {
  plans: MonitorPlan[];
  usageLedger: UsageLedgerEntry[];
  fingerprintCalendar: FingerprintCalendarCell[];
  degradationVerdicts: DegradationVerdict[];
  activeRunIds: string[];
}

export class LabApiClient {
  private token: string;
  private onSessionExpired?: () => void;

  constructor(token: string, onSessionExpired?: () => void) {
    this.token = token;
    this.onSessionExpired = onSessionExpired;
  }

  private async request<T>(relPath: string, init: RequestInit = {}): Promise<T> {
    const clean = relPath.startsWith('./') ? relPath : `./${relPath.replace(/^\/+/, '')}`;
    const headers: Record<string, string> = {
      'x-lab-token': this.token,
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.body && !headers['content-type']) {
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(clean, { ...init, headers });
    const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    if (res.status === 401 && data.code === 'SESSION_EXPIRED') {
      this.onSessionExpired?.();
    }
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data as T;
  }

  bootstrap(): Promise<BootstrapPayload> {
    return this.request<BootstrapPayload>('./api/bootstrap');
  }

  refreshTargets(): Promise<{ targets: AccountTarget[]; warnings: string[]; demo: boolean }> {
    return this.request('./api/targets');
  }

  getPreviewPayload(previewId: string): Promise<{ id: string; kind: 'svg' | 'html'; code: string; challengeCode: string }> {
    return this.request(`./api/preview/${encodeURIComponent(previewId)}/payload`);
  }

  runPelican(
    targets: AccountTarget[],
    sceneId?: string,
    reasoningEffort?: string,
  ): Promise<{ run: PelicanRun; accepted?: boolean }> {
    return this.request('./api/runs/pelican', {
      method: 'POST',
      body: JSON.stringify({
        targets,
        sceneId,
        reasoningEffort: reasoningEffort || undefined,
      }),
    });
  }

  retryPelican(runId: string, itemIds?: string[]): Promise<{ run: PelicanRun; accepted?: boolean }> {
    return this.request(`./api/runs/pelican/${encodeURIComponent(runId)}/retry`, {
      method: 'POST',
      body: JSON.stringify({ itemIds }),
    });
  }

  cancelRun(runId: string): Promise<{ ok: boolean }> {
    return this.request(`./api/runs/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST',
      body: '{}',
    });
  }

  runVisualJudge(
    runId: string,
    itemId: string,
    payload: { judgeTarget: AccountTarget; frames?: string[]; captureMode?: 'browser-svg' | 'headless-cdp' },
  ): Promise<{ visualJudge: VisualJudgeResult; run: PelicanRun }> {
    return this.request(
      `./api/runs/pelican/${encodeURIComponent(runId)}/items/${encodeURIComponent(itemId)}/visual-judge`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  }

  runReasoning(targets: AccountTarget[], suiteId: string, seed?: number): Promise<{ run: ReasoningRun; accepted?: boolean }> {
    return this.request('./api/runs/reasoning', {
      method: 'POST',
      body: JSON.stringify({ targets, suiteId, seed }),
    });
  }

  runFingerprint(payload: {
    targets: AccountTarget[];
    snapshotSha256?: string;
    strictMode?: boolean;
    earlyStop?: boolean;
    includeTokenizer?: boolean;
  }): Promise<{ run: FingerprintRun; accepted?: boolean }> {
    return this.request('./api/runs/fingerprint', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  refreshFingerprintBank(): Promise<{
    current: BootstrapPayload['currentSnapshot'];
    snapshots: BootstrapPayload['snapshots'];
  }> {
    return this.request('./api/fingerprint/bank/refresh', { method: 'POST', body: '{}' });
  }

  deleteRun(runId: string): Promise<{ ok: boolean }> {
    return this.request(`./api/runs/${encodeURIComponent(runId)}`, { method: 'DELETE' });
  }

  setRunProtected(runId: string, isProtected: boolean): Promise<{ run: LabRun }> {
    return this.request(`./api/runs/${encodeURIComponent(runId)}/protect`, {
      method: 'POST',
      body: JSON.stringify({ protected: isProtected }),
    });
  }

  savePlan(plan: Partial<MonitorPlan>): Promise<{ plan: MonitorPlan }> {
    return this.request('./api/plans', { method: 'POST', body: JSON.stringify(plan) });
  }

  deletePlan(planId: string): Promise<{ ok: boolean }> {
    return this.request(`./api/plans/${encodeURIComponent(planId)}`, { method: 'DELETE' });
  }

  runPlanNow(planId: string): Promise<{ accepted?: boolean; planId?: string }> {
    return this.request(`./api/plans/${encodeURIComponent(planId)}/run-now`, {
      method: 'POST',
      body: '{}',
    });
  }

  updateSettings(patch: Partial<BootstrapPayload['settings']>): Promise<{ settings: BootstrapPayload['settings'] }> {
    return this.request('./api/settings', {
      method: 'POST',
      body: JSON.stringify(patch),
    });
  }

  exportSnapshot(): Promise<unknown> {
    return this.request('./api/export');
  }

  subscribeEvents(handlers: {
    onRunUpdate?: (payload: { runId: string; module: string; run: LabRun }) => void;
    onPlanUpdate?: (payload: { planId: string; plan: MonitorPlan }) => void;
    onSummaryUpdate?: (payload: SummaryUpdatePayload) => void;
    onResync?: () => void;
  }): () => void {
    const controller = new AbortController();
    let stopped = false;

    const connect = async () => {
      while (!stopped) {
        try {
          const res = await fetch('./api/events', {
            headers: { 'x-lab-token': this.token },
            signal: controller.signal,
          });
          if (res.status === 401) {
            this.onSessionExpired?.();
            return;
          }
          if (!res.ok || !res.body) {
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }
          const reader = res.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buffer = '';
          let currentEvent = 'message';

          for (;;) {
            const { done, value } = await reader.read();
            if (done || stopped) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              if (line.startsWith('event:')) {
                currentEvent = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                const raw = line.slice(5).trim();
                try {
                  const data = JSON.parse(raw);
                  if (currentEvent === 'run:update') handlers.onRunUpdate?.(data);
                  else if (currentEvent === 'plan:update') handlers.onPlanUpdate?.(data);
                  else if (currentEvent === 'summary:update') handlers.onSummaryUpdate?.(data);
                  else if (currentEvent === 'resync') handlers.onResync?.();
                } catch {
                  // Ignore malformed event
                }
              } else if (line === '') {
                currentEvent = 'message';
              }
            }
          }
          reader.releaseLock();
        } catch {
          if (stopped) break;
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    };

    void connect();
    return () => {
      stopped = true;
      controller.abort();
    };
  }
}
