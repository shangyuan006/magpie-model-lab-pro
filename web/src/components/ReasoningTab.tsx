import { useState } from 'react';
import type { AccountTarget, ReasoningRun } from '../../../src/types.ts';
import type { BootstrapPayload, LabApiClient } from '../api.ts';
import { maskAccountName } from '../magpie-bridge.ts';

interface ReasoningTabProps {
  api: LabApiClient;
  runs: ReasoningRun[];
  suites: BootstrapPayload['suites'];
  selectedTargets: AccountTarget[];
  masked: boolean;
  busy: boolean;
  onRunStart: () => void;
  onRunEnd: () => void;
  onReload: () => Promise<void>;
  onError: (msg: string) => void;
}

export function ReasoningTab(props: ReasoningTabProps) {
  const [suiteId, setSuiteId] = useState(props.suites[0]?.id || 'full-reasoning-v1');
  const [seedInput, setSeedInput] = useState('');

  const handleRun = async (customSuite?: string, customSeed?: number) => {
    if (!props.selectedTargets.length) {
      props.onError('请先在左侧选择至少一个模型目标。');
      return;
    }
    const parsedSeed =
      customSeed !== undefined
        ? customSeed
        : seedInput.trim()
          ? Number(seedInput.trim())
          : undefined;
    props.onRunStart();
    try {
      await props.api.runReasoning(props.selectedTargets, customSuite || suiteId, parsedSeed);
      await props.onReload();
    } catch (err) {
      props.onError((err as Error).message);
    } finally {
      props.onRunEnd();
    }
  };

  return (
    <div className="stack">
      <div className="card stack">
        <div className="space-between">
          <div>
            <h3>糖果推理与参数化防背题评测</h3>
            <div className="muted">
              按 Seed 动态生成数字参数（糖果递推 / 抽屉原理 / 分组钥匙 / 编号灯 / 同余 / 进制 / 障碍网格），纯确定性客观判分。
            </div>
          </div>
          <button className="btn btn-primary" disabled={props.busy} onClick={() => handleRun()}>
            开始推理评测 ({props.selectedTargets.length})
          </button>
        </div>

        <div className="row">
          <select className="select" value={suiteId} onChange={(e) => setSuiteId(e.target.value)}>
            {props.suites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} (v{s.version})
              </option>
            ))}
          </select>
          <input
            className="input"
            style={{ width: 170 }}
            placeholder="可选 Seed（留空随机）"
            value={seedInput}
            onChange={(e) => setSeedInput(e.target.value)}
          />
        </div>
      </div>

      {props.runs.length === 0 ? (
        <div className="card muted">尚无推理评测记录。</div>
      ) : (
        props.runs.slice(0, 8).map((run) => (
          <div key={run.id} className="card stack">
            <div className="space-between">
              <div className="row">
                <strong>{run.suiteId}</strong>
                <span className="badge">v{run.suiteVersion}</span>
                <span className="badge">Seed: {run.seed}</span>
                <span className="muted">{new Date(run.createdAt).toLocaleString()}</span>
              </div>
              <div className="row">
                <button
                  className="btn btn-sm"
                  disabled={props.busy}
                  onClick={() => handleRun(run.suiteId, run.seed)}
                >
                  按相同 Seed 原条件复测
                </button>
                <button
                  className="btn btn-sm btn-danger"
                  disabled={Boolean(run.protected)}
                  onClick={async () => {
                    await props.api.deleteRun(run.id);
                    await props.onReload();
                  }}
                >
                  删除
                </button>
              </div>
            </div>

            <table className="table">
              <thead>
                <tr>
                  <th>模型 / 账号</th>
                  <th>正确率</th>
                  <th>耗时</th>
                  <th>Token / 估费</th>
                  <th>路由核验</th>
                  <th>分题详情</th>
                </tr>
              </thead>
              <tbody>
                {run.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.target.model}</strong>
                      <div className="muted">
                        {item.target.providerLabel} · {maskAccountName(item.target.accountLabel, props.masked)}
                      </div>
                    </td>
                    <td>
                      <span
                        className={`badge ${item.accuracy >= 80 ? 'badge-ok' : item.accuracy >= 50 ? 'badge-warn' : 'badge-danger'}`}
                      >
                        {item.correctCount}/{item.totalCount} ({item.accuracy}%)
                      </span>
                    </td>
                    <td>{(item.latencyMs / 1000).toFixed(1)}s</td>
                    <td>
                      {item.usage.totalTokens} tok
                      {item.usage.estimatedCostUsd !== null ? ` · $${item.usage.estimatedCostUsd.toFixed(4)}` : ''}
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          item.routeVerification.status === 'verified'
                            ? 'badge-ok'
                            : item.routeVerification.status === 'violation'
                              ? 'badge-danger'
                              : 'badge-warn'
                        }`}
                      >
                        {item.routeVerification.status}
                      </span>
                    </td>
                    <td>
                      <div className="row" style={{ gap: 4 }}>
                        {item.answers.map((ans) => (
                          <span
                            key={ans.questionId}
                            className={`badge ${ans.correct ? 'badge-ok' : 'badge-danger'}`}
                            title={`${ans.title} | 期望 ${ans.expectedAnswer} | 提取 ${ans.extractedAnswer ?? '无'}`}
                          >
                            {ans.title.slice(0, 4)} {ans.correct ? '✓' : `✗(${ans.extractedAnswer ?? '-'})`}
                          </span>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))
      )}
    </div>
  );
}
