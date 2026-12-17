import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type {
  AccountTarget,
  DegradationVerdict,
  LabRun,
  PelicanAudit,
  PelicanRun,
  ReasoningRun,
  VisualJudgeDimensions,
  VisualJudgeResult,
} from '../types.ts';
import { callMagpieGateway, type GatewayContentPart } from '../magpie/gateway.ts';
import type { LabStore } from '../storage/store.ts';

/**
 * Checks whether a candidate judge model belongs to the same model identity as the evaluated model
 * to prevent self-judging bias (inspired by PelicanBench grading.py).
 */
export function isSameModelFamily(testedModel: string, judgeModel: string): boolean {
  const norm = (s: string) =>
    String(s || '')
      .toLowerCase()
      .replace(/^[^/]+\//, '')
      .replace(/-\d{8}$/, '')
      .replace(/-preview$|-latest$/, '')
      .trim();
  const a = norm(testedModel);
  const b = norm(judgeModel);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}-`) || b.startsWith(`${a}-`);
}

/**
 * Computes frame-to-frame byte/pixel change ratio across captured PNG data URLs.
 */
export function computeFrameMotionScore(frameDataUrls: string[]): {
  motionDetected: boolean;
  frameDiffScore: number;
} {
  if (frameDataUrls.length < 2) {
    return { motionDetected: false, frameDiffScore: 0 };
  }
  const buffers = frameDataUrls.map((url) => {
    const comma = url.indexOf(',');
    const b64 = comma >= 0 ? url.slice(comma + 1) : url;
    return Buffer.from(b64, 'base64');
  });

  let pairDiffSum = 0;
  let pairs = 0;
  for (let i = 1; i < buffers.length; i++) {
    const a = buffers[i - 1];
    const b = buffers[i];
    const minLen = Math.min(a.length, b.length);
    const maxLen = Math.max(a.length, b.length, 1);
    const diffBytes = Math.abs(a.length - b.length);
    const step = Math.max(1, Math.floor(minLen / 4096));
    let sampled = 0;
    let sampledDiff = 0;
    for (let j = 0; j < minLen; j += step) {
      sampled++;
      if (a[j] !== b[j]) sampledDiff++;
    }
    const byteRatio = Math.min(1, diffBytes / maxLen + (sampled > 0 ? sampledDiff / sampled : 0));
    pairDiffSum += byteRatio;
    pairs++;
  }
  const frameDiffScore = pairs > 0 ? Math.round((pairDiffSum / pairs) * 1000) / 1000 : 0;
  return {
    motionDetected: frameDiffScore >= 0.005,
    frameDiffScore,
  };
}

/**
 * Applies PelicanBench-inspired 25/25/20/15/15 rubric scoring with critical-item caps.
 * Guarantees `cappedTotal <= sum(dimensions)` after dimension-level caps are applied.
 */
export function applyVisualJudgeRubric(params: {
  rawDimensions: Partial<VisualJudgeDimensions>;
  motionDetected: boolean;
  audit?: PelicanAudit;
}): {
  dimensions: VisualJudgeDimensions;
  rawTotal: number;
  cappedTotal: number;
  capReasons: string[];
} {
  const clamp = (v: unknown, max: number) => {
    const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
    return Math.max(0, Math.min(max, Math.round(n)));
  };

  const dimensions: VisualJudgeDimensions = {
    pelicanAnatomy: clamp(params.rawDimensions.pelicanAnatomy, 25),
    bicycleMechanics: clamp(params.rawDimensions.bicycleMechanics, 25),
    motionQuality: clamp(params.rawDimensions.motionQuality, 20),
    scenePromptAdherence: clamp(params.rawDimensions.scenePromptAdherence, 15),
    aestheticCraft: clamp(params.rawDimensions.aestheticCraft, 15),
  };

  const rawTotal =
    dimensions.pelicanAnatomy +
    dimensions.bicycleMechanics +
    dimensions.motionQuality +
    dimensions.scenePromptAdherence +
    dimensions.aestheticCraft;

  let ceiling = 100;
  const capReasons: string[] = [];

  if (!params.motionDetected) {
    if (dimensions.motionQuality > 4) {
      dimensions.motionQuality = 4;
    }
    ceiling = Math.min(ceiling, 55);
    capReasons.push('未检测到帧间运动变化，动效≤4且总分封顶 55');
  }
  if (params.audit && !params.audit.hasChallengeCode) {
    if (dimensions.scenePromptAdherence > 5) {
      dimensions.scenePromptAdherence = 5;
    }
    ceiling = Math.min(ceiling, 65);
    capReasons.push('缺少 6 位防背题校验码，场景口令≤5且总分封顶 65');
  }
  if (dimensions.pelicanAnatomy < 8 || dimensions.bicycleMechanics < 8) {
    ceiling = Math.min(ceiling, 45);
    capReasons.push('鹈鹕主体或自行车结构严重缺失（关键项 < 8），总分封顶 45');
  }

  const adjustedSum =
    dimensions.pelicanAnatomy +
    dimensions.bicycleMechanics +
    dimensions.motionQuality +
    dimensions.scenePromptAdherence +
    dimensions.aestheticCraft;

  const cappedTotal = Math.min(adjustedSum, ceiling);

  return { dimensions, rawTotal, cappedTotal, capReasons };
}

export function detectHeadlessChromeBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.MODEL_LAB_PRO_CHROME_PATH?.trim() || env.CHROME_PATH?.trim();
  if (explicit && existsSync(explicit)) return explicit;

  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : [
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
          ];

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

interface CdpTransport {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>>;
  close(): void;
}

async function runCdpCaptureSequence(
  transport: CdpTransport,
  htmlDoc: string,
  frameCount: number,
): Promise<string[]> {
  const { targetId } = (await transport.send('Target.createTarget', { url: 'about:blank' })) as { targetId: string };
  const { sessionId } = (await transport.send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId: string };
  await transport.send('Page.enable', {}, sessionId);
  await transport.send('Network.enable', {}, sessionId);
  // Block all external HTTP(S) network requests cleanly WITHOUT hanging Fetch.requestPaused!
  await transport.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] }, sessionId);
  await transport.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 800, height: 500, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );

  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(htmlDoc)}`;
  await transport.send('Page.navigate', { url: dataUrl }, sessionId);
  await new Promise((r) => setTimeout(r, 350));

  const frames: string[] = [];
  for (let i = 0; i < frameCount; i++) {
    const tSec = i * 0.4;
    await transport.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
          document.querySelectorAll('svg').forEach(s => { try { s.pauseAnimations?.(); s.setCurrentTime?.(${tSec}); } catch {} });
          document.getAnimations?.().forEach(a => { try { a.pause(); a.currentTime = ${tSec * 1000}; } catch {} });
        })()`,
      },
      sessionId,
    );
    await new Promise((r) => setTimeout(r, 60));
    const shot = (await transport.send('Page.captureScreenshot', { format: 'png' }, sessionId)) as { data?: string };
    if (shot.data) {
      frames.push(`data:image/png;base64,${shot.data}`);
    }
  }
  return frames;
}

/**
 * Cross-platform headless Chrome/Edge CDP 6-frame capture:
 * - Linux/macOS: uses --remote-debugging-pipe (FD 3/4)
 * - Windows: uses --remote-debugging-port=0 + local DevTools WebSocket
 * Always binds child error/exit handlers so spawn errors NEVER crash the shared Magpie Bun host.
 */
export async function captureFramesHeadlessCdp(
  htmlDoc: string,
  frameCount = 6,
): Promise<{ available: boolean; frames: string[]; reason?: string }> {
  const chromePath = detectHeadlessChromeBinary();
  if (!chromePath) {
    return {
      available: false,
      frames: [],
      reason: '当前环境未检测到 Chrome/Chromium（如 Magpie Docker 无头镜像），请使用前端浏览器抽帧一键补评或挂载 Chromium。',
    };
  }

  if (process.platform === 'win32') {
    return captureViaDebugPortWebSocket(chromePath, htmlDoc, frameCount);
  }
  return captureViaDebugPipe(chromePath, htmlDoc, frameCount);
}

async function captureViaDebugPortWebSocket(
  chromePath: string,
  htmlDoc: string,
  frameCount: number,
): Promise<{ available: boolean; frames: string[]; reason?: string }> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (res: { available: boolean; frames: string[]; reason?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Ignore
      }
      resolvePromise(res);
    };

    const child = spawn(
      chromePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--remote-debugging-port=0',
        '--window-size=800,500',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );

    const timer = setTimeout(() => {
      finish({ available: true, frames: [], reason: '无头 Chrome 抽帧超时（25s）。' });
    }, 25_000);

    child.on('error', (err) => {
      finish({ available: false, frames: [], reason: `无法启动无头浏览器：${err.message}` });
    });
    child.on('exit', (code) => {
      if (!settled) {
        finish({ available: true, frames: [], reason: `无头浏览器提前退出（code=${code}）。` });
      }
    });

    let stderrBuf = '';
    let connected = false;
    child.stderr?.on('data', (chunk: Buffer) => {
      if (connected || settled) return;
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
      if (!match) return;
      connected = true;

      const wsUrl = match[1];
      const ws = new WebSocket(wsUrl);
      let nextId = 1;
      const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();

      const transport: CdpTransport = {
        send: (method, params = {}, sessionId) =>
          new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { resolve: res, reject: rej });
            ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
          }),
        close: () => {
          try {
            ws.close();
          } catch {
            // Ignore
          }
        },
      };

      ws.addEventListener('message', (evt) => {
        try {
          const msg = JSON.parse(String(evt.data)) as { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
            else p.resolve(msg.result || {});
          }
        } catch {
          // Ignore
        }
      });

      ws.addEventListener('error', () => {
        finish({ available: true, frames: [], reason: '无头浏览器 DevTools WebSocket 连接失败。' });
      });

      ws.addEventListener('open', () => {
        runCdpCaptureSequence(transport, htmlDoc, frameCount)
          .then((frames) => {
            transport.close();
            finish({ available: true, frames });
          })
          .catch((err) => {
            transport.close();
            finish({ available: true, frames: [], reason: (err as Error).message });
          });
      });
    });
  });
}

async function captureViaDebugPipe(
  chromePath: string,
  htmlDoc: string,
  frameCount: number,
): Promise<{ available: boolean; frames: string[]; reason?: string }> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (res: { available: boolean; frames: string[]; reason?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Ignore
      }
      resolvePromise(res);
    };

    const child = spawn(
      chromePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--remote-debugging-pipe',
        '--window-size=800,500',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    );

    const timer = setTimeout(() => {
      finish({ available: true, frames: [], reason: '无头 Chrome 抽帧超时（25s）。' });
    }, 25_000);

    child.on('error', (err) => {
      finish({ available: false, frames: [], reason: `无法启动无头浏览器：${err.message}` });
    });
    child.on('exit', (code) => {
      if (!settled) {
        finish({ available: true, frames: [], reason: `无头浏览器提前退出（code=${code}）。` });
      }
    });

    const cdpIn = child.stdio[3] as NodeJS.WritableStream | null;
    const cdpOut = child.stdio[4] as NodeJS.ReadableStream | null;
    if (!cdpIn || !cdpOut) {
      finish({ available: false, frames: [], reason: '无法打开 Chrome CDP 管道。' });
      return;
    }

    let nextId = 1;
    const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
    let buf = Buffer.alloc(0);

    const transport: CdpTransport = {
      send: (method, params = {}, sessionId) =>
        new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej });
          const payload = JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params });
          cdpIn.write(Buffer.concat([Buffer.from(payload, 'utf8'), Buffer.from([0])]));
        }),
      close: () => {},
    };

    cdpOut.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      let zeroIdx = buf.indexOf(0);
      while (zeroIdx >= 0) {
        const raw = buf.subarray(0, zeroIdx).toString('utf8');
        buf = buf.subarray(zeroIdx + 1);
        try {
          const msg = JSON.parse(raw) as { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
            else p.resolve(msg.result || {});
          }
        } catch {
          // Ignore malformed CDP message
        }
        zeroIdx = buf.indexOf(0);
      }
    });

    runCdpCaptureSequence(transport, htmlDoc, frameCount)
      .then((frames) => finish({ available: true, frames }))
      .catch((err) => finish({ available: true, frames: [], reason: (err as Error).message }));
  });
}

export interface RunVisualJudgeOptions {
  gatewayUrl: string;
  apiKey: string;
  judgeTarget: AccountTarget;
  testedTarget: AccountTarget;
  sceneTitle: string;
  challengeCode: string;
  frames: string[];
  captureMode: 'browser-svg' | 'headless-cdp';
  audit?: PelicanAudit;
  store?: LabStore;
  signal?: AbortSignal;
}

export async function runVisualJudge(opts: RunVisualJudgeOptions): Promise<VisualJudgeResult> {
  if (isSameModelFamily(opts.testedTarget.model, opts.judgeTarget.model)) {
    throw new Error(
      `已禁止同名模型自评：被测模型 (${opts.testedTarget.model}) 与视觉评委 (${opts.judgeTarget.model}) 属于同一模型，请选择独立视觉模型担任评委。`,
    );
  }
  if (!opts.frames.length) {
    throw new Error('缺少可用于视觉评判的动画帧图片。');
  }

  const { motionDetected, frameDiffScore } = computeFrameMotionScore(opts.frames);

  const judgePrompt = [
    'You are an objective visual animation judge evaluating a pelican-riding-a-bicycle benchmark.',
    `Scene requirement: "${opts.sceneTitle}"`,
    `Required 6-character challenge code badge: "${opts.challengeCode}"`,
    `Number of sequential animation frames attached: ${opts.frames.length}`,
    '',
    'Score each dimension strictly as an integer:',
    '- pelicanAnatomy (0..25): Recognizable pelican silhouette, large beak/pouch, wings, posture seated on bike.',
    '- bicycleMechanics (0..25): Two wheels, frame geometry, handlebars, pedals/feet alignment.',
    '- motionQuality (0..20): Visible wheel rotation, pedaling motion, wing/body animation, background movement across frames.',
    '- scenePromptAdherence (0..15): Matches requested scene props/lighting and clearly displays the 6-character code.',
    '- aestheticCraft (0..15): Clean composition, color harmony, visual polish.',
    '',
    'Respond ONLY with a single JSON object (no markdown fences):',
    '{"pelicanAnatomy":0,"bicycleMechanics":0,"motionQuality":0,"scenePromptAdherence":0,"aestheticCraft":0,"summary":"1-2 sentence Chinese summary"}',
  ].join('\n');

  const content: GatewayContentPart[] = [
    { type: 'text', text: judgePrompt },
    ...opts.frames.slice(0, 6).map((url) => ({
      type: 'image_url' as const,
      image_url: { url, detail: 'low' as const },
    })),
  ];

  const res = await callMagpieGateway({
    gatewayUrl: opts.gatewayUrl,
    apiKey: opts.apiKey,
    target: opts.judgeTarget,
    messages: [{ role: 'user', content }],
    stream: opts.judgeTarget.protocol === 'responses',
    maxTokens: 1024,
    timeoutMs: 90_000,
    signal: opts.signal,
  });

  if (opts.store) {
    await opts.store.recordUsage(
      opts.judgeTarget.provider,
      opts.judgeTarget.accountLabel,
      opts.judgeTarget.model,
      res.usage,
    );
  }

  const jsonMatch = res.text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error('视觉评委未返回有效的 JSON 评分结构。');
  }
  const parsed = JSON.parse(jsonMatch[0]) as Partial<VisualJudgeDimensions> & { summary?: string };

  const scored = applyVisualJudgeRubric({
    rawDimensions: parsed,
    motionDetected,
    audit: opts.audit,
  });

  return {
    judgeModel: opts.judgeTarget.model,
    judgeProvider: opts.judgeTarget.provider,
    captureMode: opts.captureMode,
    frameCount: opts.frames.length,
    motionDetected,
    frameDiffScore,
    dimensions: scored.dimensions,
    rawTotal: scored.rawTotal,
    cappedTotal: scored.cappedTotal,
    capReasons: scored.capReasons,
    summary: String(parsed.summary || '已完成视觉多帧自动评分。').slice(0, 400),
    judgedAt: new Date().toISOString(),
  };
}

/**
 * Statistical degradation detector (PelicanBench verdict rule):
 * Only includes completed (`status === 'done'`) items — aborted/partial runs are strictly excluded.
 */
export function evaluateDegradationVerdicts(runs: LabRun[]): DegradationVerdict[] {
  const series = new Map<
    string,
    {
      model: string;
      accountLabel: string;
      metric: 'visual_score' | 'reasoning_accuracy';
      points: Array<{ at: string; score: number }>;
    }
  >();

  const pushPoint = (
    targetKey: string,
    model: string,
    accountLabel: string,
    metric: 'visual_score' | 'reasoning_accuracy',
    at: string,
    score: number,
  ) => {
    const k = `${metric}::${targetKey}`;
    let entry = series.get(k);
    if (!entry) {
      entry = { model, accountLabel, metric, points: [] };
      series.set(k, entry);
    }
    entry.points.push({ at, score });
  };

  for (const run of runs) {
    if (run.module === 'pelican') {
      for (const item of (run as PelicanRun).items) {
        if (item.status === 'done' && item.visualJudge) {
          const targetKey = `${item.target.provider}/${item.target.accountLabel}/${item.target.model}`;
          pushPoint(
            targetKey,
            item.target.model,
            item.target.accountLabel,
            'visual_score',
            run.createdAt,
            item.visualJudge.cappedTotal,
          );
        }
      }
    } else if (run.module === 'reasoning') {
      for (const item of (run as ReasoningRun).items) {
        if (item.status === 'done' && item.totalCount > 0 && item.answers.length === item.totalCount) {
          const targetKey = `${item.target.provider}/${item.target.accountLabel}/${item.target.model}`;
          pushPoint(
            targetKey,
            item.target.model,
            item.target.accountLabel,
            'reasoning_accuracy',
            run.createdAt,
            item.accuracy,
          );
        }
      }
    }
  }

  const verdicts: DegradationVerdict[] = [];
  for (const [key, entry] of series.entries()) {
    const sorted = [...entry.points].sort((a, b) => a.at.localeCompare(b.at));
    const targetKey = key.slice(key.indexOf('::') + 2);
    if (sorted.length < 4) {
      verdicts.push({
        targetKey,
        model: entry.model,
        accountLabel: entry.accountLabel,
        metric: entry.metric,
        status: 'insufficient_data',
        comparableCount: sorted.length,
        baselineMean: sorted.length ? avg(sorted.map((p) => p.score)) : 0,
        recentMean: sorted.length ? avg(sorted.map((p) => p.score)) : 0,
        dropPoints: 0,
        roundsDropped: 0,
        evaluatedAt: new Date().toISOString(),
      });
      continue;
    }

    const recent = sorted.slice(-3);
    const baseline = sorted.slice(0, -3);
    const baselineMean = avg(baseline.map((p) => p.score));
    const recentMean = avg(recent.map((p) => p.score));
    const dropPoints = Math.round((baselineMean - recentMean) * 10) / 10;
    const roundsDropped = recent.filter((p) => baselineMean - p.score >= 15).length;
    const isDegraded = dropPoints >= 15 && roundsDropped >= Math.ceil((recent.length * 2) / 3);

    verdicts.push({
      targetKey,
      model: entry.model,
      accountLabel: entry.accountLabel,
      metric: entry.metric,
      status: isDegraded ? 'degraded' : 'stable',
      comparableCount: sorted.length,
      baselineMean: Math.round(baselineMean * 10) / 10,
      recentMean: Math.round(recentMean * 10) / 10,
      dropPoints,
      roundsDropped,
      evaluatedAt: new Date().toISOString(),
    });
  }

  return verdicts.sort((a, b) => b.dropPoints - a.dropPoints);
}

function avg(nums: number[]): number {
  if (!nums.length) return 0;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}
