import { useEffect, useState } from 'react';
import type { AccountTarget, PelicanRun, PelicanRunItem, ReasoningEffortLevel } from '../../../src/types.ts';
import type { BootstrapPayload, LabApiClient } from '../api.ts';
import { copyTextSafely, exportBlobSafely, isEmbeddedInMagpie, maskAccountName } from '../magpie-bridge.ts';
import {
  buildSandboxedPreviewDataUrl,
  buildStandaloneArtworkHtml,
  captureSvgFramesInBrowser,
  exportSvgAsGifBlob,
  exportSvgAsPngBlob,
} from '../svg-capture.ts';

const REASONING_EFFORT_OPTIONS: Array<{ value: '' | ReasoningEffortLevel; label: string }> = [
  { value: '', label: '默认（不指定）' },
  { value: 'none', label: '关闭 (none)' },
  { value: 'minimal', label: '极低 (minimal)' },
  { value: 'low', label: '低 (low)' },
  { value: 'medium', label: '中 (medium)' },
  { value: 'high', label: '高 (high)' },
  { value: 'xhigh', label: '超高 (xhigh)' },
  { value: 'max', label: '最高 (max)' },
];

type ExportModalState =
  | { kind: 'image'; filename: string; dataUrl: string }
  | { kind: 'html'; filename: string; content: string };

interface PelicanTabProps {
  api: LabApiClient;
  runs: PelicanRun[];
  activeRunIds: string[];
  scenes: BootstrapPayload['scenes'];
  allTargets: AccountTarget[];
  selectedTargets: AccountTarget[];
  visualJudgeEnabled: boolean;
  onVisualJudgeEnabledChange: (enabled: boolean) => void;
  defaultJudgeTargetId?: string;
  onDefaultJudgeChange: (targetId: string) => void;
  masked: boolean;
  chromeAvailable: boolean;
  busy: boolean;
  onReload: () => Promise<void>;
  onError: (msg: string) => void;
  onNotice: (msg: string) => void;
}

