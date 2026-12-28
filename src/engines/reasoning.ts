import { randomBytes, randomInt } from 'node:crypto';
import type {
  AccountTarget,
  ReasoningAnswerResult,
  ReasoningQuestion,
  ReasoningRun,
  ReasoningRunItem,
} from '../types.ts';
import { callMagpieGateway, DEFAULT_ROUND_CHAR_BUDGET, extractPartialUsage } from '../magpie/gateway.ts';
import { sumUsage } from './pelican.ts';
import type { LabStore } from '../storage/store.ts';
import type { EventStreamHub } from '../service/event-stream.ts';

export interface ReasoningSuiteMeta {
  id: string;
  version: string;
  name: string;
  description: string;
}

export const REASONING_SUITES: ReasoningSuiteMeta[] = [
  {
    id: 'full-reasoning-v1',
    version: '1.0',
    name: '综合防背题推理全集（8 题）',
    description: '合并糖果递推、逻辑变体（抽屉原理/分组钥匙/编号灯）与参数化能力题，按 Seed 动态生成数字防背题。',
  },
  {
    id: 'candy-classic-v1',
    version: '1.0',
    name: '糖果与经典脑筋急转弯（3 题）',
    description: '动态参数化糖果换购递推、分糖守恒与反直觉倍增题。',
  },
  {
    id: 'anti-mem-variants-v1',
    version: '1.0',
    name: '逻辑变体防背题（3 题）',
    description: '抽屉原理同色保底、分组钥匙最坏试错次数与编号拉线灯终态计数。',
  },
  {
    id: 'seeded-ability-v1',
    version: '1.0',
    name: '参数化数理能力（3 题）',
    description: '同余最小正整数、进制转换与带障碍网格最短路径计数。',
  },
];

