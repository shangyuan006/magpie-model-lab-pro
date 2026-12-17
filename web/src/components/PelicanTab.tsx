import { useEffect, useState } from 'react';
import type { AccountTarget, PelicanRun, PelicanRunItem } from '../../../src/types.ts';
import type { BootstrapPayload, LabApiClient } from '../api.ts';
import { downloadBlob, maskAccountName } from '../magpie-bridge.ts';
import {
  buildSandboxedPreviewDataUrl,
  captureSvgFramesInBrowser,
  exportSvgAsGifBlob,
  exportSvgAsPngBlob,
} from '../svg-capture.ts';

interface PelicanTabProps {
  api: LabApiClient;
  runs: PelicanRun[];
  scenes: BootstrapPayload['scenes'];
  allTargets: AccountTarget[];
  selectedTargets: AccountTarget[];
  masked: boolean;
  chromeAvailable: boolean;
  busy: boolean;
  onRunStart: () => void;
  onRunEnd: () => void;
  onReload: () => Promise<void>;
  onError: (msg: string) => void;
}

export function PelicanTab(props: PelicanTabProps) {
  const [sceneId, setSceneId] = useState('');
  const [judgeTargetId, setJudgeTargetId] = useState('');
  const [previews, setPreviews] = useState<Record<string, { kind: 'svg' | 'html'; code: string }>>({});
  const [exportingKey, setExportingKey] = useState('');
  const [judgingKey, setJudgingKey] = useState('');

  const activeRun = props.runs[0] || null;

  useEffect(() => {
    if (!activeRun) return;
    for (const item of activeRun.items) {
      if (item.previewId && !previews[item.previewId]) {
        const pid = item.previewId;
        props.api
          .getPreviewPayload(pid)
          .then((payload) => {
            setPreviews((prev) => ({ ...prev, [pid]: { kind: payload.kind, code: payload.code } }));
          })
          .catch(() => {});
      }
    }
  }, [activeRun, previews, props.api]);

  const handleLaunch = async () => {
    if (!props.selectedTargets.length) {
      props.onError('请先在左侧选择至少一个模型目标。');
      return;
    }
    props.onRunStart();
    try {
      await props.api.runPelican(props.selectedTargets, sceneId || undefined);
      await props.onReload();
    } catch (err) {
      props.onError((err as Error).message);
    } finally {
      props.onRunEnd();
    }
  };

  const handleRetryFailed = async (run: PelicanRun, itemIds?: string[]) => {
    props.onRunStart();
    try {
      await props.api.retryPelican(run.id, itemIds);
      await props.onReload();
    } catch (err) {
      props.onError((err as Error).message);
    } finally {
      props.onRunEnd();
    }
  };

  const handleVisualJudge = async (run: PelicanRun, item: PelicanRunItem) => {
    const judge = props.allTargets.find((t) => t.id === judgeTargetId);
    if (!judge) {
      props.onError('请先在上方选择一个独立的视觉评委模型（不能与被测模型同名）。');
      return;
    }
    if (!item.previewId) return;
    setJudgingKey(item.id);
    props.onRunStart();
    try {
      let frames: string[] | undefined;
      let captureMode: 'browser-svg' | 'headless-cdp' = 'browser-svg';
      const art = previews[item.previewId] || (await props.api.getPreviewPayload(item.previewId));
      try {
        frames = await captureSvgFramesInBrowser(art.code, 6);
        captureMode = 'browser-svg';
      } catch (browserErr) {
        if (!props.chromeAvailable) {
          throw browserErr;
        }
        frames = undefined;
        captureMode = 'headless-cdp';
      }
      await props.api.runVisualJudge(run.id, item.id, {
        judgeTarget: judge,
        frames,
        captureMode,
      });
      await props.onReload();
    } catch (err) {
      props.onError((err as Error).message);
    } finally {
      setJudgingKey('');
      props.onRunEnd();
    }
  };

  const handleExport = async (item: PelicanRunItem, format: 'png' | 'gif') => {
    if (!item.previewId) return;
    setExportingKey(`${item.id}:${format}`);
    try {
      const art = previews[item.previewId] || (await props.api.getPreviewPayload(item.previewId));
      const blob =
        format === 'png' ? await exportSvgAsPngBlob(art.code) : await exportSvgAsGifBlob(art.code, 16, 10);
      downloadBlob(blob, `pelican-${item.target.model.replace(/[^a-z0-9._-]/gi, '_')}.${format}`);
    } catch (err) {
      props.onError((err as Error).message);
    } finally {
      setExportingKey('');
    }
  };

  return (
    <div className="stack">
      <div className="card stack">
        <div className="space-between">
          <div>
            <h3>鹈鹕骑车动画实验室 · 随机场景 + 6 位防背题口令 + 视觉自动评分</h3>
            <div className="muted">
              作品通过 data:text/html 双重沙箱 iframe 渲染；动图与视觉抽帧在浏览器端完成，Magpie 桌面端与无头 Docker 通用。
            </div>
          </div>
          <button className="btn btn-primary" disabled={props.busy} onClick={handleLaunch}>
            开始鹈鹕评测 ({props.selectedTargets.length})
          </button>
        </div>

        <div className="row">
          <label className="row">
            <span className="muted">场景：</span>
            <select className="select" value={sceneId} onChange={(e) => setSceneId(e.target.value)}>
              <option value="">随机防背题场景</option>
              {props.scenes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
          </label>

          <label className="row">
            <span className="muted">独立视觉评委：</span>
            <select
              className="select"
              value={judgeTargetId}
              onChange={(e) => setJudgeTargetId(e.target.value)}
            >
              <option value="">选择视觉评委模型（禁止同名自评）</option>
              {props.allTargets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.model} ({t.providerLabel} · {maskAccountName(t.accountLabel, props.masked)})
                </option>
              ))}
            </select>
          </label>

          <span className={`badge ${props.chromeAvailable ? 'badge-ok' : ''}`}>
            后台 CDP Chrome: {props.chromeAvailable ? '已就绪' : '无（自动使用前端 SVG 抽帧）'}
          </span>
        </div>
      </div>

      {props.runs.length === 0 ? (
        <div className="card muted">尚无鹈鹕评测记录。选择左侧模型并点击「开始鹈鹕评测」。</div>
      ) : (
        props.runs.slice(0, 6).map((run) => {
          const hasFailed = run.items.some((i) => i.status === 'error');
          return (
            <div key={run.id} className="card stack">
              <div className="space-between">
                <div className="row">
                  <strong>{run.sceneTitle}</strong>
                  <span className="badge">校验码: {run.challengeCode}</span>
                  <span className="muted">{new Date(run.createdAt).toLocaleString()}</span>
                </div>
                <div className="row">
                  {hasFailed && (
                    <button
                      className="btn btn-sm"
                      disabled={props.busy}
                      onClick={() => handleRetryFailed(run)}
                    >
                      仅重试失败项（保留成功作品）
                    </button>
                  )}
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

              <div className="grid-2">
                {run.items.map((item) => {
                  const preview = item.previewId ? previews[item.previewId] : undefined;
                  const routeBadgeClass =
                    item.routeVerification.status === 'verified'
                      ? 'badge-ok'
                      : item.routeVerification.status === 'violation'
                        ? 'badge-danger'
                        : 'badge-warn';

                  return (
                    <div key={item.id} className="card stack" style={{ background: 'var(--bg)' }}>
                      <div className="space-between">
                        <div>
                          <strong>{item.target.model}</strong>
                          <div className="muted">
                            {item.target.providerLabel} · {maskAccountName(item.target.accountLabel, props.masked)}
                          </div>
                        </div>
                        <div className="row">
                          <span className={`badge ${routeBadgeClass}`}>
                            路由: {item.routeVerification.status}
                          </span>
                          <span className="badge">{(item.latencyMs / 1000).toFixed(1)}s</span>
                        </div>
                      </div>

                      {preview ? (
                        <iframe
                          className="preview-frame"
                          sandbox="allow-scripts"
                          title={`${item.target.model}-${run.challengeCode}`}
                          src={buildSandboxedPreviewDataUrl(preview.kind, preview.code)}
                        />
                      ) : item.status === 'running' ? (
                        <div className="alert">模型生成中…</div>
                      ) : (
                        <div className="alert alert-danger">{item.error || '暂无预览'}</div>
                      )}

                      {item.audit && (
                        <div className="row">
                          <span className={`badge ${item.audit.hasAnimation ? 'badge-ok' : 'badge-warn'}`}>
                            {item.audit.hasAnimation ? '含动画指令' : '静态无动效'}
                          </span>
                          <span className={`badge ${item.audit.hasChallengeCode ? 'badge-ok' : 'badge-danger'}`}>
                            {item.audit.hasChallengeCode ? `校验码 ${run.challengeCode} ✓` : '缺少校验码'}
                          </span>
                          {item.audit.hasExternalResources && (
                            <span className="badge badge-danger">含外链（已拦截）</span>
                          )}
                          <span className="muted">{(item.audit.byteLength / 1024).toFixed(1)} KiB</span>
                        </div>
                      )}

                      {item.visualJudge && (
                        <div className="alert stack" style={{ gap: 6 }}>
                          <div className="space-between">
                            <strong>
                              视觉评分：{item.visualJudge.cappedTotal} / 100
                              {item.visualJudge.cappedTotal < item.visualJudge.rawTotal
                                ? `（原 ${item.visualJudge.rawTotal} 已封顶）`
                                : ''}
                            </strong>
                            <span className="muted">
                              评委: {item.visualJudge.judgeModel} ({item.visualJudge.captureMode}, {item.visualJudge.frameCount} 帧)
                            </span>
                          </div>
                          <div className="row">
                            <span className="badge">鹈鹕 {item.visualJudge.dimensions.pelicanAnatomy}/25</span>
                            <span className="badge">车架 {item.visualJudge.dimensions.bicycleMechanics}/25</span>
                            <span className="badge">动效 {item.visualJudge.dimensions.motionQuality}/20</span>
                            <span className="badge">场景口令 {item.visualJudge.dimensions.scenePromptAdherence}/15</span>
                            <span className="badge">美感 {item.visualJudge.dimensions.aestheticCraft}/15</span>
                          </div>
                          {item.visualJudge.capReasons.length > 0 && (
                            <div style={{ color: 'var(--warn)', fontSize: 12 }}>
                              封顶原因：{item.visualJudge.capReasons.join('；')}
                            </div>
                          )}
                          <div className="muted">{item.visualJudge.summary}</div>
                        </div>
                      )}

                      <div className="row">
                        {item.previewId && (
                          <>
                            <button
                              className="btn btn-sm btn-primary"
                              disabled={props.busy || judgingKey === item.id}
                              onClick={() => handleVisualJudge(run, item)}
                            >
                              {judgingKey === item.id ? '抽帧评判中…' : '6 帧视觉自动打分'}
                            </button>
                            <button
                              className="btn btn-sm"
                              disabled={exportingKey === `${item.id}:png`}
                              onClick={() => handleExport(item, 'png')}
                            >
                              导出 PNG
                            </button>
                            <button
                              className="btn btn-sm"
                              disabled={exportingKey === `${item.id}:gif`}
                              onClick={() => handleExport(item, 'gif')}
                            >
                              {exportingKey === `${item.id}:gif` ? '编码 GIF…' : '导出 GIF'}
                            </button>
                          </>
                        )}
                        {item.status === 'error' && (
                          <button
                            className="btn btn-sm"
                            disabled={props.busy}
                            onClick={() => handleRetryFailed(run, [item.id])}
                          >
                            单模型重试
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
