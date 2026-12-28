import { randomBytes } from 'node:crypto';
import type {
  AccountTarget,
  FingerprintCandidate,
  FingerprintRun,
  FingerprintRunItem,
  FingerprintSampleRecord,
  TokenUsage,
  TokenizerProbeSummary,
} from '../types.ts';
import { callMagpieGateway, estimateCostUsd, extractPartialUsage } from '../magpie/gateway.ts';
import { sumUsage } from './pelican.ts';
import { generateChallenges } from './dubias/challenge.js';
import { parseNumbers } from './dubias/fingerprint-core.js';
import { analyzeSharedOutputs } from './dubias/shared-detector.ts';
import { wrapProbe, type TokenizerBank } from './dubias/tokenizer-bank.ts';
import {
  nextProbes,
  probingDone,
  TOKENIZER_MODEL,
  tokenizerPosterior,
  tokenizerVerdict,
  type TokenizerObservation,
} from './dubias/tokenizer-posterior.ts';
import type { FingerprintBankManager, LoadedFingerprintSnapshot } from './fingerprint-bank.ts';
import type { LabStore } from '../storage/store.ts';
import type { EventStreamHub } from '../service/event-stream.ts';

const EARLY_STOP_GRACE_MS = 1_500;
const FINGERPRINT_SAMPLE_BUDGET_CHARS = 4 * 1024 * 1024;

/**
 * Accurately classifies all 11 Dubias challenge languages without letting generic French diacritics
 * swallow German, Spanish, Portuguese, Italian, or Vietnamese prompts.
 */
export function detectPromptLanguage(prompt: string): string {
  if (/[\u3040-\u30ff]/.test(prompt)) return 'ja';
  if (/[\uac00-\ud7af]/.test(prompt)) return 'ko';
  if (/[\u4e00-\u9fff]/.test(prompt)) return 'zh';
  if (/[\u0400-\u04ff]/.test(prompt)) return 'ru';
  if (/[\u0600-\u06ff]/.test(prompt)) return 'ar';
  if (/[\u0900-\u097f]/.test(prompt)) return 'hi';
  // Vietnamese has unique tone/vowel diacritics (ă, đ, ơ, ư, ệ, ố, ầ, ...)
  if (/[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỷỹ]/i.test(prompt) && /\b(?:số|nguyên|chọn|không)\b/i.test(prompt)) {
    return 'vi';
  }
  if (/[äöüß]/i.test(prompt) || /\b(?:ganze|zahlen|wähle|nicht)\b/i.test(prompt)) return 'de';
  if (/[ãõ]/i.test(prompt) || /\b(?:inteiros|escolha|sequência|padrão)\b/i.test(prompt)) return 'pt';
  if (/[ñ¿¡]/i.test(prompt) || /\b(?:enteros|elige|secuencia|patrón)\b/i.test(prompt)) return 'es';
  if (/\b(?:interi|scegli|numeri|sequenza|senza)\b/i.test(prompt)) return 'it';
  if (/[àâçéèêëîïôûùüÿœ]/i.test(prompt) || /\b(?:entiers|choisis|nombres)\b/i.test(prompt)) return 'fr';
  return 'en';
}