export function PelicanTab(props: PelicanTabProps) {
  const [sceneId, setSceneId] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState<'' | ReasoningEffortLevel>('');
  const [judgeTargetId, setJudgeTargetId] = useState(props.defaultJudgeTargetId || '');
  const [previews, setPreviews] = useState<Record<string, { kind: 'svg' | 'html'; code: string }>>({});
  const [exportingKey, setExportingKey] = useState('');
  const [judgingKey, setJudgingKey] = useState('');
  const [modalExport, setModalExport] = useState<ExportModalState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (props.defaultJudgeTargetId && !judgeTargetId) {
      setJudgeTargetId(props.defaultJudgeTargetId);
    }
  }, [props.defaultJudgeTargetId, judgeTargetId]);

  const visibleRuns = props.runs.slice(0, 6);
  const hasRunningItem = visibleRuns.some((run) => run.items.some((item) => item.status === 'running'));

  useEffect(() => {
    if (!hasRunningItem) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [hasRunningItem]);

  // P0-7 fix: fetch preview payloads for ALL visible runs (not just runs[0]!)
  useEffect(() => {
    for (const run of visibleRuns) {
      for (const item of run.items) {
        if (item.previewId && !previews[item.previewId]) {
          const pid = item.previewId;
          props.api
            .getPreviewPayload(pid)
            .then((payload) => {
              setPreviews((prev) =>
                prev[pid] ? prev : { ...prev, [pid]: { kind: payload.kind, code: payload.code } },
              );
            })
            .catch(() => {});
        }
      }
    }
  }, [visibleRuns, previews, props.api]);

  const handleLaunch = async () => {
    if (!props.selectedTargets.length) {
      props.onError('请先在左侧选择至少一个模型目标。');
      return;
    }
    try {
      await props.api.runPelican(
        props.selectedTargets,
        sceneId || undefined,
        reasoningEffort || undefined,
      );
      await props.onReload();
    } catch (err) {
      props.onError((err as Error).message);
    }
  };

  const handleRetryFailed = async (run: PelicanRun, itemIds?: string[]) => {
    try {
      await props.api.retryPelican(run.id, itemIds);
      await props.onReload();
    } catch (err) {
      props.onError((err as Error).message);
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
    try {
      let frames: string[] | undefined;
      let captureMode: 'browser-svg' | 'headless-cdp' = 'browser-svg';
      // P0-3 fix: Prefer server headless CDP when Chrome is available (handles arbitrary HTML/CSS/Canvas/SMIL accurately);
      // fallback cleanly to enhanced browser SMIL+CSS SVG stepper when headless Chrome is unavailable (e.g. Docker).
      if (props.chromeAvailable) {
        frames = undefined;
        captureMode = 'headless-cdp';
      } else {
        const art = previews[item.previewId] || (await props.api.getPreviewPayload(item.previewId));
        frames = await captureSvgFramesInBrowser(art.code, 6);
        captureMode = 'browser-svg';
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
    }
  };

  const handleExport = async (run: PelicanRun, item: PelicanRunItem, format: 'png' | 'gif' | 'html') => {
    if (!item.previewId) return;
    setExportingKey(`${item.id}:${format}`);
    try {
      const art = previews[item.previewId] || (await props.api.getPreviewPayload(item.previewId));
      const filename = `pelican-${item.target.model.replace(/[^a-z0-9._-]/gi, '_')}.${format}`;

      if (format === 'html') {
        const htmlDoc = buildStandaloneArtworkHtml(
          art.kind,
          art.code,
          `${item.target.model} - ${run.sceneTitle} (${run.challengeCode})`,
        );
        if (isEmbeddedInMagpie()) {
          const copied = await copyTextSafely(htmlDoc);
          setModalExport({ kind: 'html', filename, content: htmlDoc });
          props.onNotice(
            copied
              ? `已复制完整 HTML 源码到剪贴板（${(htmlDoc.length / 1024).toFixed(1)} KiB），粘贴另存为 ${filename} 即可直接打开。`
              : `Magpie 沙箱不支持直接下载 .html 文件，请在下方预览框全选复制并另存为 ${filename}。`,
          );
          return;
        }
        const blob = new Blob([htmlDoc], { type: 'text/html;charset=utf-8' });
        const res = await exportBlobSafely(blob, filename);
        if (res.savedVia === 'browser') {
          props.onNotice(`已开始下载 ${filename}`);
        } else {
          setModalExport({ kind: 'html', filename, content: htmlDoc });
        }
        return;
      }

      const blob =
        format === 'png' ? await exportSvgAsPngBlob(art.code) : await exportSvgAsGifBlob(art.code, 16, 10);
      const res = await exportBlobSafely(blob, filename);
      if (res.savedVia === 'magpie') {
        props.onNotice(`已通过 Magpie 宿主保存 ${filename}`);
      } else if (res.savedVia === 'modal' && res.dataUrl) {
        setModalExport({ kind: 'image', filename, dataUrl: res.dataUrl });
      }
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
            <h3>鹈鹕骑车动画实验室 · 随机场景 + 6 位防背题口令</h3>
            <div className="muted">
              作品通过 data:text/html 双重沙箱 iframe 渲染，支持异步排队、中途取消与纯前端导出；视觉自动评分为可选开关（默认关闭）。
            </div>
          </div>
          <button className="btn btn-primary" onClick={handleLaunch}>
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
            <span className="muted">思考强度：</span>
            <select
              className="select"
              value={reasoningEffort}
              onChange={(e) => setReasoningEffort(e.target.value as '' | ReasoningEffortLevel)}
            >
              {REASONING_EFFORT_OPTIONS.map((opt) => (
                <option key={opt.value || 'default'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="row">
            <input
              type="checkbox"
              checked={props.visualJudgeEnabled}
              onChange={(e) => props.onVisualJudgeEnabledChange(e.target.checked)}
            />
            <span>启用视觉自动评分（可选）</span>
          </label>

          {props.visualJudgeEnabled && (
            <>
              <label className="row">
                <span className="muted">独立视觉评委：</span>
                <select
                  className="select"
                  value={judgeTargetId}
                  onChange={(e) => {
                    setJudgeTargetId(e.target.value);
                    props.onDefaultJudgeChange(e.target.value);
                  }}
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
                抽帧模式: {props.chromeAvailable ? '优先无头 Chrome CDP（全动画支持）' : '前端 SVG SMIL+CSS 步进'}
              </span>
            </>
          )}
        </div>
      </div>

      {modalExport && (
        <div className="card stack" style={{ borderColor: 'var(--accent)' }}>
          <div className="space-between">
            <strong>
              {modalExport.kind === 'image'
                ? `沙箱内动图导出预览：${modalExport.filename}（右键图片「另存为」即可保存）`
                : `HTML 单文件源码导出：${modalExport.filename}（保存为 .html 即可双击打开播放）`}
            </strong>
            <div className="row">
              {modalExport.kind === 'html' && (
                <button
                  className="btn btn-sm btn-primary"
                  onClick={async () => {
                    const ok = await copyTextSafely(modalExport.content);
                    props.onNotice(
                      ok
                        ? `已复制 ${modalExport.filename} 完整源码到剪贴板`
                        : '复制失败，请手动全选下方源码复制。',
                    );
                  }}
                >
                  复制完整 HTML
                </button>
              )}
              <button className="btn btn-sm" onClick={() => setModalExport(null)}>
                关闭
              </button>
            </div>
          </div>
          {modalExport.kind === 'image' ? (
            <img
              src={modalExport.dataUrl}
              alt={modalExport.filename}
              style={{ maxWidth: 480, borderRadius: 8, border: '1px solid var(--border)' }}
            />
          ) : (
            <textarea
              className="input"
              readOnly
              rows={10}
              value={modalExport.content}
              onFocus={(e) => e.currentTarget.select()}
              style={{ width: '100%', fontFamily: 'monospace', fontSize: 12, resize: 'vertical' }}
            />
          )}
        </div>
      )}

      {visibleRuns.length === 0 ? (
        <div className="card muted">尚无鹈鹕评测记录。选择左侧模型并点击「开始鹈鹕评测」。</div>
      ) : (
        visibleRuns.map((run) => {
          const isRunning = props.activeRunIds.includes(run.id);
          const hasFailed = run.items.some((i) => i.status === 'error' || i.status === 'aborted');
          return (
            <div key={run.id} className="card stack">
              <div className="space-between">
                <div className="row">
                  <strong>{run.sceneTitle}</strong>
                  <span className="badge">校验码: {run.challengeCode}</span>
                  {run.reasoningEffort && <span className="badge">思考: {run.reasoningEffort}</span>}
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
                  {!isRunning && hasFailed && (
                    <button className="btn btn-sm" onClick={() => handleRetryFailed(run)}>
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

                      {preview ? (
                        <iframe
                          className="preview-frame"
                          sandbox="allow-scripts"
                          title={`${item.target.model}-${run.challengeCode}`}
                          src={buildSandboxedPreviewDataUrl(preview.kind, preview.code)}
                        />
                      ) : item.status === 'running' || item.status === 'pending' ? (
                        <div className="alert">{item.status === 'running' ? '模型生成中…' : '排队等待中…'}</div>
                      ) : item.previewId ? (
                        <div className="alert">正在加载作品预览…</div>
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
                            {props.visualJudgeEnabled && (
                              <button
                                className="btn btn-sm btn-primary"
                                disabled={judgingKey === item.id}
                                onClick={() => handleVisualJudge(run, item)}
                              >
                                {judgingKey === item.id ? '抽帧评判中…' : '6 帧视觉自动打分'}
                              </button>
                            )}
                            <button
                              className="btn btn-sm"
                              disabled={exportingKey === `${item.id}:html`}
                              onClick={() => handleExport(run, item, 'html')}
                            >
                              导出 HTML
                            </button>
                            <button
                              className="btn btn-sm"
                              disabled={exportingKey === `${item.id}:png`}
                              onClick={() => handleExport(run, item, 'png')}
                            >
                              导出 PNG
                            </button>
                            <button
                              className="btn btn-sm"
                              disabled={exportingKey === `${item.id}:gif`}
                              onClick={() => handleExport(run, item, 'gif')}
                            >
                              {exportingKey === `${item.id}:gif` ? '编码 GIF…' : '导出 GIF'}
                            </button>
                          </>
                        )}
                        {(item.status === 'error' || item.status === 'aborted') && !isRunning && (
                          <button
                            className="btn btn-sm"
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
