import type { AccountTarget, FingerprintRun, MonitorPlan, PelicanRun, ReasoningRun } from '../types.ts';
import type { LabStore } from '../storage/store.ts';
import { auditPelicanArtwork, extractPelicanArtwork, PELICAN_SCENES } from '../engines/pelican.ts';
import { generateReasoningQuestions } from '../engines/reasoning.ts';

export const DEMO_TARGETS: AccountTarget[] = [
  {
    id: 'anthropic/sub-alpha::claude-sonnet-5',
    provider: 'anthropic',
    providerLabel: 'Anthropic',
    accountPin: 'anthropic/sub-alpha',
    accountLabel: 'claude-pro-main',
    model: 'claude-sonnet-5',
    displayModel: 'claude-sonnet-5',
    protocol: 'chat',
    pricing: { inputPer1M: 3, outputPer1M: 15 },
    source: 'demo',
  },
  {
    id: 'openai/codex-beta::gpt-5.2',
    provider: 'openai',
    providerLabel: 'OpenAI',
    accountPin: 'openai/codex-beta',
    accountLabel: 'openai-plus-02',
    model: 'gpt-5.2',
    displayModel: 'gpt-5.2',
    protocol: 'responses',
    pricing: { inputPer1M: 2.5, outputPer1M: 10 },
    source: 'demo',
  },
  {
    id: 'google/gemini-gamma::gemini-3.5-pro',
    provider: 'google',
    providerLabel: 'Google',
    accountPin: 'google/gemini-gamma',
    accountLabel: 'gemini-ultra-01',
    model: 'gemini-3.5-pro',
    displayModel: 'gemini-3.5-pro',
    protocol: 'chat',
    pricing: { inputPer1M: 1.25, outputPer1M: 5 },
    source: 'demo',
  },
];