function hasSuspiciousNegativeOrDecimal(text: string): boolean {
  return /(?:^|[\s,;(\[])-\d+|\b\d+\.\d+\b/.test(text);
}

function computeSequenceDiagnostics(numbers: number[]): {
  lag1Autocorr: number | null;
  adjacentSmallStepRatio: number | null;
  gap13SmallStepRatio: number | null;
} {
  if (numbers.length < 10) {
    return { lag1Autocorr: null, adjacentSmallStepRatio: null, gap13SmallStepRatio: null };
  }
  const n = numbers.length;
  const mean = numbers.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) den += (numbers[i] - mean) ** 2;
  for (let i = 1; i < n; i++) num += (numbers[i] - mean) * (numbers[i - 1] - mean);
  const lag1Autocorr = den > 1e-12 ? Math.round((num / den) * 1000) / 1000 : 0;

  let adjSmall = 0;
  for (let i = 1; i < n; i++) {
    if (Math.abs(numbers[i] - numbers[i - 1]) <= 20) adjSmall++;
  }
  const adjacentSmallStepRatio = Math.round((adjSmall / (n - 1)) * 1000) / 1000;

  let gapSmall = 0;
  let gapTotal = 0;
  for (let lag = 1; lag <= 3; lag++) {
    for (let i = lag; i < n; i++) {
      gapTotal++;
      if (Math.abs(numbers[i] - numbers[i - lag]) <= 20) gapSmall++;
    }
  }
  const gap13SmallStepRatio = gapTotal > 0 ? Math.round((gapSmall / gapTotal) * 1000) / 1000 : null;

  return { lag1Autocorr, adjacentSmallStepRatio, gap13SmallStepRatio };
}

export interface TokenizerProbeExecutionResult {
  summary: TokenizerProbeSummary;
  usage: TokenUsage;
  latencyMs: number;
}

/**
 * Runs Dubias Differential Tokenizer Active-Learning Probe (11-13 tiny requests)
 * using only gateway-reported input token counts (`usage.promptTokens`).
 * Omits `temperature` and non-Anthropic `maxTokens` for broad compatibility with reasoning/Responses models.
 */
export async function runDifferentialTokenizerProbe(opts: {
  gatewayUrl: string;
  apiKey: string;
  target: AccountTarget;
  bank: TokenizerBank;
  store?: LabStore;
  maximumProbes?: number;
  signal?: AbortSignal;
}): Promise<TokenizerProbeExecutionResult> {
  const maxProbes = opts.maximumProbes ?? TOKENIZER_MODEL.maximumProbes;
  const textById = new Map(opts.bank.probes.map((p) => [p.id, p.text]));
  const asked = new Set<string>();
  const observations: TokenizerObservation[] = [];
  const usages: TokenUsage[] = [];
  const startedAt = Date.now();
  const useStream = opts.target.protocol === 'responses';

  const askOne = async (probeId: string | null) => {
    const probeText = probeId === null ? '' : textById.get(probeId);
    if (probeText === undefined) throw new Error(`Unknown probe id ${probeId}`);
    if (probeId !== null) asked.add(probeId);

    const wrapped = wrapProbe(opts.bank, probeText);
    const res = await callMagpieGateway({
      gatewayUrl: opts.gatewayUrl,
      apiKey: opts.apiKey,
      target: opts.target,
      messages: [{ role: 'user', content: wrapped }],
      stream: useStream,
      timeoutMs: 45_000,
      signal: opts.signal,
    });

    usages.push(res.usage);
    if (opts.store) {
      await opts.store.recordUsage(
        opts.target.provider,
        opts.target.accountLabel,
        opts.target.model,
        res.usage,
      );
    }

    if (!res.usage.promptTokens || res.usage.promptTokens <= 0) {
      throw new Error('上游未返回有效的输入 token usage，无法执行差分分词器探测。');
    }

    observations.push({
      probe: probeId,
      tokens: res.usage.promptTokens,
      responseModel: res.responseModel,
    });
  };

  try {
    await askOne(null);
    const firstBatch = nextProbes(opts.bank, null, asked, Math.min(3, maxProbes));
    await Promise.all(firstBatch.map((id) => askOne(id)));

    let posterior = tokenizerPosterior(opts.bank, observations);
    while (posterior && !probingDone(posterior, maxProbes)) {
      const batch = nextProbes(opts.bank, posterior, asked, Math.min(4, maxProbes - posterior.answered));
      if (!batch.length) break;
      await Promise.all(batch.map((id) => askOne(id)));
      posterior = tokenizerPosterior(opts.bank, observations);
    }

    await askOne(null);
    const baselines = observations.filter((o) => o.probe === null).map((o) => o.tokens);
    const baselineDrift = new Set(baselines).size > 1;
    posterior = tokenizerPosterior(opts.bank, observations);

    if (!posterior || posterior.answered === 0) {
      return {
        summary: {
          status: 'error',
          answeredProbes: 0,
          baselineDrift,
          verdict: null,
          topClasses: [],
          error: '分词器探测未获得有效观测样本。',
        },
        usage: sumUsage(usages),
        latencyMs: Date.now() - startedAt,
      };
    }

    const v = tokenizerVerdict(opts.bank, posterior, opts.target.model);
    const classById = new Map(opts.bank.classes.map((c) => [c.id, c]));
    const topMeta = classById.get(v.top.id);

    const mappedStatus: NonNullable<TokenizerProbeSummary['verdict']>['status'] = !v.claim
      ? 'unmapped'
      : v.claim.status === 'consistent'
        ? 'match'
        : v.claim.status === 'inconsistent'
          ? 'mismatch'
          : 'inconclusive';

    const topClasses = posterior.classes.slice(0, 6).map((c) => {
      const meta = classById.get(c.id);
      return {
        id: c.id,
        lab: meta?.lab_name || c.id,
        series: meta?.series || c.id,
        seriesZh: meta?.series_zh || meta?.series || c.id,
        probability: Math.round((c.exact + c.related) * 1000) / 1000,
      };
    });

    const isUnknown = v.kind === 'unknown';
    return {
      summary: {
        status: 'done',
        answeredProbes: posterior.answered,
        baselineDrift,
        verdict: {
          status: mappedStatus,
          verdictKind: v.kind,
          claimedModel: opts.target.model,
          expectedClass: v.claim?.expected?.[0] ?? null,
          topClass: isUnknown ? 'unknown' : v.top.id,
          closestClass: v.top.id,
          topLab: isUnknown ? 'Closed / Unlisted' : topMeta?.lab_name,
          topSeries: isUnknown
            ? '未收录 / 闭源专用分词器'
            : v.kind === 'related'
              ? `${topMeta?.series_zh || topMeta?.series || v.top.id}（近亲变体）`
              : topMeta?.series_zh || topMeta?.series,
          topProbability: Math.round(v.confidence * 1000) / 1000,
          unknownProbability: Math.round(posterior.unknown * 1000) / 1000,
          relatedProbability: Math.round(v.top.related * 1000) / 1000,
          note: baselineDrift
            ? '检测到首尾基准输入 token 不一致，上游可能注入了动态变化内容。'
            : isUnknown
              ? `未命中 62 类开源分词器（最近开源参考：${topMeta?.series_zh || v.top.id}）。`
              : undefined,
        },
        topClasses,
      },
      usage: sumUsage(usages),
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      summary: {
        status: 'error',
        answeredProbes: observations.filter((o) => o.probe !== null).length,
        baselineDrift: false,
        verdict: null,
        topClasses: [],
        error: (err as Error).message,
      },
      usage: sumUsage(usages),
      latencyMs: Date.now() - startedAt,
    };
  }
}

export interface ExecuteFingerprintOptions {
  gatewayUrl: string;
  apiKey: string;
  store: LabStore;
  events: EventStreamHub;
  bankManager: FingerprintBankManager;
  targets: AccountTarget[];
  snapshotSha256?: string;
  strictMode?: boolean;
  earlyStop?: boolean;
  includeTokenizer?: boolean;
  planId?: string;
  existingRun?: FingerprintRun;
  signal?: AbortSignal;
}

export function createPendingFingerprintRun(params: {
  targets: AccountTarget[];
  snapshotSha256: string;
  snapshotBuiltAt: string;
  strictMode: boolean;
  earlyStop: boolean;
  includeTokenizer: boolean;
  planId?: string;
}): FingerprintRun {
  return {
    id: `fp-${Date.now()}-${randomBytes(4).toString('hex')}`,
    module: 'fingerprint',
    createdAt: new Date().toISOString(),
    planId: params.planId,
    strictMode: params.strictMode,
    earlyStop: params.earlyStop,
    includeTokenizer: params.includeTokenizer,
    snapshotSha256: params.snapshotSha256,
    items: params.targets.map((target, idx) => ({
      id: `fpitem-${idx + 1}-${randomBytes(3).toString('hex')}`,
      target,
      status: 'pending',
      decision: 'unscorable',
      snapshotSha256: params.snapshotSha256,
      snapshotBuiltAt: params.snapshotBuiltAt,
      topCandidate: null,
      candidates: [],
      samples: [],
      routeVerification: {
        status: 'unverified',
        requestedProvider: target.provider,
        requestedAccount: target.accountPin,
        requestedModel: target.model,
      },
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
      latencyMs: 0,
    })),
  };
}

export async function executeFingerprintRun(opts: ExecuteFingerprintOptions): Promise<FingerprintRun> {
  const snapshot: LoadedFingerprintSnapshot = await opts.bankManager.loadSnapshot(opts.snapshotSha256);
  const tokenizerBank = opts.includeTokenizer ? await opts.bankManager.loadTokenizerBank() : null;
  const strictMode = Boolean(opts.strictMode);
  const earlyStop = strictMode ? false : opts.earlyStop !== false;

  const run: FingerprintRun =
    opts.existingRun ||
    createPendingFingerprintRun({
      targets: opts.targets,
      snapshotSha256: snapshot.meta.sha256,
      snapshotBuiltAt: snapshot.meta.builtAt,
      strictMode,
      earlyStop,
      includeTokenizer: Boolean(opts.includeTokenizer),
      planId: opts.planId,
    });

  await opts.store.upsertRun(run);
  opts.events.emit('run:update', { runId: run.id, module: 'fingerprint', run }, `run:${run.id}`);

  const runTarget = async (item: FingerprintRunItem) => {
    const startedAtMs = Date.now();
    item.status = 'running';
    item.startedAt = new Date(startedAtMs).toISOString();
    await opts.store.upsertRun(run);
    opts.events.emit('run:update', { runId: run.id, module: 'fingerprint', run }, `run:${run.id}`);

    const challenges = generateChallenges(3);
    const outputs: Array<{ text: string; expected_count: number }> = [];
    const sampleRecords: FingerprintSampleRecord[] = [];
    let routeViolated = false;
    let totalLatency = 0;

    for (let i = 0; i < challenges.length; i++) {
      if (opts.signal?.aborted) break;
      const ch = challenges[i];
      const lang = detectPromptLanguage(ch.prompt);
      let graceTimer: ReturnType<typeof setTimeout> | undefined;

      try {
        const res = await callMagpieGateway({
          gatewayUrl: opts.gatewayUrl,
          apiKey: opts.apiKey,
          target: item.target,
          messages: [{ role: 'user', content: ch.prompt }],
          stream: true,
          maxTokens: 8192,
          charBudget: FINGERPRINT_SAMPLE_BUDGET_CHARS,
          timeoutMs: 120_000,
          signal: opts.signal,
          onTextDelta: earlyStop
            ? (_delta, accumulated, controls) => {
                if (graceTimer) return;
                if (accumulated.length >= ch.expected_count * 2) {
                  const nums = parseNumbers(accumulated);
                  if (nums.length >= ch.expected_count) {
                    graceTimer = setTimeout(() => controls.abortEarly(), EARLY_STOP_GRACE_MS);
                  }
                }
              }
            : undefined,
        });
        if (graceTimer) clearTimeout(graceTimer);

        // If earlyStop aborted before the final usage SSE chunk arrived, estimate tokens so ledger stays realistic
        let sampleUsage = res.usage;
        if (res.truncatedEarly && sampleUsage.totalTokens === 0 && res.text.length > 0) {
          const estPrompt = Math.max(40, Math.ceil(ch.prompt.length / 3.5));
          const estComp = Math.max(1, Math.ceil((res.text.length + res.reasoningText.length) / 3.5));
          sampleUsage = {
            promptTokens: estPrompt,
            completionTokens: estComp,
            totalTokens: estPrompt + estComp,
            estimatedCostUsd: estimateCostUsd(estPrompt, estComp, item.target.pricing),
          };
        }

        const parsed = parseNumbers(res.text);
        const minReq = Math.max(80, Math.ceil(0.55 * ch.expected_count));
        const valid = parsed.length >= minReq && (!strictMode || !res.truncatedEarly);
        const diag = computeSequenceDiagnostics(parsed.slice(0, ch.expected_count));

        totalLatency += res.latencyMs;
        if (res.routeVerification.status === 'violation') {
          routeViolated = true;
        }
        item.routeVerification = routeViolated
          ? { ...res.routeVerification, status: 'violation', reason: res.routeVerification.reason || '采样期间发生路由漂移，已拒绝评分' }
          : res.routeVerification;

        outputs.push({ text: res.text, expected_count: ch.expected_count });
        sampleRecords.push({
          index: i + 1,
          language: lang,
          expectedCount: ch.expected_count,
          parsedCount: parsed.length,
          valid,
          truncatedEarly: res.truncatedEarly,
          latencyMs: res.latencyMs,
          routeVerification: res.routeVerification,
          usage: sampleUsage,
          diagnostics: {
            hasNegativeOrDecimal: hasSuspiciousNegativeOrDecimal(res.text),
            ...diag,
          },
        });

        await opts.store.recordUsage(
          item.target.provider,
          item.target.accountLabel,
          item.target.model,
          sampleUsage,
        );
      } catch (err) {
        if (graceTimer) clearTimeout(graceTimer);
        const partialUsage = extractPartialUsage(err);
        if (partialUsage) {
          await opts.store.recordUsage(
            item.target.provider,
            item.target.accountLabel,
            item.target.model,
            partialUsage,
          );
        }
        if (opts.signal?.aborted) {
          if (partialUsage) {
            sampleRecords.push({
              index: i + 1,
              language: lang,
              expectedCount: ch.expected_count,
              parsedCount: 0,
              valid: false,
              truncatedEarly: true,
              latencyMs: 0,
              routeVerification: {
                status: 'unverified',
                requestedProvider: item.target.provider,
                requestedAccount: item.target.accountPin,
                requestedModel: item.target.model,
              },
              usage: partialUsage,
              error: '任务中途取消（已保留上游已上报用量）。',
            });
            item.samples = [...sampleRecords];
            item.usage = sumUsage(sampleRecords.map((s) => s.usage));
          }
          break;
        }
        outputs.push({ text: '', expected_count: ch.expected_count });
        sampleRecords.push({
          index: i + 1,
          language: lang,
          expectedCount: ch.expected_count,
          parsedCount: 0,
          valid: false,
          truncatedEarly: false,
          latencyMs: 0,
          routeVerification: {
            status: 'unverified',
            requestedProvider: item.target.provider,
            requestedAccount: item.target.accountPin,
            requestedModel: item.target.model,
          },
          usage: partialUsage || { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
          error: (err as Error).message,
        });
      }

      item.samples = [...sampleRecords];
      item.latencyMs = totalLatency;
      item.usage = sumUsage(sampleRecords.map((s) => s.usage));
      await opts.store.upsertRun(run);
      opts.events.emit('run:update', { runId: run.id, module: 'fingerprint', run }, `run:${run.id}`);
    }

    if (opts.signal?.aborted) {
      item.status = 'aborted';
      item.note = '任务已手动取消或进入免打扰时段中止。';
      await opts.store.upsertRun(run);
      opts.events.emit('run:update', { runId: run.id, module: 'fingerprint', run }, `run:${run.id}`);
      return;
    }

    const allSamplesErrored = sampleRecords.length > 0 && sampleRecords.every((s) => Boolean(s.error));

    if (routeViolated) {
      item.decision = 'route_rejected';
      item.note = '网关路由核验发现目标模型/账号漂移，按防污染规则拒绝出具指纹排名，并已跳过计费分词器探测。';
    } else if (allSamplesErrored) {
      item.decision = 'error';
      item.error = sampleRecords[0]?.error || '全部指纹采样失败';
    } else {
      const analysis = analyzeSharedOutputs(outputs, snapshot.bank, snapshot.detector, {
        allowPartial: !strictMode,
      });

      const candidates: FingerprintCandidate[] = (analysis.results || []).slice(0, 10).map((r, idx) => ({
        id: r.model,
        displayName: r.display_name || r.model,
        family: r.family,
        familyName: r.family_name || r.family,
        score: Math.round(r.score * 1000) / 1000,
        probability: r.probability === null ? null : Math.round(r.probability * 10000) / 10000,
        rank: idx + 1,
      }));

      item.candidates = candidates;
      item.topCandidate = candidates[0] || null;
      if (analysis.decision === 'not_model' || analysis.sequence?.model_like === false) {
        item.decision = 'not_model';
        item.note = '序列自相关/步幅形态未通过 Dubias 3 项语言模型预筛（疑似规则序列、脚本伪随机或工具生成）。';
      } else if (analysis.used_outputs === 0 || candidates.length === 0) {
        item.decision = 'unscorable';
        item.note = analysis.evidence?.reason || '有效整数数量不足，无法评分。';
      } else if (analysis.used_outputs < 3) {
        item.decision = 'partial';
        item.note = `仅 ${analysis.used_outputs}/3 条样本有效，仅展示参考库内闭集排序（无校准概率）。`;
      } else {
        item.decision = 'scored';
        item.note = '参考库内闭集排序（非绝对身份证明），建议结合路由证据与分词器探测综合判断。';
      }
    }

    // Only run billable tokenizer probe when route is clean and fingerprint sampling didn't completely fail
    if (tokenizerBank && !routeViolated && !allSamplesErrored && !opts.signal?.aborted) {
      const tokRes = await runDifferentialTokenizerProbe({
        gatewayUrl: opts.gatewayUrl,
        apiKey: opts.apiKey,
        target: item.target,
        bank: tokenizerBank,
        store: opts.store,
        signal: opts.signal,
      });
      item.tokenizerProbe = tokRes.summary;
      item.usage = sumUsage([...sampleRecords.map((s) => s.usage), tokRes.usage]);
      item.latencyMs = totalLatency + tokRes.latencyMs;
    }

    item.status = opts.signal?.aborted ? 'aborted' : item.decision === 'error' ? 'error' : 'done';
    if (item.latencyMs <= 0) {
      item.latencyMs = Math.max(0, Date.now() - startedAtMs);
    }
    await opts.store.upsertRun(run);
    opts.events.emit('run:update', { runId: run.id, module: 'fingerprint', run }, `run:${run.id}`);
  };

  for (const item of run.items) {
    if (opts.signal?.aborted) {
      item.status = 'aborted';
      await opts.store.upsertRun(run);
      continue;
    }
    await runTarget(item);
  }

  return run;
}