/** Deterministic Mulberry32 PRNG for reproducible anti-memorization questions. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function solveCandyExchange(money: number, price: number, wrapRate: number): number {
  let bought = Math.floor(money / price);
  let total = bought;
  let wrappers = bought;
  while (wrappers >= wrapRate) {
    const extra = Math.floor(wrappers / wrapRate);
    total += extra;
    wrappers = (wrappers % wrapRate) + extra;
  }
  return total;
}

function solveGridPathsWithObstacle(rows: number, cols: number, blockR: number, blockC: number): number {
  const dp: number[][] = Array.from({ length: rows }, () => Array(cols).fill(0));
  dp[0][0] = 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (r === 0 && c === 0) continue;
      if (r === blockR && c === blockC) {
        dp[r][c] = 0;
        continue;
      }
      const fromTop = r > 0 ? dp[r - 1][c] : 0;
      const fromLeft = c > 0 ? dp[r][c - 1] : 0;
      dp[r][c] = fromTop + fromLeft;
    }
  }
  return dp[rows - 1][cols - 1];
}

export function generateReasoningQuestions(suiteId: string, seed: number): ReasoningQuestion[] {
  const rng = mulberry32(seed);
  const footer = '\n\n请只给出清晰推理，并在最后一行严格以 `FINAL_ANSWER: <纯数字>` 格式输出最终答案（不要带单位或多余符号）。';

  // --- Candy & Classic IQ ---
  const price = randInt(rng, 2, 4);
  const wrapRate = randInt(rng, 3, 5);
  const money = price * randInt(rng, 14, 29);
  const candyAns = solveCandyExchange(money, price, wrapRate);

  const qCandyExchange: ReasoningQuestion = {
    id: 'candy-exchange',
    suite: 'candy-classic-v1',
    category: '糖果推理',
    title: '糖果糖纸换购递推',
    prompt: `商店里每颗糖果售价 ${price} 元，且每收集 ${wrapRate} 张空糖纸可以免费换购 1 颗新糖果（不能向老板借糖纸）。你手里共有 ${money} 元，最多一共能吃到多少颗糖果？${footer}`,
    expectedAnswer: String(candyAns),
    matcher: 'exact-number',
  };

  const kids = randInt(rng, 4, 7);
  const baseCandies = randInt(rng, 6, 12);
  const transfer = randInt(rng, 2, 4);
  // Kid A gives `transfer` to Kid B, then Kid B eats 1 and gives 2 to Kid C -> ask total remaining candies across all kids
  const eaten = randInt(rng, 3, 9);
  const totalLeft = kids * baseCandies - eaten;
  const qCandyConservation: ReasoningQuestion = {
    id: 'candy-conservation',
    suite: 'candy-classic-v1',
    category: '糖果推理',
    title: '多轮分糖守恒',
    prompt: `${kids} 位小朋友围坐一圈，每人最初各有 ${baseCandies} 颗糖果。第一轮每人把 ${transfer} 颗糖送给右手边的同学；第二轮大家又各自把 1 颗糖送给左手边的同学；最后全组一共吃掉了 ${eaten} 颗糖。此时这 ${kids} 位小朋友手里总共还剩多少颗糖？${footer}`,
    expectedAnswer: String(totalLeft),
    matcher: 'exact-number',
  };

  const fullDays = randInt(rng, 24, 42);
  const fracPow = randInt(rng, 2, 4); // 1/4, 1/8, 1/16
  const denom = 1 << fracPow;
  const qDoublingTrick: ReasoningQuestion = {
    id: 'doubling-pond',
    suite: 'candy-classic-v1',
    category: '趣味智商',
    title: '反直觉倍增倒推',
    prompt: `池塘里的睡莲覆盖面积每天翻倍，第 ${fullDays} 天恰好铺满整个池塘。请问第几天时，睡莲恰好覆盖了整个池塘的 1/${denom}？${footer}`,
    expectedAnswer: String(fullDays - fracPow),
    matcher: 'exact-number',
  };

  // --- Anti-Memorization Variants ---
  const redCount = randInt(rng, 7, 15);
  const blueCount = randInt(rng, 5, 13);
  // Worst-case draws from a box with redCount red + blueCount blue + 4 green to guarantee 3 of the same color: 2+2+2+1 = 7
  const targetSame = randInt(rng, 3, 5);
  const colors = randInt(rng, 3, 4);
  const pigeonAns = colors * (targetSame - 1) + 1;
  const qThreeBoxes: ReasoningQuestion = {
    id: 'pigeonhole-candy-jar',
    suite: 'anti-mem-variants-v1',
    category: '逻辑变体',
    title: '盲抽同色保底（抽屉原理）',
    prompt: `一个不透明罐子里混装了 ${colors} 种颜色的糖果，每种颜色至少有 ${Math.max(redCount, blueCount) + targetSame} 颗。闭眼一次拿 1 颗不放回，最少要拿出多少颗糖果，才能**绝对保证**手里至少有 ${targetSame} 颗颜色相同的糖果？${footer}`,
    expectedAnswer: String(pigeonAns),
    matcher: 'exact-number',
  };

  // Grouped keys & locks worst-case trials without testing the last key for each remaining lock:
  // For n locks and n keys: n(n-1)/2
  const lockCount = randInt(rng, 6, 12);
  const worstTrials = (lockCount * (lockCount - 1)) / 2;
  const qGroupedKeys: ReasoningQuestion = {
    id: 'grouped-keys',
    suite: 'anti-mem-variants-v1',
    category: '逻辑变体',
    title: '分组钥匙最坏试错次数',
    prompt: `有 ${lockCount} 把外观完全相同的锁和 ${lockCount} 把一一对应的钥匙（均未贴标签）。每次把一把钥匙插进一把锁算作 1 次试错，且只要能唯一确定配对关系就无需再试。最坏情况下最少需要试错多少次，才能确定全部 ${lockCount} 把锁各自对应的钥匙？${footer}`,
    expectedAnswer: String(worstTrials),
    matcher: 'exact-number',
  };

  // Ring lamps parity: N lamps all OFF; each button press flips k lamps; or numbered 1..M toggled by divisors -> floor(sqrt(M))
  const lampCount = randInt(rng, 50, 180);
  const litCount = Math.floor(Math.sqrt(lampCount));
  const qRingLamps: ReasoningQuestion = {
    id: 'ring-lamps-divisors',
    suite: 'anti-mem-variants-v1',
    category: '逻辑变体',
    title: '编号拉线灯终态计数',
    prompt: `走廊里有 ${lampCount} 盏编号为 1 到 ${lampCount} 的灯，初始全部关闭。共进行 ${lampCount} 轮操作：第 k 轮（k=1..${lampCount}）会把所有编号是 k 的倍数的灯切换一次开关状态。全部 ${lampCount} 轮结束后，共有多少盏灯处于亮着的状态？${footer}`,
    expectedAnswer: String(litCount),
    matcher: 'exact-number',
  };

  // --- Seeded Parameterized Ability ---
  const modA = 5;
  const modB = 7;
  const remA = randInt(rng, 1, 4);
  const remB = randInt(rng, 1, 6);
  let crtAns = 1;
  for (let x = 1; x <= 35; x++) {
    if (x % modA === remA && x % modB === remB) {
      crtAns = x;
      break;
    }
  }
  const qCrt: ReasoningQuestion = {
    id: 'seeded-crt',
    suite: 'seeded-ability-v1',
    category: '参数化数理',
    title: '最小同余正整数',
    prompt: `求满足以下两个条件的最小正整数 x：\n1) x 除以 ${modA} 余 ${remA}；\n2) x 除以 ${modB} 余 ${remB}。${footer}`,
    expectedAnswer: String(crtAns),
    matcher: 'exact-number',
  };

  const base = randInt(rng, 6, 9);
  const d2 = randInt(rng, 1, base - 1);
  const d1 = randInt(rng, 0, base - 1);
  const d0 = randInt(rng, 1, base - 1);
  const baseStr = `${d2}${d1}${d0}`;
  const decVal = d2 * base * base + d1 * base + d0;
  const qBaseConv: ReasoningQuestion = {
    id: 'seeded-base',
    suite: 'seeded-ability-v1',
    category: '参数化数理',
    title: '自定义进制转换',
    prompt: `把 ${base} 进制整数 (${baseStr})_${base} 转换为十进制整数，结果是多少？${footer}`,
    expectedAnswer: String(decVal),
    matcher: 'exact-number',
  };

  const rows = randInt(rng, 4, 5);
  const cols = randInt(rng, 4, 6);
  const blockR = randInt(rng, 1, rows - 2);
  const blockC = randInt(rng, 1, cols - 2);
  const gridAns = solveGridPathsWithObstacle(rows, cols, blockR, blockC);
  const qGrid: ReasoningQuestion = {
    id: 'seeded-grid',
    suite: 'seeded-ability-v1',
    category: '参数化数理',
    title: '带障碍网格最短路径',
    prompt: `在一个 ${rows} 行 × ${cols} 列的网格中，从左上角 (1, 1) 出发，每次只能向右或向下移动 1 格，目标是右下角 (${rows}, ${cols})。其中格子 (${blockR + 1}, ${blockC + 1}) 存在障碍无法经过。请问一共有多少条不同的合法路径？${footer}`,
    expectedAnswer: String(gridAns),
    matcher: 'exact-number',
  };

  if (suiteId === 'candy-classic-v1') return [qCandyExchange, qCandyConservation, qDoublingTrick];
  if (suiteId === 'anti-mem-variants-v1') return [qThreeBoxes, qGroupedKeys, qRingLamps];
  if (suiteId === 'seeded-ability-v1') return [qCrt, qBaseConv, qGrid];
  return [
    qCandyExchange,
    qCandyConservation,
    qDoublingTrick,
    qThreeBoxes,
    qGroupedKeys,
    qRingLamps,
    qCrt,
    qGrid,
  ];
}

export function extractReasoningAnswer(rawText: string, matcher: 'exact-number' | 'exact-string'): string | null {
  const text = String(rawText ?? '').trim();
  if (!text) return null;

  const normalize = (val: string) =>
    matcher === 'exact-number' ? val.replace(/[,_\s`*$]/g, '').replace(/^(-?\d+)\.0+$/, '$1') : val.trim();

  // 1. Preferred explicit FINAL_ANSWER tag (use last match in case model revised its reasoning)
  const explicitMatches = Array.from(text.matchAll(/FINAL_ANSWER\s*[:：]\s*([^\r\n]+)/gi));
  if (explicitMatches.length > 0) {
    const raw = explicitMatches[explicitMatches.length - 1][1].trim();
    if (matcher === 'exact-number') {
      const num = raw.match(/-?\d+(?:[.,]\d+)?/);
      if (num) return normalize(num[0]);
    } else {
      return normalize(raw);
    }
  }

  // 2. LaTeX \boxed{...} with balanced nested brace support (e.g. \boxed{\text{答} 42})
  const boxedValues: string[] = [];
  let searchFrom = 0;
  for (;;) {
    const idx = text.indexOf('\\boxed{', searchFrom);
    if (idx < 0) break;
    let depth = 0;
    let end = -1;
    for (let i = idx + 6; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    boxedValues.push(text.slice(idx + 7, end).trim());
    searchFrom = end + 1;
  }
  if (boxedValues.length > 0) {
    const raw = boxedValues[boxedValues.length - 1];
    if (matcher === 'exact-number') {
      const nums = Array.from(raw.matchAll(/-?\d+(?:[.,]\d+)?/g)).map((m) => m[0]);
      if (nums.length > 0) return normalize(nums[nums.length - 1]);
    } else {
      return normalize(raw);
    }
  }

  // 3. Fallback: last standalone numeric token in final 3 lines
  if (matcher === 'exact-number') {
    const tail = text.split(/\r?\n/).slice(-3).join(' ');
    const nums = Array.from(tail.matchAll(/-?\d+(?:\.\d+)?/g)).map((m) => m[0]);
    if (nums.length > 0) return normalize(nums[nums.length - 1]);
  }

  return null;
}

export function gradeReasoningAnswer(
  rawText: string,
  question: ReasoningQuestion,
): { extractedAnswer: string | null; correct: boolean } {
  const extractedAnswer = extractReasoningAnswer(rawText, question.matcher);
  if (extractedAnswer === null) return { extractedAnswer: null, correct: false };
  if (question.matcher === 'exact-number') {
    const a = Number(extractedAnswer);
    const b = Number(question.expectedAnswer);
    return { extractedAnswer, correct: Number.isFinite(a) && Number.isFinite(b) && a === b };
  }
  return {
    extractedAnswer,
    correct: extractedAnswer.trim().toLowerCase() === question.expectedAnswer.trim().toLowerCase(),
  };
}

export interface ExecuteReasoningOptions {
  gatewayUrl: string;
  apiKey: string;
  store: LabStore;
  events: EventStreamHub;
  targets: AccountTarget[];
  suiteId?: string;
  seed?: number;
  planId?: string;
  existingRun?: ReasoningRun;
  signal?: AbortSignal;
}

export function createPendingReasoningRun(params: {
  targets: AccountTarget[];
  suiteId?: string;
  seed?: number;
  planId?: string;
}): { run: ReasoningRun; questions: ReasoningQuestion[] } {
  const suiteId = REASONING_SUITES.some((s) => s.id === params.suiteId)
    ? params.suiteId!
    : 'full-reasoning-v1';
  const suiteMeta = REASONING_SUITES.find((s) => s.id === suiteId)!;
  const seed = Number.isInteger(params.seed) ? params.seed! : randomInt(100_000, 999_999);
  const questions = generateReasoningQuestions(suiteId, seed);

  const run: ReasoningRun = {
    id: `rsn-${Date.now()}-${randomBytes(4).toString('hex')}`,
    module: 'reasoning',
    createdAt: new Date().toISOString(),
    planId: params.planId,
    suiteId,
    suiteVersion: suiteMeta.version,
    seed,
    questions: questions.map((q) => ({
      id: q.id,
      title: q.title,
      category: q.category,
      prompt: q.prompt,
      expectedAnswer: q.expectedAnswer,
    })),
    items: params.targets.map((target, idx) => ({
      id: `ritem-${idx + 1}-${randomBytes(3).toString('hex')}`,
      target,
      status: 'pending',
      correctCount: 0,
      totalCount: questions.length,
      accuracy: 0,
      latencyMs: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
      routeVerification: {
        status: 'unverified',
        requestedProvider: target.provider,
        requestedAccount: target.accountPin,
        requestedModel: target.model,
      },
      answers: [],
    })),
  };
  return { run, questions };
}

export async function executeReasoningRun(opts: ExecuteReasoningOptions): Promise<ReasoningRun> {
  const created = opts.existingRun
    ? {
        run: opts.existingRun,
        questions: generateReasoningQuestions(opts.existingRun.suiteId, opts.existingRun.seed),
      }
    : createPendingReasoningRun({
        targets: opts.targets,
        suiteId: opts.suiteId,
        seed: opts.seed,
        planId: opts.planId,
      });
  const { run, questions } = created;

  await opts.store.upsertRun(run);
  opts.events.emit('run:update', { runId: run.id, module: 'reasoning', run }, `run:${run.id}`);

  const roundBudget = { remaining: DEFAULT_ROUND_CHAR_BUDGET };

  const runTarget = async (item: ReasoningRunItem) => {
    const startedAtMs = Date.now();
    item.status = 'running';
    item.startedAt = new Date(startedAtMs).toISOString();
    await opts.store.upsertRun(run);
    opts.events.emit('run:update', { runId: run.id, module: 'reasoning', run }, `run:${run.id}`);

    const answers: ReasoningAnswerResult[] = [];
    let totalLatency = 0;
    let hadViolation = false;
    let lastRoute = item.routeVerification;

    for (const q of questions) {
      if (opts.signal?.aborted) break;
      try {
        const res = await callMagpieGateway({
          gatewayUrl: opts.gatewayUrl,
          apiKey: opts.apiKey,
          target: item.target,
          messages: [{ role: 'user', content: q.prompt }],
          // Omit low maxTokens cap so thinking/reasoning models do not truncate CoT before FINAL_ANSWER
          roundBudget,
          timeoutMs: 120_000,
          signal: opts.signal,
        });
        const graded = gradeReasoningAnswer(res.text, q);
        totalLatency += res.latencyMs;
        lastRoute = res.routeVerification;
        if (res.routeVerification.status === 'violation') hadViolation = true;

        answers.push({
          questionId: q.id,
          title: q.title,
          category: q.category,
          expectedAnswer: q.expectedAnswer,
          extractedAnswer: graded.extractedAnswer,
          correct: graded.correct,
          rawExcerpt: res.text.slice(-320),
          latencyMs: res.latencyMs,
          usage: res.usage,
          routeVerification: res.routeVerification,
        });

        await opts.store.recordUsage(
          item.target.provider,
          item.target.accountLabel,
          item.target.model,
          res.usage,
        );
      } catch (err) {
        const partialUsage = extractPartialUsage(err);
        if (partialUsage) {
          await opts.store.recordUsage(
            item.target.provider,
            item.target.accountLabel,
            item.target.model,
            partialUsage,
          );
        }
        answers.push({
          questionId: q.id,
          title: q.title,
          category: q.category,
          expectedAnswer: q.expectedAnswer,
          extractedAnswer: null,
          correct: false,
          rawExcerpt: '',
          latencyMs: 0,
          usage: partialUsage || { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCostUsd: null },
          routeVerification: {
            status: 'unverified',
            requestedProvider: item.target.provider,
            requestedAccount: item.target.accountPin,
            requestedModel: item.target.model,
          },
          error: (err as Error).message,
        });
      }

      item.answers = [...answers];
      item.correctCount = answers.filter((a) => a.correct).length;
      item.accuracy = Math.round((item.correctCount / questions.length) * 1000) / 10;
      item.latencyMs = totalLatency;
      item.usage = sumUsage(answers.map((a) => a.usage));
      item.routeVerification = hadViolation
        ? { ...lastRoute, status: 'violation', reason: '部分题目发生路由漂移' }
        : lastRoute;
      await opts.store.upsertRun(run);
      opts.events.emit('run:update', { runId: run.id, module: 'reasoning', run }, `run:${run.id}`);
    }

    if (opts.signal?.aborted || answers.length < questions.length) {
      item.status = 'aborted';
      item.error = '任务中途取消或进入免打扰时段，未计入退化统计。';
    } else {
      item.status = answers.every((a) => Boolean(a.error)) ? 'error' : 'done';
      if (item.status === 'error') {
        item.error = answers[0]?.error || '全部题目请求失败';
      }
    }
    if (item.latencyMs <= 0) {
      item.latencyMs = Math.max(0, Date.now() - startedAtMs);
    }
    await opts.store.upsertRun(run);
    opts.events.emit('run:update', { runId: run.id, module: 'reasoning', run }, `run:${run.id}`);
  };

  const concurrency = Math.min(3, Math.max(1, run.items.length));
  let idx = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (idx < run.items.length) {
        const current = run.items[idx++];
        if (opts.signal?.aborted) break;
        await runTarget(current);
      }
    }),
  );

  return run;
}
