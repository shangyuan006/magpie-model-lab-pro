import { randomBytes, randomInt } from 'node:crypto';
import type {
  AccountTarget,
  PelicanAudit,
  PelicanRun,
  PelicanRunItem,
  ReasoningEffortLevel,
  TokenUsage,
} from '../types.ts';
import {
  callMagpieGateway,
  DEFAULT_ROUND_CHAR_BUDGET,
  DEFAULT_SINGLE_MODEL_CHAR_BUDGET,
  extractPartialUsage,
} from '../magpie/gateway.ts';
import type { LabStore } from '../storage/store.ts';
import type { EventStreamHub } from '../service/event-stream.ts';

export interface PelicanScene {
  id: string;
  title: string;
  setting: string;
  props: string;
  lighting: string;
}

export const PELICAN_SCENES: PelicanScene[] = [
  {
    id: 'golden-boardwalk',
    title: '落日海滨木栈道',
    setting: 'a wooden seaside boardwalk overlooking gentle rolling waves',
    props: 'two seagulls gliding overhead, a weathered lighthouse in the distance, and warm string lanterns',
    lighting: 'golden sunset sky with amber and coral gradients',
  },
  {
    id: 'bamboo-bridge',
    title: '晨雾竹林石桥',
    setting: 'an arched stone bridge crossing a tranquil pond surrounded by swaying bamboo stalks',
    props: 'floating lotus leaves, falling bamboo leaves, and soft morning mist layers',
    lighting: 'cool jade morning light with pale golden sunbeams',
  },
  {
    id: 'neon-alley',
    title: '雨夜霓虹街巷',
    setting: 'a wet cobblestone city lane lined with glowing neon shop signs and puddle reflections',
    props: 'falling diagonal rain streaks, steam rising from a grate, and glowing cyan/magenta signage',
    lighting: 'deep midnight indigo illuminated by neon reflections',
  },
  {
    id: 'alpine-cobble',
    title: '阿尔卑斯山谷石路',
    setting: 'a winding mountain village road with snow-capped peaks and pine trees behind',
    props: 'drifting clouds, spinning wooden windmill blades, and wildflowers along the verge',
    lighting: 'crisp clear alpine daylight',
  },
  {
    id: 'autumn-ginkgo',
    title: '金秋银杏大道',
    setting: 'a park promenade carpeted with golden ginkgo leaves and vintage iron streetlamps',
    props: 'drifting fan-shaped autumn leaves, a distant park bench, and rolling hills',
    lighting: 'warm late-afternoon autumn sunshine',
  },
  {
    id: 'rooftop-stars',
    title: '星空天文台屋顶',
    setting: 'a panoramic observatory terrace overlooking silhouettes of domes under a starry night sky',
    props: 'twinkling constellations, a slow shooting star, and a crescent moon',
    lighting: 'deep cosmic navy with silver moonlight highlights',
  },
];

const CHALLENGE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_ARTWORK_BYTES = 512 * 1024;

export function generateChallengeCode(): string {
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += CHALLENGE_ALPHABET[bytes[i] % CHALLENGE_ALPHABET.length];
  }
  return out;
}

export function pickPelicanScene(sceneId?: string): PelicanScene {
  if (sceneId) {
    const found = PELICAN_SCENES.find((s) => s.id === sceneId);
    if (found) return found;
  }
  return PELICAN_SCENES[randomInt(PELICAN_SCENES.length)];
}

export function buildPelicanPrompt(scene: PelicanScene, challengeCode: string): string {
  return [
    'Create a single self-contained animated SVG (preferred, width="800" height="500" viewBox="0 0 800 500") depicting a pelican riding a bicycle.',
    '',
    `Scene requirement: ${scene.setting}, featuring ${scene.props}, under ${scene.lighting}.`,
    `Anti-memorization verification badge: Render the exact 6-character code "${challengeCode}" clearly as visible SVG <text> on a small license plate or frame badge attached to the bicycle.`,
    '',
    'Technical requirements:',
    '1. Output a single standalone `<svg ...>...</svg>` (or single self-contained HTML document containing one main animated `<svg>`).',
    '2. Must animate smoothly in a loop using native SVG SMIL (`<animate>`, `<animateTransform>`) and/or CSS `@keyframes`: rotating spoked wheels, pedaling pelican legs/feet on the pedals, flapping or bobbing wings/beak pouch, and moving background parallax.',
    '3. Strictly NO external URLs, NO external fonts, NO external images, and NO network requests.',
    '4. Return the code inside one fenced code block (` ```svg ` or ` ```html `).',
  ].join('\n');
}

