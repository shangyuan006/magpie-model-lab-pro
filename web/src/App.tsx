import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FingerprintRun, PelicanRun, ProtocolMode, ReasoningRun } from '../../src/types.ts';
import { LabApiClient, type BootstrapPayload } from './api.ts';
import {
  ensureMagpieBridge,
  isEmbeddedInMagpie,
  readBootContext,
  safeGetStorage,
  safeSetStorage,
  setHostBusy,
} from './magpie-bridge.ts';
import { TargetPicker } from './components/TargetPicker.tsx';
import { PelicanTab } from './components/PelicanTab.tsx';
import { ReasoningTab } from './components/ReasoningTab.tsx';
import { FingerprintTab } from './components/FingerprintTab.tsx';
import { MonitorTab } from './components/MonitorTab.tsx';

type TabKey = 'pelican' | 'reasoning' | 'fingerprint' | 'monitor';

export function App() {
  const boot = useMemo(() => readBootContext(), []);
  const embedded = useMemo(() => isEmbeddedInMagpie(), []);
  const reloadingRef = useRef(false);

  const api = useMemo(
    () =>
      new LabApiClient(boot.token, () => {
        // Recover cleanly when Magpie restarts shared Bun host & rotates memory token
        if (!reloadingRef.current) {
          reloadingRef.current = true;
          setTimeout(() => location.reload(), 200);
        }
      }),
    [boot.token],
  );

  const initialTab: TabKey =
    boot.tab === 'reasoning' || boot.tab === 'fingerprint' || boot.tab === 'monitor'
      ? boot.tab
      : 'pelican';

  const [tab, setTab] = useState<TabKey>(initialTab);
  const [providerFilter, setProviderFilter] = useState(boot.provider || '');
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (boot.theme === 'light' || boot.theme === 'dark') return boot.theme;
    const saved = safeGetStorage('mlp_theme');
    return saved === 'light' ? 'light' : 'dark';
  });
  const [masked, setMasked] = useState<boolean>(() => safeGetStorage('mlp_masked') === '1');
  const [visualJudgeEnabled, setVisualJudgeEnabled] = useState<boolean>(
    () => safeGetStorage('mlp_visual_judge') === '1',
  );
  const [protocolOverrides, setProtocolOverrides] = useState<Record<string, ProtocolMode>>({});
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    safeSetStorage('mlp_theme', theme);
  }, [theme]);

  // Mount full Magpie postMessage bridge when running inside Desktop or Docker/Web iframe
  useEffect(() => {
    const bridge = ensureMagpieBridge();
    if (!bridge) return;
    const offTheme = bridge.onTheme((t) => {
      if (typeof t?.dark === 'boolean') setTheme(t.dark ? 'dark' : 'light');
    });
    const offAction = bridge.onAction((action) => {
      if (action?.provider?.id) {
        setProviderFilter(action.provider.id);
      }
      if (action?.id === 'model-lab-fingerprint') {
        setTab('fingerprint');
      }
    });
    return () => {
      offTheme();
      offAction();
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const next = await api.bootstrap();
      setData(next);
      setMasked(Boolean(next.settings.maskAccountsByDefault));
      setVisualJudgeEnabled(Boolean(next.settings.visualJudgeEnabled));
      setSelectedIds((prev) => {
        if (prev.length > 0) return prev.filter((id) => next.targets.some((t) => t.id === id));
        return next.targets.slice(0, 2).map((t) => t.id);
      });
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }, [api]);

  useEffect(() => {
    void reload();
    const unsub = api.subscribeEvents({
      onRunUpdate: ({ run }) => {
        setData((prev) => {
          if (!prev) return prev;
          const idx = prev.runs.findIndex((r) => r.id === run.id);
          const nextRuns = idx >= 0 ? [...prev.runs] : [run, ...prev.runs];
          if (idx >= 0) nextRuns[idx] = run;
          return { ...prev, runs: nextRuns };
        });
      },
      onPlanUpdate: ({ plan }) => {
        setData((prev) => {
          if (!prev) return prev;
          const idx = prev.plans.findIndex((p) => p.id === plan.id);
          const nextPlans = idx >= 0 ? [...prev.plans] : [...prev.plans, plan];
          if (idx >= 0) nextPlans[idx] = plan;
          return { ...prev, plans: nextPlans };
        });
      },
      onSummaryUpdate: (summary) => {
        setData((prev) =>
          prev
            ? {
                ...prev,
                plans: summary.plans,
                usageLedger: summary.usageLedger,
                fingerprintCalendar: summary.fingerprintCalendar,
                degradationVerdicts: summary.degradationVerdicts,
                activeRunIds: summary.activeRunIds,
              }
            : prev,
        );
      },
      onResync: () => {
        void reload();
      },
    });
    return unsub;
  }, [api, reload]);

  const activeRunIds = data?.activeRunIds || [];
  const busy = activeRunIds.length > 0;

  useEffect(() => {
    setHostBusy(busy);
  }, [busy]);

  const selectedTargets = useMemo(() => {
    if (!data) return [];
    const set = new Set(selectedIds);
    return data.targets
      .filter((t) => set.has(t.id))
      .map((t) => ({
        ...t,
        protocol: protocolOverrides[t.id] || t.protocol,
      }));
  }, [data, selectedIds, protocolOverrides]);

  const pelicanRuns = useMemo(
    () => (data?.runs.filter((r): r is PelicanRun => r.module === 'pelican') || []),
    [data],
  );
  const reasoningRuns = useMemo(
    () => (data?.runs.filter((r): r is ReasoningRun => r.module === 'reasoning') || []),
    [data],
  );
  const fingerprintRuns = useMemo(
    () => (data?.runs.filter((r): r is FingerprintRun => r.module === 'fingerprint') || []),
    [data],
  );

  const handleToggleMask = async () => {
    const next = !masked;
    setMasked(next);
    safeSetStorage('mlp_masked', next ? '1' : '0');
    try {
      await api.updateSettings({ maskAccountsByDefault: next });
    } catch {
      // Non-fatal
    }
  };

  const handleToggleVisualJudge = async (enabled: boolean) => {
    setVisualJudgeEnabled(enabled);
    safeSetStorage('mlp_visual_judge', enabled ? '1' : '0');
    try {
      await api.updateSettings({ visualJudgeEnabled: enabled });
    } catch {
      // Non-fatal
    }
  };

  const handleDefaultJudgeChange = async (targetId: string) => {
    try {
      await api.updateSettings({ defaultJudgeTargetId: targetId });
    } catch {
      // Non-fatal
    }
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span>Model Lab Pro</span>
          {data?.demo && <span className="badge badge-warn">离线演示模式</span>}
          {busy && <span className="badge badge-ok">运行中 ({activeRunIds.length})</span>}
        </div>

        <nav className="tabs">
          <button
            className={`tab-btn ${tab === 'pelican' ? 'active' : ''}`}
            onClick={() => setTab('pelican')}
          >
            鹈鹕动画
          </button>
          <button
            className={`tab-btn ${tab === 'reasoning' ? 'active' : ''}`}
            onClick={() => setTab('reasoning')}
          >
            糖果 & 防背题推理
          </button>
          <button
            className={`tab-btn ${tab === 'fingerprint' ? 'active' : ''}`}
            onClick={() => setTab('fingerprint')}
          >
            模型指纹 & 分词器
          </button>
          <button
            className={`tab-btn ${tab === 'monitor' ? 'active' : ''}`}
            onClick={() => setTab('monitor')}
          >
            定时巡检 & 观测
          </button>
        </nav>

        <div className="toolbar-actions">
          <button className="btn btn-sm" onClick={() => void handleToggleMask()}>
            {masked ? '账号已打码' : '账号打码'}
          </button>
          {!embedded && (
            <button
              className="btn btn-sm"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            >
              {theme === 'dark' ? '浅色' : '深色'}
            </button>
          )}
        </div>
      </header>

      {errorMsg && (
        <div style={{ padding: '10px 16px 0' }}>
          <div className="alert alert-danger space-between">
            <span>{errorMsg}</span>
            <button className="btn btn-sm" onClick={() => setErrorMsg('')}>
              关闭
            </button>
          </div>
        </div>
      )}

      {noticeMsg && (
        <div style={{ padding: '10px 16px 0' }}>
          <div className="alert space-between" style={{ borderColor: 'var(--accent)' }}>
            <span>{noticeMsg}</span>
            <button className="btn btn-sm" onClick={() => setNoticeMsg('')}>
              关闭
            </button>
          </div>
        </div>
      )}

      {!data ? (
        <div style={{ padding: 24 }} className="muted">
          正在加载模型实验室服务数据…
        </div>
      ) : (
        <div className="main-layout">
          <TargetPicker
            targets={data.targets}
            selectedIds={selectedIds}
            protocolOverrides={protocolOverrides}
            onToggleProtocol={(id, next) =>
              setProtocolOverrides((prev) => ({ ...prev, [id]: next }))
            }
            onToggle={(id) =>
              setSelectedIds((prev) =>
                prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
              )
            }
            onSelectAllVisible={(ids) =>
              setSelectedIds((prev) => Array.from(new Set([...prev, ...ids])))
            }
            onClear={() => setSelectedIds([])}
            onRefresh={async () => {
              const refreshed = await api.refreshTargets();
              setData((prev) =>
                prev ? { ...prev, targets: refreshed.targets, warnings: refreshed.warnings } : prev,
              );
            }}
            masked={masked}
            providerFilter={providerFilter}
            onProviderFilterChange={setProviderFilter}
            warnings={data.warnings}
          />

          <main>
            {tab === 'pelican' && (
              <PelicanTab
                api={api}
                runs={pelicanRuns}
                activeRunIds={activeRunIds}
                scenes={data.scenes}
                allTargets={data.targets}
                selectedTargets={selectedTargets}
                visualJudgeEnabled={visualJudgeEnabled}
                onVisualJudgeEnabledChange={(enabled) => void handleToggleVisualJudge(enabled)}
                defaultJudgeTargetId={data.settings.defaultJudgeTargetId}
                onDefaultJudgeChange={(id) => void handleDefaultJudgeChange(id)}
                masked={masked}
                chromeAvailable={data.chromeAvailable}
                busy={busy}
                onReload={reload}
                onError={setErrorMsg}
                onNotice={setNoticeMsg}
              />
            )}
            {tab === 'reasoning' && (
              <ReasoningTab
                api={api}
                runs={reasoningRuns}
                activeRunIds={activeRunIds}
                suites={data.suites}
                selectedTargets={selectedTargets}
                masked={masked}
                onReload={reload}
                onError={setErrorMsg}
              />
            )}
            {tab === 'fingerprint' && (
              <FingerprintTab
                api={api}
                runs={fingerprintRuns}
                activeRunIds={activeRunIds}
                snapshots={data.snapshots}
                currentSnapshot={data.currentSnapshot}
                selectedTargets={selectedTargets}
                masked={masked}
                onReload={reload}
                onError={setErrorMsg}
              />
            )}
            {tab === 'monitor' && (
              <MonitorTab
                api={api}
                plans={data.plans}
                usageLedger={data.usageLedger}
                calendar={data.fingerprintCalendar}
                verdicts={data.degradationVerdicts}
                allTargets={data.targets}
                selectedTargets={selectedTargets}
                suites={data.suites}
                masked={masked}
                onReload={reload}
                onError={setErrorMsg}
                onNotice={setNoticeMsg}
              />
            )}
          </main>
        </div>
      )}
    </div>
  );
}
