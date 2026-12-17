import { useEffect, useMemo, useState } from 'react';
import type { AccountTarget, ProtocolMode } from '../../../src/types.ts';
import { maskAccountName } from '../magpie-bridge.ts';

interface TargetPickerProps {
  targets: AccountTarget[];
  selectedIds: string[];
  protocolOverrides: Record<string, ProtocolMode>;
  onToggleProtocol: (targetId: string, next: ProtocolMode) => void;
  onToggle: (id: string) => void;
  onSelectAllVisible: (ids: string[]) => void;
  onClear: () => void;
  onRefresh: () => void;
  masked: boolean;
  providerFilter: string;
  onProviderFilterChange: (provider: string) => void;
  warnings: string[];
}

export function TargetPicker(props: TargetPickerProps) {
  const [query, setQuery] = useState('');
  const [localProvider, setLocalProvider] = useState(props.providerFilter);

  // React to live Magpie provider menu actions even under keepAlive: true
  useEffect(() => {
    setLocalProvider(props.providerFilter);
  }, [props.providerFilter]);

  const providers = useMemo(
    () => Array.from(new Set(props.targets.map((t) => t.provider))).sort(),
    [props.targets],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return props.targets.filter((t) => {
      if (localProvider && t.provider !== localProvider) return false;
      if (!q) return true;
      return `${t.provider} ${t.accountLabel} ${t.model}`.toLowerCase().includes(q);
    });
  }, [props.targets, localProvider, query]);

  const selectedSet = useMemo(() => new Set(props.selectedIds), [props.selectedIds]);

  return (
    <aside className="card stack">
      <div className="space-between">
        <h3>目标模型 / 账号 ({props.selectedIds.length})</h3>
        <button className="btn btn-sm" onClick={props.onRefresh}>
          刷新
        </button>
      </div>

      <div className="stack" style={{ gap: 6 }}>
        <input
          className="input"
          placeholder="搜索模型 / 账号…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          className="select"
          value={localProvider}
          onChange={(e) => {
            setLocalProvider(e.target.value);
            props.onProviderFilterChange(e.target.value);
          }}
        >
          <option value="">全部本地供应商（已过滤 Remote/聚合组）</option>
          {providers.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <div className="row">
          <button
            className="btn btn-sm"
            onClick={() => props.onSelectAllVisible(visible.map((v) => v.id))}
          >
            全选可见 ({visible.length})
          </button>
          <button className="btn btn-sm" onClick={props.onClear}>
            清空
          </button>
        </div>
      </div>

      {props.warnings.length > 0 && (
        <div className="alert">
          <div className="muted">{props.warnings.join('；')}</div>
        </div>
      )}

      <div className="target-list">
        {visible.length === 0 ? (
          <div className="muted">未发现匹配目标，请确认 Magpie 网关已配置本地供应商。</div>
        ) : (
          visible.map((t) => {
            const checked = selectedSet.has(t.id);
            const activeProtocol = props.protocolOverrides[t.id] || t.protocol;
            return (
              <div key={t.id} className={`target-item ${checked ? 'selected' : ''}`}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => props.onToggle(t.id)}
                  style={{ marginTop: 3 }}
                />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{ fontWeight: 600, wordBreak: 'break-all', cursor: 'pointer' }}
                    onClick={() => props.onToggle(t.id)}
                  >
                    {t.model}
                  </div>
                  <div className="muted">
                    {t.providerLabel} · {maskAccountName(t.accountLabel, props.masked)}
                  </div>
                  <div className="row" style={{ marginTop: 4, gap: 4 }}>
                    <button
                      type="button"
                      className="badge"
                      style={{ cursor: 'pointer' }}
                      title="点击切换 chat / responses 协议"
                      onClick={() =>
                        props.onToggleProtocol(t.id, activeProtocol === 'chat' ? 'responses' : 'chat')
                      }
                    >
                      {activeProtocol} ⇄
                    </button>
                    {t.pricing ? (
                      <span className="badge">
                        ${t.pricing.inputPer1M}/${t.pricing.outputPer1M}
                      </span>
                    ) : (
                      <span className="badge">无单价</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