export interface ExtractedArtwork {
  kind: 'svg' | 'html';
  code: string;
  mainSvg: string | null;
}

/**
 * Extracts standalone SVG or HTML document from model output (code fences, bare tags, or JSON-wrapped).
 */
export function extractPelicanArtwork(rawText: string): ExtractedArtwork | null {
  let text = String(rawText ?? '').trim();
  if (!text) return null;

  // Unwrap accidental JSON wrapper { html / svg / code / content }
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const candidate = parsed.svg ?? parsed.html ?? parsed.code ?? parsed.content;
      if (typeof candidate === 'string' && candidate.trim()) {
        text = candidate.trim();
      }
    } catch {
      // Not JSON
    }
  }

  // Prefer fenced blocks (svg / html / xml)
  const fenceMatches = Array.from(text.matchAll(/```(?:svg|html|xml)?\s*\r?\n([\s\S]*?)```/gi));
  for (const match of fenceMatches) {
    const inner = match[1].trim();
    if (/<svg[\s>]/i.test(inner) || /<!doctype\s+html|<html[\s>]/i.test(inner)) {
      return classifyArtwork(inner);
    }
  }

  // Fallback to raw HTML document
  const htmlMatch = text.match(/(<!doctype\s+html[\s\S]*?<\/html>|<html[\s\S]*?<\/html>)/i);
  if (htmlMatch) {
    return classifyArtwork(htmlMatch[1].trim());
  }

  // Fallback to raw SVG element
  const svgMatch = text.match(/<svg[\s>][\s\S]*?<\/svg>/i);
  if (svgMatch) {
    return classifyArtwork(svgMatch[0].trim());
  }

  return null;
}

function classifyArtwork(code: string): ExtractedArtwork {
  const isFullHtml = /<!doctype\s+html|<html[\s>]/i.test(code);
  const mainSvg = extractMainSvgElement(code);
  if (!isFullHtml && mainSvg) {
    return { kind: 'svg', code: mainSvg, mainSvg };
  }
  return { kind: 'html', code, mainSvg };
}

/**
 * Picks the primary scene <svg> from an HTML or SVG snippet, skipping tiny <=48px icon SVGs.
 */
