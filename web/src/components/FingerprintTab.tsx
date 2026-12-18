import { useEffect, useState } from 'react';
import type { AccountTarget, FingerprintRun } from '../../../src/types.ts';
import type { BootstrapPayload, LabApiClient } from '../api.ts';
import { maskAccountName } from '../magpie-bridge.ts';

interface FingerprintTabProps {
  api: LabApiClient;
  runs: FingerprintRun[];
  activeRunIds: string[];
  snapshots: BootstrapPayload['snapshots'];
  currentSnapshot: BootstrapPayload['currentSnapshot'];
  selectedTargets: AccountTarget[];
  masked: boolean;
  onReload: () => Promise<void>;
  onError: (msg: string) => void;
}

export function FingerprintTab(props: FingerprintTabProps) {
  const [snapshotSha, setSnapshotSha] = useState('');
  const [earlyStop, setEarlyStop] = useState(true);
  const [strictMode, setStrictMode] = useState(false);
  const [includeTokenizer, setIncludeTokenizer] = useState(true);
  const [refreshingBank, setRefreshingBank] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const visibleRuns = props.runs.slice(0, 8);
  const hasRunningItem = visibleRuns.some((run) => run.items.some((item) => item.status === 'running'));
  useEffect(() => {
    if (!hasRunningItem) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [hasRunningItem]);

  const handleRun = async (overrideSnapshot?: string) => {
    if (!props.selectedTargets.length) {
      props.onError('请先在左侧选择至少一个模型目标。');
      return;
    }
    try {
      await props.api.runFingerprint({
        targets: props.selectedTargets,
        snapshotSha256: overrideSnapshot || snapshotSha || undefined,
        strictMode,
        earlyStop: strictMode ? false : earlyStop,
        includeTokenizer,
      });
      await props.onReload();
    } catch (err) {
      props.onError((err as Error).message);
    }
  };

  const handleRefreshBank = async () => {
    setRefreshingBank(true);
    try {
      await props.api.refreshFingerprintBank();
      await props.onReload();
    } catch (err) {
      props.onError((err as Error).message);
    } finally {
      setRefreshingBank(false);
    }
  };

  return (
    <div className="stack">
      <div className="card stack">
        <div className="space-between">
          <div>
            <h3>Dubias 11 语种模型指纹 + 差分分词器主动探测</h3>
            <div className="muted">
              对齐 Ikaleio/dubias main（11 语种挑战 + 3 项 not_model 预筛 + 62 类开源分词器开集贝叶斯探测）；路由不符直接拒评并跳过计费探针。
            </div>
          </div>
          <div className="row">
            <button className="btn" disabled={refreshingBank} onClick={handleRefreshBank}>
              {refreshingBank ? '更新参考库…' : '更新 Dubias 参考库'}
            </button>
            <button className="btn btn-primary" onClick={() => handleRun()}>
              开始指纹检测 ({props.selectedTargets.length})
            </button>
          </div>
        </div>

        <div className="row">
          <label className="row">
            <span className="muted">参考库快照：</span>
            <select
              className="select"
              value={snapshotSha}
              onChange={(e) => setSnapshotSha(e.target.value)}
            >
              <option value="">
                最新快照 ({props.currentSnapshot ? `${props.currentSnapshot.modelCount} 模型 · ${props.currentSnapshot.sha256.slice(0, 8)}` : '运行前自动下载'})
              </option>
              {props.snapshots.map((s) => (
                <option key={s.sha256} value={s.sha256}>
                  {s.builtAt.slice(0, 10)} · {s.modelCount} 模型 · {s.sha256.slice(0, 10)}
                </option>
              ))}
            </select>
          </label>

          <label className="row">
            <input
              type="checkbox"
              checked={includeTokenizer}
              onChange={(e) => setIncludeTokenizer(e.target.checked)}
            />
            <span>附加差分分词器探测（11–13 次短请求）</span>
          </label>

          <label className="row">
            <input
              type="checkbox"
              checked={earlyStop}
              disabled={strictMode}
              onChange={(e) => setEarlyStop(e.target.checked)}
            />
            <span>凑满 N 个数后 1.5s 提前断流省费</span>
          </label>

          <label className="row">
            <input
              type="checkbox"
              checked={strictMode}
              onChange={(e) => setStrictMode(e.target.checked)}
            />
            <span>严格模式（3 条完整未截断）</span>
          </label>
        </div>
      </div>

      {props.runs.length === 0 ? (
        <div className="card muted">尚无指纹检测记录。</div>
      ) : (
        props.runs.slice(0, 8).map((run) => {
          const isRunning = props.activeRunIds.includes(run.id);
          return (
            <div key={run.id} className="card stack">
              <div className="space-between">
                <div className="row">
                  <strong>指纹批次</strong>
                  <span className="badge">快照: {run.snapshotSha256.slice(0, 10)}</span>
                  {run.includeTokenizer && <span className="badge badge-ok">含分词器探测</span>}
                  {isRunning && <span className="badge badge-warn">运行中…</span>}
                  <span className="muted">{new Date(run.createdAt).toLocaleString()}</span>
                </div>
                <div className="row">
                  {isRunning && (
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() => void props.api.cancelRun(run.id)}
                    >
                      取消任务
                    </button>
                  )}
                  <button className="btn btn-sm" onClick={() => handleRun(run.snapshotSha256)}>
                    锁定原快照复测
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={async () => {
                      await props.api.setRunProtected(run.id, !run.protected);
                      await props.onReload();
                    }}
                  >
                    {run.protected ? '已保护' : '保护'}
                  </button>
                  <button
                    className="btn btn-sm btn-danger"
                    disabled={Boolean(run.protected) || isRunning}
                    onClick={async () => {
                      await props.api.deleteRun(run.id);
                      await props.onReload();
                    }}
                  >
                    删除
                  </button>
                </div>
              </div>

              <div className="stack">
                {run.items.map((item) => (
                  <div key={item.id} className="card stack" style={{ background: 'var(--bg)' }}>
                    <div className="space-between">
                      <div>
                        <strong>{item.target.model}</strong>
                        <span className="muted" style={{ marginLeft: 8 }}>
                          {item.target.providerLabel} · {maskAccountName(item.target.accountLabel, props.masked)}
                        </span>
                      </div>
                      <div className="row">
                        <span
                          className={`badge ${
                            item.routeVerification.status === 'verified'
                              ? 'badge-ok'
                              : item.routeVerification.status === 'violation'
                                ? 'badge-danger'
                                : 'badge-warn'
                          }`}
                        >
                          路由: {item.routeVerification.status}
                        </span>
                        <span
                          className={`badge ${
                            item.status === 'aborted'
                              ? 'badge-warn'
                              : item.decision === 'scored'
                                ? 'badge-ok'
                                : item.decision === 'route_rejected' || item.decision === 'not_model'
                                  ? 'badge-danger'
                                  : 'badge-warn'
                          }`}
                        >
                          {item.status === 'aborted' ? '已中止' : `判定: ${item.decision}`}
                        </span>
                        {item.status === 'pending' ? (
                          <span className="badge">排队中</span>
                        ) : item.status === 'running' ? (
                          <span className="badge badge-warn">
                            已用{' '}
                            {(
                              Math.max(
                                0,
                                nowMs - (Date.parse(item.startedAt || run.createdAt) || nowMs),
                              ) / 1000
                            ).toFixed(1)}
                            s
                          </span>
                        ) : (
                          <span className="badge">{(item.latencyMs / 1000).toFixed(1)}s</span>
                        )}
                      </div>
                    </div>

                    {item.note && <div className="muted">{item.note}</div>}

                    {item.candidates.length > 0 && (
                      <table className="table">
                        <thead>
                          <tr>
                            <th>#</th>
                            <th>候选模型（闭集参考库）</th>
                            <th>家族</th>
                            <th>综合分</th>
                            <th>闭集校准概率</th>
                          </tr>
                        </thead>
                        <tbody>
                          {item.candidates.slice(0, 5).map((cand) => (
                            <tr key={cand.id}>
                              <td>{cand.rank}</td>
                              <td>
                                <strong>{cand.displayName}</strong>
                              </td>
                              <td>{cand.familyName}</td>
                              <td>{cand.score.toFixed(3)}</td>
                              <td>
                                {cand.probability !== null ? (
                                  <div className="row">
                                    <div className="bar-track">
                                      <div
                                        className="bar-fill"
                                        style={{ width: `${Math.round(cand.probability * 100)}%` }}
                                      />
                                    </div>
                                    <span>{(cand.probability * 100).toFixed(1)}%</span>
                                  </div>
                                ) : (
                                  <span className="muted">无校准概率</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}

                    <div className="row">
                      {item.samples.map((s) => (
                        <span
                          key={s.index}
                          className={`badge ${s.valid ? 'badge-ok' : 'badge-warn'}`}
                          title={`lag1=${s.diagnostics?.lag1Autocorr ?? '-'} adj<=20=${s.diagnostics?.adjacentSmallStepRatio ?? '-'} gap1-3<=20=${s.diagnostics?.gap13SmallStepRatio ?? '-'}`}
                        >
                          #{s.index} [{s.language}] {s.parsedCount}/{s.expectedCount}
                          {s.truncatedEarly ? ' ⚡早停' : ''}
                          {s.diagnostics?.hasNegativeOrDecimal ? ' ⚠含小数/负数' : ''}
                        </span>
                      ))}
                    </div>

                    {item.tokenizerProbe && (
                      <div className="alert stack" style={{ gap: 6 }}>
                        <div className="space-between">
                          <strong>
                            第二验证维度 · 差分分词器主动探测（{item.tokenizerProbe.answeredProbes} 次探针）
                          </strong>
                          {item.tokenizerProbe.verdict ? (
                            <span
                              className={`badge ${
                                item.tokenizerProbe.verdict.status === 'match'
                                  ? 'badge-ok'
                                  : item.tokenizerProbe.verdict.status === 'mismatch'
                                    ? 'badge-danger'
                                    : 'badge-warn'
                              }`}
                            >
                              {item.tokenizerProbe.verdict.status === 'match'
                                ? '分词器与声明一致'
                                : item.tokenizerProbe.verdict.status === 'mismatch'
                                  ? '分词器与声明冲突'
                                  : item.tokenizerProbe.verdict.status === 'unmapped'
                                    ? '未映射模型'
                                    : '尚无定论'}
                            </span>
                          ) : (
                            <span className="badge badge-danger">探测失败</span>
                          )}
                        </div>
                        {item.tokenizerProbe.baselineDrift && (
                          <div style={{ color: 'var(--danger)', fontSize: 12 }}>
                            ⚠ 检测到首尾基准输入 Token 飘移，上游可能存在动态提示词注入。
                          </div>
                        )}
                        {item.tokenizerProbe.verdict && (
                          <div className="muted">
                            判定谱系：{item.tokenizerProbe.verdict.topSeries || item.tokenizerProbe.verdict.topClass}
                            {' · '}置信度 {((item.tokenizerProbe.verdict.topProbability || 0) * 100).toFixed(1)}%
                            {' · '}未收录概率 {((item.tokenizerProbe.verdict.unknownProbability || 0) * 100).toFixed(1)}%
                            {item.tokenizerProbe.verdict.note ? ` · ${item.tokenizerProbe.verdict.note}` : ''}
                          </div>
                        )}
                        {item.tokenizerProbe.error && (
                          <div style={{ color: 'var(--danger)', fontSize: 12 }}>{item.tokenizerProbe.error}</div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