function makeDemoPelicanSvg(code: string, accent: string, skyTop: string, skyBot: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${skyTop}"/>
      <stop offset="100%" stop-color="${skyBot}"/>
    </linearGradient>
  </defs>
  <rect width="800" height="500" fill="url(#sky)"/>
  <circle cx="650" cy="110" r="46" fill="#ffd27d" opacity="0.9"/>
  <g opacity="0.6">
    <ellipse cx="180" cy="95" rx="60" ry="18" fill="#ffffff">
      <animateTransform attributeName="transform" type="translate" from="-120 0" to="920 0" dur="14s" repeatCount="indefinite"/>
    </ellipse>
    <ellipse cx="480" cy="140" rx="45" ry="14" fill="#ffffff">
      <animateTransform attributeName="transform" type="translate" from="-200 0" to="920 0" dur="18s" repeatCount="indefinite"/>
    </ellipse>
  </g>
  <rect y="365" width="800" height="135" fill="#2c3e50"/>
  <rect y="365" width="800" height="12" fill="#8d6e63"/>
  <g transform="translate(260, 210)">
    <g transform="translate(65, 145)">
      <circle r="48" fill="none" stroke="#e2e8f0" stroke-width="6"/>
      <g>
        <line x1="-44" y1="0" x2="44" y2="0" stroke="#94a3b8" stroke-width="3"/>
        <line x1="0" y1="-44" x2="0" y2="44" stroke="#94a3b8" stroke-width="3"/>
        <animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1.4s" repeatCount="indefinite"/>
      </g>
    </g>
    <g transform="translate(235, 145)">
      <circle r="48" fill="none" stroke="#e2e8f0" stroke-width="6"/>
      <g>
        <line x1="-44" y1="0" x2="44" y2="0" stroke="#94a3b8" stroke-width="3"/>
        <line x1="0" y1="-44" x2="0" y2="44" stroke="#94a3b8" stroke-width="3"/>
        <animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1.4s" repeatCount="indefinite"/>
      </g>
    </g>
    <path d="M65 145 L145 145 L195 85 L110 85 Z M195 85 L235 145 M195 85 L188 55 L218 55" fill="none" stroke="${accent}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
    <rect x="115" y="102" width="66" height="22" rx="4" fill="#0f172a" stroke="#f8fafc" stroke-width="1.5"/>
    <text x="148" y="117" text-anchor="middle" font-family="monospace" font-size="12" font-weight="bold" fill="#38bdf8">${code}</text>
    <g>
      <animateTransform attributeName="transform" type="translate" values="0 0; 0 -5; 0 0" dur="0.7s" repeatCount="indefinite"/>
      <ellipse cx="122" cy="52" rx="42" ry="26" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/>
      <path d="M98 48 Q128 24 152 54 Q122 68 98 48 Z" fill="#e2e8f0">
        <animateTransform attributeName="transform" type="rotate" values="-8 122 52; 10 122 52; -8 122 52" dur="0.7s" repeatCount="indefinite"/>
      </path>
      <circle cx="158" cy="24" r="18" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/>
      <circle cx="163" cy="20" r="3" fill="#0f172a"/>
      <path d="M172 20 L234 26 L186 44 Q172 44 170 30 Z" fill="#f59e0b" stroke="#d97706" stroke-width="2"/>
      <path d="M126 76 L146 135" stroke="#f97316" stroke-width="6" stroke-linecap="round">
        <animateTransform attributeName="transform" type="rotate" values="-18 126 76; 18 126 76; -18 126 76" dur="1.4s" repeatCount="indefinite"/>
      </path>
    </g>
  </g>
</svg>`;
}

export async function seedDemoStoreIfEmpty(store: LabStore): Promise<void> {
  if (store.getRuns().length > 0) return;

  const scene = PELICAN_SCENES[0];
  const code = 'K7M4P9';
  const now = Date.now();

  const svgA = makeDemoPelicanSvg(code, '#38bdf8', '#1e3a5f', '#f97316');
  const svgB = makeDemoPelicanSvg(code, '#f43f5e', '#312e81', '#fb7185');

  const artA = await store.savePreview({
    runId: 'demo-pelican-1',
    itemId: 'demo-pitem-1',
    kind: 'svg',
    code: svgA,
    challengeCode: code,
    createdAt: new Date(now - 3600_000).toISOString(),
  });
  const artB = await store.savePreview({
    runId: 'demo-pelican-1',
    itemId: 'demo-pitem-2',
    kind: 'svg',
    code: svgB,
    challengeCode: code,
    createdAt: new Date(now - 3600_000).toISOString(),
  });

  const demoPelican: PelicanRun = {
    id: 'demo-pelican-1',
    module: 'pelican',
    createdAt: new Date(now - 3600_000).toISOString(),
    sceneId: scene.id,
    sceneTitle: scene.title,
    challengeCode: code,
    prompt: `Demo pelican prompt (${scene.title}, code ${code})`,
    items: [
      {
        id: 'demo-pitem-1',
        target: DEMO_TARGETS[0],
        status: 'done',
        latencyMs: 4280,
        usage: { promptTokens: 280, completionTokens: 1620, totalTokens: 1900, estimatedCostUsd: 0.0251 },
        routeVerification: {
          status: 'verified',
          requestedProvider: 'anthropic',
          requestedAccount: 'anthropic/sub-alpha',
          requestedModel: 'claude-sonnet-5',
          observedProvider: 'anthropic',
          observedAccount: 'anthropic/sub-alpha',
          observedModel: 'claude-sonnet-5',
        },
        previewId: artA.id,
        artworkKind: 'svg',
        audit: auditPelicanArtwork(extractPelicanArtwork(svgA), code),
        visualJudge: {
          judgeModel: 'gemini-3.5-pro',
          judgeProvider: 'google',
          captureMode: 'browser-svg',
          frameCount: 6,
          motionDetected: true,
          frameDiffScore: 0.142,
          dimensions: {
            pelicanAnatomy: 22,
            bicycleMechanics: 21,
            motionQuality: 17,
            scenePromptAdherence: 14,
            aestheticCraft: 13,
          },
          rawTotal: 87,
          cappedTotal: 87,
          capReasons: [],
          summary: '鹈鹕大喙与车架结构清晰，车轮旋转、翅膀与云层均有连续动效，6 位校验码清晰可辨。',
          judgedAt: new Date(now - 3500_000).toISOString(),
        },
      },
      {
        id: 'demo-pitem-2',
        target: DEMO_TARGETS[1],
        status: 'done',
        latencyMs: 5110,
        usage: { promptTokens: 280, completionTokens: 1490, totalTokens: 1770, estimatedCostUsd: 0.0156 },
        routeVerification: {
          status: 'verified',
          requestedProvider: 'openai',
          requestedAccount: 'openai/codex-beta',
          requestedModel: 'gpt-5.2',
          observedProvider: 'openai',
          observedAccount: 'openai/codex-beta',
          observedModel: 'gpt-5.2',
        },
        previewId: artB.id,
        artworkKind: 'svg',
        audit: auditPelicanArtwork(extractPelicanArtwork(svgB), code),
        visualJudge: {
          judgeModel: 'gemini-3.5-pro',
          judgeProvider: 'google',
          captureMode: 'browser-svg',
          frameCount: 6,
          motionDetected: true,
          frameDiffScore: 0.138,
          dimensions: {
            pelicanAnatomy: 21,
            bicycleMechanics: 20,
            motionQuality: 16,
            scenePromptAdherence: 13,
            aestheticCraft: 12,
          },
          rawTotal: 82,
          cappedTotal: 82,
          capReasons: [],
          summary: '整体骑行姿态自然，配色与日落海景氛围契合，校验码准确嵌入车架。',
          judgedAt: new Date(now - 3480_000).toISOString(),
        },
      },
    ],
  };

  // Seed 4 historical reasoning runs so degradation verdict UI also has rich baseline data
  const seed = 424242;
  const qs = generateReasoningQuestions('candy-classic-v1', seed);
  const demoReasoning: ReasoningRun = {
    id: 'demo-reasoning-1',
    module: 'reasoning',
    createdAt: new Date(now - 2400_000).toISOString(),
    suiteId: 'candy-classic-v1',
    suiteVersion: '1.0',
    seed,
    questions: qs.map((q) => ({
      id: q.id,
      title: q.title,
      category: q.category,
      prompt: q.prompt,
      expectedAnswer: q.expectedAnswer,
    })),
    items: [
      {
        id: 'demo-ritem-1',
        target: DEMO_TARGETS[0],
        status: 'done',
        correctCount: 3,
        totalCount: 3,
        accuracy: 100,
        latencyMs: 3920,
        usage: { promptTokens: 420, completionTokens: 610, totalTokens: 1030, estimatedCostUsd: 0.0104 },
        routeVerification: {
          status: 'verified',
          requestedProvider: 'anthropic',
          requestedAccount: 'anthropic/sub-alpha',
          requestedModel: 'claude-sonnet-5',
          observedProvider: 'anthropic',
          observedModel: 'claude-sonnet-5',
        },
        answers: qs.map((q) => ({
          questionId: q.id,
          title: q.title,
          category: q.category,
          expectedAnswer: q.expectedAnswer,
          extractedAnswer: q.expectedAnswer,
          correct: true,
          rawExcerpt: `逐步推导完成。\nFINAL_ANSWER: ${q.expectedAnswer}`,
          latencyMs: 1300,
          usage: { promptTokens: 140, completionTokens: 203, totalTokens: 343, estimatedCostUsd: 0.0034 },
          routeVerification: {
            status: 'verified',
            requestedModel: 'claude-sonnet-5',
            observedModel: 'claude-sonnet-5',
          },
        })),
      },
      {
        id: 'demo-ritem-2',
        target: DEMO_TARGETS[1],
        status: 'done',
        correctCount: 2,
        totalCount: 3,
        accuracy: 66.7,
        latencyMs: 4410,
        usage: { promptTokens: 420, completionTokens: 540, totalTokens: 960, estimatedCostUsd: 0.0065 },
        routeVerification: {
          status: 'verified',
          requestedProvider: 'openai',
          requestedAccount: 'openai/codex-beta',
          requestedModel: 'gpt-5.2',
          observedProvider: 'openai',
          observedModel: 'gpt-5.2',
        },
        answers: qs.map((q, idx) => ({
          questionId: q.id,
          title: q.title,
          category: q.category,
          expectedAnswer: q.expectedAnswer,
          extractedAnswer: idx === 0 ? String(Number(q.expectedAnswer) - 1) : q.expectedAnswer,
          correct: idx !== 0,
          rawExcerpt: `FINAL_ANSWER: ${idx === 0 ? Number(q.expectedAnswer) - 1 : q.expectedAnswer}`,
          latencyMs: 1470,
          usage: { promptTokens: 140, completionTokens: 180, totalTokens: 320, estimatedCostUsd: 0.0021 },
          routeVerification: {
            status: 'verified',
            requestedModel: 'gpt-5.2',
            observedModel: 'gpt-5.2',
          },
        })),
      },
    ],
  };

  const demoFingerprint: FingerprintRun = {
    id: 'demo-fp-1',
    module: 'fingerprint',
    createdAt: new Date(now - 1200_000).toISOString(),
    strictMode: false,
    earlyStop: true,
    includeTokenizer: true,
    snapshotSha256: '37c2117e6c96658a23affeb43fffe65504aef3ee50e29fc33c998e99c2e1fda7',
    items: [
      {
        id: 'demo-fpitem-1',
        target: DEMO_TARGETS[0],
        status: 'done',
        decision: 'scored',
        snapshotSha256: '37c2117e6c96658a23affeb43fffe65504aef3ee50e29fc33c998e99c2e1fda7',
        snapshotBuiltAt: '2026-12-14T11:57:33.071Z',
        topCandidate: {
          id: 'claude-sonnet-5',
          displayName: 'claude-sonnet-5',
          family: 'claude',
          familyName: 'Claude',
          score: 3.142,
          probability: 0.918,
          frequencyRank: 1,
          positionalRank: 1,
        },
        candidates: [
          { id: 'claude-sonnet-5', displayName: 'claude-sonnet-5', family: 'claude', familyName: 'Claude', score: 3.142, probability: 0.918, frequencyRank: 1, positionalRank: 1 },
          { id: 'claude-opus-5', displayName: 'claude-opus-5', family: 'claude', familyName: 'Claude', score: 1.984, probability: 0.064, frequencyRank: 2, positionalRank: 2 },
          { id: 'claude-sonnet-4.6', displayName: 'claude-sonnet-4.6', family: 'claude', familyName: 'Claude', score: 1.12, probability: 0.018, frequencyRank: 3, positionalRank: 3 },
        ],
        samples: [
          { index: 1, language: 'zh', expectedCount: 308, parsedCount: 308, valid: true, truncatedEarly: true, latencyMs: 3120, routeVerification: { status: 'verified', requestedModel: 'claude-sonnet-5', observedModel: 'claude-sonnet-5' }, usage: { promptTokens: 112, completionTokens: 920, totalTokens: 1032, estimatedCostUsd: 0.0141 }, diagnostics: { hasNegativeOrDecimal: false, lag1Autocorr: -0.34, adjacentSmallStepRatio: 0.021, gap13SmallStepRatio: 0.041 } },
          { index: 2, language: 'en', expectedCount: 299, parsedCount: 299, valid: true, truncatedEarly: true, latencyMs: 2890, routeVerification: { status: 'verified', requestedModel: 'claude-sonnet-5', observedModel: 'claude-sonnet-5' }, usage: { promptTokens: 104, completionTokens: 890, totalTokens: 994, estimatedCostUsd: 0.0136 }, diagnostics: { hasNegativeOrDecimal: false, lag1Autocorr: -0.31, adjacentSmallStepRatio: 0.028, gap13SmallStepRatio: 0.048 } },
          { index: 3, language: 'ja', expectedCount: 321, parsedCount: 321, valid: true, truncatedEarly: false, latencyMs: 3410, routeVerification: { status: 'verified', requestedModel: 'claude-sonnet-5', observedModel: 'claude-sonnet-5' }, usage: { promptTokens: 121, completionTokens: 960, totalTokens: 1081, estimatedCostUsd: 0.0148 }, diagnostics: { hasNegativeOrDecimal: false, lag1Autocorr: -0.37, adjacentSmallStepRatio: 0.019, gap13SmallStepRatio: 0.036 } },
        ],
        routeVerification: {
          status: 'verified',
          requestedProvider: 'anthropic',
          requestedAccount: 'anthropic/sub-alpha',
          requestedModel: 'claude-sonnet-5',
          observedProvider: 'anthropic',
          observedAccount: 'anthropic/sub-alpha',
          observedModel: 'claude-sonnet-5',
        },
        tokenizerProbe: {
          status: 'done',
          answeredProbes: 12,
          baselineDrift: false,
          verdict: {
            status: 'match',
            claimedModel: 'claude-sonnet-5',
            expectedClass: null,
            topClass: 'unknown',
            topLab: 'Anthropic (Closed)',
            topSeries: '闭源专用分词器（符合 Claude 官方预期）',
            topProbability: 0.994,
            unknownProbability: 0.994,
            relatedProbability: 0.002,
          },
          topClasses: [
            { id: 'o200k_base', lab: 'OpenAI', series: 'o200k_base', seriesZh: 'OpenAI o200k', probability: 0.004 },
            { id: 'deepseek_v3', lab: 'DeepSeek', series: 'DeepSeek-V3', seriesZh: 'DeepSeek V3', probability: 0.002 },
          ],
        },
        usage: { promptTokens: 337, completionTokens: 2770, totalTokens: 3107, estimatedCostUsd: 0.0425 },
        latencyMs: 9420,
        note: '参考库内闭集排序（非绝对身份证明），路由与分词器探测均与声明一致。',
      },
    ],
  };

  const demoPlan: MonitorPlan = {
    id: 'demo-plan-fp',
    name: '主力账号每小时指纹+分词器巡检',
    module: 'fingerprint',
    enabled: false,
    intervalMinutes: 120,
    jitterMinutes: 10,
    quietWindow: { enabled: true, start: '23:30', end: '07:30' },
    holidayRegion: 'CN',
    restDaySamples: 3,
    targets: [DEMO_TARGETS[0]],
    options: { includeTokenizer: true, earlyStop: true },
    lastRunAt: demoFingerprint.createdAt,
  };

  await store.upsertRun(demoPelican);
  await store.upsertRun(demoReasoning);
  await store.upsertRun(demoFingerprint);
  await store.upsertPlan(demoPlan);
  await store.recordUsage('anthropic', 'claude-pro-main', 'claude-sonnet-5', {
    promptTokens: 1037,
    completionTokens: 5000,
    totalTokens: 6037,
    estimatedCostUsd: 0.078,
  });
  await store.recordUsage('openai', 'openai-plus-02', 'gpt-5.2', {
    promptTokens: 700,
    completionTokens: 2030,
    totalTokens: 2730,
    estimatedCostUsd: 0.0221,
  });
}