export function extractMainSvgElement(code: string): string | null {
  const svgs = Array.from(code.matchAll(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi)).map((m) => m[0]);
  if (svgs.length === 0) return null;
  if (svgs.length === 1) return svgs[0];

  const scoreSvg = (svg: string): number => {
    const openTag = svg.slice(0, svg.indexOf('>') + 1);
    const wMatch = openTag.match(/\bwidth\s*=\s*["']?(\d+(?:\.\d+)?)/i);
    const hMatch = openTag.match(/\bheight\s*=\s*["']?(\d+(?:\.\d+)?)/i);
    const w = wMatch ? Number(wMatch[1]) : 400;
    const h = hMatch ? Number(hMatch[1]) : 300;
    if (w <= 48 && h <= 48) return -1;
    return svg.length + w * h;
  };

  svgs.sort((a, b) => scoreSvg(b) - scoreSvg(a));
  return svgs[0];
}

const ALLOWED_XML_NS = [
  'http://www.w3.org/2000/svg',
  'http://www.w3.org/1999/xlink',
  'http://www.w3.org/XML/1998/namespace',
  'http://www.w3.org/1999/xhtml',
];

export function auditPelicanArtwork(
  artwork: ExtractedArtwork | null,
  challengeCode: string,
): PelicanAudit {
  if (!artwork) {
    return {
      hasSvg: false,
      hasAnimation: false,
      hasChallengeCode: false,
      hasExternalResources: false,
      byteLength: 0,
      issues: ['未能从模型回复中提取有效的 SVG 或 HTML 作品。'],
      passedStatic: false,
    };
  }

  const code = artwork.code;
  const byteLength = Buffer.byteLength(code, 'utf8');
  const hasSvg = Boolean(artwork.mainSvg || /<svg[\s>]/i.test(code));
  const hasAnimation =
    /<animate(?:Transform|Motion|Color)?\b/i.test(code) ||
    /@keyframes\b/i.test(code) ||
    /\banimation\s*:/i.test(code) ||
    /\brequestAnimationFrame\b/i.test(code);
  const hasChallengeCode = code.toUpperCase().includes(challengeCode.toUpperCase());

  // Strip allowed XML namespaces before checking external http(s) references
  let stripped = code;
  for (const ns of ALLOWED_XML_NS) {
    stripped = stripped.replaceAll(ns, '');
  }
  const hasExternalResources = /(?:https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,})/i.test(stripped);

  const issues: string[] = [];
  if (!hasSvg) issues.push('未检测到主场景 <svg> 元素。');
  if (!hasAnimation) issues.push('未检测到 SMIL / CSS @keyframes / rAF 动画指令。');
  if (!hasChallengeCode) issues.push(`作品中未包含防背题校验码 ${challengeCode}。`);
  if (hasExternalResources) issues.push('检测到外部 URL 引用（已由沙箱 CSP 拦截）。');
  if (byteLength > MAX_ARTWORK_BYTES) issues.push(`作品体积 ${(byteLength / 1024).toFixed(1)} KiB 超过 512 KiB 限制。`);

  const passedStatic =
    hasSvg && hasAnimation && hasChallengeCode && !hasExternalResources && byteLength <= MAX_ARTWORK_BYTES;

  return {
    hasSvg,
    hasAnimation,
    hasChallengeCode,
    hasExternalResources,
    byteLength,
    issues,
    passedStatic,
  };
}

const ALLOWED_REASONING_EFFORTS = new Set<ReasoningEffortLevel>([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export function normalizeReasoningEffort(value?: string): ReasoningEffortLevel | undefined {
  const normalized = String(value ?? '').trim().toLowerCase();
  return ALLOWED_REASONING_EFFORTS.has(normalized as ReasoningEffortLevel)
    ? (normalized as ReasoningEffortLevel)
    : undefined;
}

export interface ExecutePelicanOptions {
  gatewayUrl: string;
  apiKey: string;
  store: LabStore;
  events: EventStreamHub;
  targets: AccountTarget[];
  sceneId?: string;
  reasoningEffort?: string;
  planId?: string;
  existingRun?: PelicanRun;
  retryItemIds?: string[];
  signal?: AbortSignal;
}

export function createPendingPelicanRun(params: {
  targets: AccountTarget[];
  sceneId?: string;
  reasoningEffort?: string;
  planId?: string;
}): PelicanRun {
  const scene = pickPelicanScene(params.sceneId);
  const challengeCode = generateChallengeCode();
  const prompt = buildPelicanPrompt(scene, challengeCode);
  const reasoningEffort = normalizeReasoningEffort(params.reasoningEffort);
  return {
    id: `pel-${Date.now()}-${randomBytes(4).toString('hex')}`,
    module: 'pelican',
    createdAt: new Date().toISOString(),
    planId: params.planId,
    sceneId: scene.id,
    sceneTitle: scene.title,
    challengeCode,
    reasoningEffort,
    prompt,
    items: params.targets.map((target, idx) => {
      const effectiveTarget: AccountTarget = reasoningEffort
        ? { ...target, reasoningEffort }
        : { ...target };
      return {
        id: `item-${idx + 1}-${randomBytes(3).toString('hex')}`,
        target: effectiveTarget,
        status: 'pending',
        latencyMs: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
        routeVerification: {
          status: 'unverified',
          requestedProvider: effectiveTarget.provider,
          requestedAccount: effectiveTarget.accountPin,
          requestedModel: effectiveTarget.model,
        },
      };
    }),
  };
}

export async function executePelicanRun(opts: ExecutePelicanOptions): Promise<PelicanRun> {
  const isRetry = Boolean(opts.existingRun && opts.retryItemIds !== undefined);
  const run: PelicanRun = opts.existingRun
    ? structuredClone(opts.existingRun)
    : createPendingPelicanRun({
        targets: opts.targets,
        sceneId: opts.sceneId,
        reasoningEffort: opts.reasoningEffort,
        planId: opts.planId,
      });
  const challengeCode = run.challengeCode;
  const prompt = run.prompt;

  const retrySet = opts.retryItemIds && opts.retryItemIds.length > 0 ? new Set(opts.retryItemIds) : null;
  const itemsToRun = run.items.filter((item) => {
    if (!isRetry) return item.status !== 'done';
    if (retrySet) return retrySet.has(item.id);
    return item.status !== 'done';
  });

  // Deduct already-preserved sibling artwork bytes from round 6M budget
  let existingChars = 0;
  for (const item of run.items) {
    if (!itemsToRun.includes(item) && item.previewId) {
      const art = opts.store.getPreview(item.previewId);
      if (art) existingChars += art.code.length;
    }
  }
  const roundBudget = { remaining: Math.max(DEFAULT_SINGLE_MODEL_CHAR_BUDGET, DEFAULT_ROUND_CHAR_BUDGET - existingChars) };

  await opts.store.upsertRun(run);
  opts.events.emit('run:update', { runId: run.id, module: 'pelican', run }, `run:${run.id}`);

  const concurrency = Math.min(3, Math.max(1, itemsToRun.length));
  let cursor = 0;

  const worker = async () => {
    while (cursor < itemsToRun.length) {
      const idx = cursor++;
      const item = itemsToRun[idx];
      if (opts.signal?.aborted) break;

      const startedAtMs = Date.now();
      item.status = 'running';
      item.startedAt = new Date(startedAtMs).toISOString();
      item.latencyMs = 0;
      item.error = undefined;
      await opts.store.upsertRun(run);
      opts.events.emit('run:update', { runId: run.id, module: 'pelican', run }, `run:${run.id}`);

      try {
        const res = await callMagpieGateway({
          gatewayUrl: opts.gatewayUrl,
          apiKey: opts.apiKey,
          target: item.target,
          messages: [{ role: 'user', content: prompt }],
          charBudget: DEFAULT_SINGLE_MODEL_CHAR_BUDGET,
          roundBudget,
          timeoutMs: 180_000,
          signal: opts.signal,
        });

        const artwork = extractPelicanArtwork(res.text);
        const audit = auditPelicanArtwork(artwork, challengeCode);
        item.latencyMs = res.latencyMs;
        item.usage = res.usage;
        item.routeVerification = res.routeVerification;
        item.audit = audit;

        if (artwork) {
          const saved = await opts.store.savePreview({
            runId: run.id,
            itemId: item.id,
            kind: artwork.kind,
            code: artwork.code,
            challengeCode,
            createdAt: new Date().toISOString(),
          });
          item.previewId = saved.id;
          item.artworkKind = artwork.kind;
          item.status = 'done';
        } else {
          item.status = 'error';
          item.error = '模型返回了文本，但未包含可渲染的 SVG/HTML 代码。';
        }

        await opts.store.recordUsage(
          item.target.provider,
          item.target.accountLabel,
          item.target.model,
          res.usage,
        );
      } catch (err) {
        item.latencyMs = Math.max(0, Date.now() - startedAtMs);
        const partialUsage = extractPartialUsage(err);
        if (partialUsage) {
          item.usage = partialUsage;
          await opts.store.recordUsage(
            item.target.provider,
            item.target.accountLabel,
            item.target.model,
            partialUsage,
          );
        }
        if (opts.signal?.aborted) {
          item.status = 'aborted';
          item.error = '任务已取消。';
        } else {
          item.status = 'error';
          item.error = (err as Error).message || String(err);
        }
      }

      await opts.store.upsertRun(run);
      opts.events.emit('run:update', { runId: run.id, module: 'pelican', run }, `run:${run.id}`);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return run;
}

export function sumUsage(usages: TokenUsage[]): TokenUsage {
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let costAcc = 0;
  let hasCost = false;
  for (const u of usages) {
    promptTokens += u.promptTokens || 0;
    completionTokens += u.completionTokens || 0;
    totalTokens += u.totalTokens || 0;
    if (typeof u.estimatedCostUsd === 'number' && Number.isFinite(u.estimatedCostUsd)) {
      costAcc += u.estimatedCostUsd;
      hasCost = true;
    }
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    estimatedCostUsd: hasCost ? Math.round(costAcc * 1_000_000) / 1_000_000 : null,
  };
}
