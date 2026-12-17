import { useState } from 'react';
import type {
  AccountTarget,
  DegradationVerdict,
  FingerprintCalendarCell,
  LabModule,
  MonitorPlan,
  UsageLedgerEntry,
} from '../../../src/types.ts';
import type { LabApiClient } from '../api.ts';
import { downloadBlob, maskAccountName } from '../magpie-bridge.ts';

interface MonitorTabProps {
  api: LabApiClient;
  plans: MonitorPlan[];
  usageLedger: UsageLedgerEntry[];
  calendar: FingerprintCalendarCell[];
  verdicts: DegradationVerdict[];
  selectedTargets: AccountTarget[];
  masked: boolean;
  onReload: () => Promise<void>;
  onError: (msg: string) => void;
}

export function MonitorTab(props: MonitorTabProps) {
  const [name, setName] = useState('主力账号定时巡检');
  const [module, setModule] = useState<LabModule>('fingerprint');
  const [intervalMinutes, setIntervalMinutes] = useState(120);
  const [jitterMinutes, setJitterMinutes] = useState(10);
  const [quietEnabled, setQuietEnabled] = useState(true);
  const [quietStart, setQuietStart] = useState('23:30');
  const [quietEnd, setQuietEnd] = useState('07:30');
  const [holidayRegion, setHolidayRegion] = useState<'CN' | 'US' | 'WEEKEND_ONLY'>('CN');
  const [restDaySamples, setRestDaySamples] = useState(3);
  const [includeTokenizer, setIncludeTokenizer] = useState(true);

  const handleCreatePlan = async () => {
    if (!props.selectedTargets.length) {
      props.onError('请先在左侧选择至少一个巡检目标。');
      return;
    }
    try {
      await props.api.savePlan({
        name,
        module,
        enabled: true,
        intervalMinutes,
        jitterMinutes,
        quietWindow: { enabled: quietEnabled, start: quietStart, end: quietEnd },
        holidayRegion,
        restDaySamples,
        targets: props.selectedTargets,
        options: { includeTokenizer, earlyStop: true },
      });
      await props.onReload();
    } catch (err) {
      props.onError((err as Error).message);
    }
  };

  const handleExportJson = async () => {
    try {
      const data = await props.api.exportSnapshot();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
      downloadBlob(blob, `magpie-model-lab-pro-export-${new Date().toISOString().slice(0, 10)}.json`);
    } catch (err) {
      props.onError((err as Error).message);
    }
  };

  return (
    <div className="stack">
      <div className="card stack">
        <div className="space-between">
          <div>
            <h3>定时巡检计划（发前幂等回执 · 跳过休眠不补跑 · 免打扰自动中断 · 节假日/调休抽样）</h3>
            <div className="muted">
              内置中国大陆 2026–2027 放假与调休补班日历，休息日按 SHA-256 确定性种子均分抽样，重启不漂移。
            </div>
          </div>
          <button className="btn btn-sm" onClick={handleExportJson}>
            导出全部 JSON（浏览器下载）
          </button>
        </div>

        <div className="row">
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="计划名称"
          />
          <select className="select" value={module} onChange={(e) => setModule(e.target.value as LabModule)}>
            <option value="fingerprint">模型指纹 + 分词器</option>
            <option value="pelican">鹈鹕动画</option>
            <option value="reasoning">糖果/防背题推理</option>
          </select>
          <label className="row">
            <span className="muted">间隔(分≥60)</span>
            <input
              className="input"
              type="number"
              min={60}
              style={{ width: 80 }}
              value={intervalMinutes}
              onChange={(e) => setIntervalMinutes(Number(e.target.value))}
            />
          </label>
          <label className="row">
            <span className="muted">抖动±分</span>
            <input
              className="input"
              type="number"
              min={0}
              max={15}
              style={{ width: 64 }}
              value={jitterMinutes}
              onChange={(e) => setJitterMinutes(Number(e.target.value))}
            />
          </label>
        </div>

        <div className="row">
          <label className="row">
            <input type="checkbox" checked={quietEnabled} onChange={(e) => setQuietEnabled(e.target.checked)} />
            <span>免打扰</span>
          </label>
          <input className="input" type="time" value={quietStart} onChange={(e) => setQuietStart(e.target.value)} />
          <span>~</span>
          <input className="input" type="time" value={quietEnd} onChange={(e) => setQuietEnd(e.target.value)} />

          <select
            className="select"
            value={holidayRegion}
            onChange={(e) => setHolidayRegion(e.target.value as 'CN' | 'US' | 'WEEKEND_ONLY')}
          >
            <option value="CN">中国大陆（含调休补班）</option>
            <option value="US">美国联邦假日</option>
            <option value="WEEKEND_ONLY">仅双休日</option>
          </select>

          <label className="row">
            <span className="muted">休息日抽样次数</span>
            <input
              className="input"
              type="number"
              min={0}
              max={8}
              style={{ width: 64 }}
              value={restDaySamples}
              onChange={(e) => setRestDaySamples(Number(e.target.value))}
            />
          </label>

          {module === 'fingerprint' && (
            <label className="row">
              <input
                type="checkbox"
                checked={includeTokenizer}
                onChange={(e) => setIncludeTokenizer(e.target.checked)}
              />
              <span>含分词器</span>
            </label>
          )}

          <button className="btn btn-primary" onClick={handleCreatePlan}>
            新建巡检计划 ({props.selectedTargets.length} 目标)
          </button>
        </div>

        {props.plans.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th>计划</th>
                <th>模块</th>
                <th>目标数</th>
                <th>节律 / 免打扰</th>
                <th>下次执行</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {props.plans.map((p) => (
                <tr key={p.id}>
                  <td>
                    <strong>{p.name}</strong>
                  </td>
                  <td>
                    <span className="badge">{p.module}</span>
                  </td>
                  <td>{p.targets.length}</td>
                  <td className="muted">
                    {p.intervalMinutes}m ±{p.jitterMinutes}m · {p.holidayRegion}({p.restDaySamples}/日)
                    {p.quietWindow.enabled ? ` · 静音 ${p.quietWindow.start}-${p.quietWindow.end}` : ''}
                  </td>
                  <td className="muted">{p.nextRunAt ? new Date(p.nextRunAt).toLocaleString() : '已暂停'}</td>
                  <td>
                    <div className="row">
                      <button
                        className="btn btn-sm"
                        onClick={async () => {
                          await props.api.savePlan({ ...p, enabled: !p.enabled });
                          await props.onReload();
                        }}
                      >
                        {p.enabled ? '暂停' : '启用'}
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={async () => {
                          try {
                            await props.api.runPlanNow(p.id);
                            await props.onReload();
                          } catch (err) {
                            props.onError((err as Error).message);
                          }
                        }}
                      >
                        立即执行
                      </button>
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={async () => {
                          await props.api.deletePlan(p.id);
                          await props.onReload();
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="grid-2">
        <div className="card stack">
          <h3>指纹一致性日历（近 30 天）</h3>
          {props.calendar.length === 0 ? (
            <div className="muted">暂无指纹巡检日历数据。</div>
          ) : (
            <div className="calendar-grid">
              {props.calendar.map((c) => {
                const cls =
                  c.status === 'consistent'
                    ? 'badge-ok'
                    : c.status === 'changed'
                      ? 'badge-warn'
                      : 'badge-danger';
                return (
                  <div key={`${c.date}-${c.targetKey}`} className={`cal-cell ${cls}`}>
                    <div>
                      <strong>{c.date}</strong> · {c.model}
                    </div>
                    <div className="muted">
                      {maskAccountName(c.accountLabel, props.masked)} · {c.status} ({c.count}次)
                    </div>
                    {c.topCandidates.length > 0 && (
                      <div style={{ fontSize: 11 }}>Top: {c.topCandidates.join(', ')}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="card stack">
          <h3>显著退化监测（≥3 轮可比 · 均降 ≥15 且 ≥2/3 轮下降）</h3>
          {props.verdicts.length === 0 ? (
            <div className="muted">暂无足够的历史视觉评分或推理记录。</div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>模型 / 维度</th>
                  <th>状态</th>
                  <th>基线 → 近3轮</th>
                  <th>降幅</th>
                </tr>
              </thead>
              <tbody>
                {props.verdicts.map((v) => (
                  <tr key={`${v.metric}-${v.targetKey}`}>
                    <td>
                      <strong>{v.model}</strong>
                      <div className="muted">
                        {maskAccountName(v.accountLabel, props.masked)} ·{' '}
                        {v.metric === 'visual_score' ? '视觉分' : '推理率'}
                      </div>
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          v.status === 'degraded'
                            ? 'badge-danger'
                            : v.status === 'stable'
                              ? 'badge-ok'
                              : ''
                        }`}
                      >
                        {v.status === 'degraded'
                          ? '疑似退化'
                          : v.status === 'stable'
                            ? '稳定'
                            : `样本不足(${v.comparableCount}/4)`}
                      </span>
                    </td>
                    <td>
                      {v.baselineMean} → {v.recentMean}
                    </td>
                    <td>{v.dropPoints > 0 ? `-${v.dropPoints}` : `+${Math.abs(v.dropPoints)}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="card stack">
        <h3>独立用量账本（删除历史测试记录不会回退账本）</h3>
        {props.usageLedger.length === 0 ? (
          <div className="muted">暂无用量记录。</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>供应商</th>
                <th>账号</th>
                <th>模型</th>
                <th>调用次数</th>
                <th>Prompt / Completion</th>
                <th>总 Token</th>
                <th>累计估费 (USD)</th>
              </tr>
            </thead>
            <tbody>
              {props.usageLedger.map((u) => (
                <tr key={`${u.provider}-${u.accountLabel}-${u.model}`}>
                  <td>{u.provider}</td>
                  <td>{maskAccountName(u.accountLabel, props.masked)}</td>
                  <td>
                    <strong>{u.model}</strong>
                  </td>
                  <td>{u.runs}</td>
                  <td>
                    {u.promptTokens.toLocaleString()} / {u.completionTokens.toLocaleString()}
                  </td>
                  <td>{u.totalTokens.toLocaleString()}</td>
                  <td>${u.estimatedCostUsd.toFixed(4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
