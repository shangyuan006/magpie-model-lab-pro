import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FingerprintRun, PelicanRun, ReasoningRun } from '../../src/types.ts';
import { LabApiClient, type BootstrapPayload } from './api.ts';
import {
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
  const api = useMemo(() => new LabApiClient(boot.token), [boot.token]);
  const embedded = useMemo(() => isEmbeddedInMagpie(), []);

  const initialTab: TabKey =
    boot.tab === 'reasoning' || boot.tab === 'fingerprint' || boot.tab === 'monitor'
      ? boot.tab
      : 'pelican';

  const [tab, setTab] = useState<TabKey>(initialTab);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (boot.theme === 'light' || boot.theme === 'dark') return boot.theme;
    const saved = safeGetStorage('mlp_theme');
    return saved === 'light' ? 'light' : 'dark';
  });
  const [masked, setMasked] = useState<boolean>(() => safeGetStorage('mlp_masked') === '1');
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    safeSetStorage('mlp_theme', theme);
  }, [theme]);

  useEffect(() => {
    safeSetStorage('mlp_masked', masked ? '1' : '0');
  }, [masked]);

  useEffect(() => {
    window.magpie?.onTheme?.((t) => {
      setTheme(t?.dark ? 'dark' : 'light');
    });
  }, []);

  const reload = useCallback(async () => {
    try {
      const next = await api.bootstrap();
      setData(next);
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
      onResync: () => {
        void reload();
      },
    });
    return unsub;
  }, [api, reload]);

  const handleRunStart = useCallback(() => {
    setBusy(true);
    setHostBusy(true);
    setErrorMsg('');
  }, []);

  const handleRunEnd = useCallback(() => {
    setBusy(false);
    setHostBusy(false);
  }, []);

  const selectedTargets = useMemo(() => {
    if (!data) return [];
    const set = new Set(selectedIds);
    return data.targets.filter((t) => set.has(t.id));
  }, [data, selectedIds]);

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

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span>Model Lab Pro</span>
          {data?.demo && <span className="badge badge-warn">离线演示模式</span>}
          {busy && <span className="badge badge-ok">任务运行中…</span>}
        </div>

        <nav className="tabs">
          <button
            className={`tab-btn ${tab === 'pelican' ? 'active' : ''}`}
            onClick={() => setTab('pelican')}
          >
            鹈鹕动画 & 视觉评分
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
          <button className="btn btn-sm" onClick={() => setMasked((m) => !m)}>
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

      {!data ? (
        <div style={{ padding: 24 }} className="muted">
          正在加载模型实验室服务数据…
        </div>
      ) : (
        <div className="main-layout">
          <TargetPicker
            targets={data.targets}
            selectedIds={selectedIds}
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
            initialProvider={boot.provider}
            warnings={data.warnings}
          />

          <main>
            {tab === 'pelican' && (
              <PelicanTab
                api={api}
                runs={pelicanRuns}
                scenes={data.scenes}
                allTargets={data.targets}
                selectedTargets={selectedTargets}
                masked={masked}
                chromeAvailable={data.chromeAvailable}
                busy={busy}
                onRunStart={handleRunStart}
                onRunEnd={handleRunEnd}
                onReload={reload}
                onError={setErrorMsg}
              />
            )}
            {tab === 'reasoning' && (
              <ReasoningTab
                api={api}
                runs={reasoningRuns}
                suites={data.suites}
                selectedTargets={selectedTargets}
                masked={masked}
                busy={busy}
                onRunStart={handleRunStart}
                onRunEnd={handleRunEnd}
                onReload={reload}
                onError={setErrorMsg}
              />
            )}
            {tab === 'fingerprint' && (
              <FingerprintTab
                api={api}
                runs={fingerprintRuns}
                snapshots={data.snapshots}
                currentSnapshot={data.currentSnapshot}
                selectedTargets={selectedTargets}
                masked={masked}
                busy={busy}
                onRunStart={handleRunStart}
                onRunEnd={handleRunEnd}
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
                selectedTargets={selectedTargets}
                masked={masked}
                onReload={reload}
                onError={setErrorMsg}
              />
            )}
          </main>
        </div>
      )}
    </div>
  );
}
