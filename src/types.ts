export type ProtocolMode = 'chat' | 'responses';
export type LabModule = 'pelican' | 'reasoning' | 'fingerprint';
export type ReasoningEffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface TargetPricing {
  inputPer1M: number;
  outputPer1M: number;
}

export interface AccountTarget {
  id: string;
  provider: string;
  providerLabel: string;
  accountPin?: string;
  accountLabel: string;
  model: string;
  displayModel: string;
  protocol: ProtocolMode;
  reasoningEffort?: string;
  pricing: TargetPricing | null;
  source: 'accounts' | 'quotas' | 'models' | 'demo';
}

export type RouteVerificationStatus = 'verified' | 'partial' | 'violation' | 'unverified';

export interface RouteVerification {
  status: RouteVerificationStatus;
  sessionId?: string;
  requestedProvider?: string;
  requestedAccount?: string;
  requestedModel: string;
  observedProvider?: string;
  observedAccount?: string;
  observedModel?: string;
  streamNormalized?: string;
  reason?: string;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
}

export interface PelicanAudit {
  hasSvg: boolean;
  hasAnimation: boolean;
  hasChallengeCode: boolean;
  hasExternalResources: boolean;
  byteLength: number;
  issues: string[];
  passedStatic: boolean;
}

export interface VisualJudgeDimensions {
  pelicanAnatomy: number; // 0-25
  bicycleMechanics: number; // 0-25
  motionQuality: number; // 0-20
  scenePromptAdherence: number; // 0-15
  aestheticCraft: number; // 0-15
}

export interface VisualJudgeResult {
  judgeModel: string;
  judgeProvider?: string;
  captureMode: 'browser-svg' | 'headless-cdp';
  frameCount: number;
  motionDetected: boolean;
  frameDiffScore: number;
  dimensions: VisualJudgeDimensions;
  rawTotal: number;
  cappedTotal: number;
  capReasons: string[];
  summary: string;
  judgedAt: string;
}

export interface PelicanRunItem {
  id: string;
  target: AccountTarget;
  status: 'pending' | 'running' | 'done' | 'error' | 'aborted';
  startedAt?: string;
  latencyMs: number;
  usage: TokenUsage;
  routeVerification: RouteVerification;
  previewId?: string;
  artworkKind?: 'svg' | 'html';
  audit?: PelicanAudit;
  visualJudge?: VisualJudgeResult;
  error?: string;
}

export interface PelicanRun {
  id: string;
  module: 'pelican';
  createdAt: string;
  protected?: boolean;
  planId?: string;
  sceneId: string;
  sceneTitle: string;
  challengeCode: string;
  reasoningEffort?: ReasoningEffortLevel;
  prompt: string;
  items: PelicanRunItem[];
}

export interface ReasoningQuestion {
  id: string;
  suite: string;
  category: string;
  title: string;
  prompt: string;
  expectedAnswer: string;
  matcher: 'exact-number' | 'exact-string';
}

export interface ReasoningAnswerResult {
  questionId: string;
  title: string;
  category: string;
  expectedAnswer: string;
  extractedAnswer: string | null;
  correct: boolean;
  rawExcerpt: string;
  latencyMs: number;
  usage: TokenUsage;
  routeVerification: RouteVerification;
  error?: string;
}

export interface ReasoningRunItem {
  id: string;
  target: AccountTarget;
  status: 'pending' | 'running' | 'done' | 'error' | 'aborted';
  startedAt?: string;
  correctCount: number;
  totalCount: number;
  accuracy: number;
  latencyMs: number;
  usage: TokenUsage;
  routeVerification: RouteVerification;
  answers: ReasoningAnswerResult[];
  error?: string;
}

export interface ReasoningRun {
  id: string;
  module: 'reasoning';
  createdAt: string;
  protected?: boolean;
  planId?: string;
  suiteId: string;
  suiteVersion: string;
  seed: number;
  questions: Array<{ id: string; title: string; category: string; prompt: string; expectedAnswer: string }>;
  items: ReasoningRunItem[];
}

export interface FingerprintCandidate {
  id: string;
  displayName: string;
  family: string;
  familyName: string;
  score: number;
  probability: number | null;
  rank: number;
}

export interface FingerprintSampleRecord {
  index: number;
  language: string;
  expectedCount: number;
  parsedCount: number;
  valid: boolean;
  truncatedEarly: boolean;
  latencyMs: number;
  routeVerification: RouteVerification;
  usage: TokenUsage;
  diagnostics?: {
    hasNegativeOrDecimal: boolean;
    lag1Autocorr: number | null;
    adjacentSmallStepRatio: number | null;
    gap13SmallStepRatio: number | null;
  };
  error?: string;
}

export interface TokenizerProbeSummary {
  status: 'done' | 'error' | 'skipped';
  answeredProbes: number;
  baselineDrift: boolean;
  verdict: {
    status: 'match' | 'mismatch' | 'unmapped' | 'inconclusive';
    verdictKind?: 'exact' | 'related' | 'unknown';
    claimedModel: string;
    expectedClass?: string | null;
    topClass?: string;
    closestClass?: string;
    topLab?: string;
    topSeries?: string;
    topProbability?: number;
    unknownProbability?: number;
    relatedProbability?: number;
    note?: string;
  } | null;
  topClasses: Array<{
    id: string;
    lab: string;
    series: string;
    seriesZh: string;
    probability: number;
  }>;
  error?: string;
}

export interface FingerprintRunItem {
  id: string;
  target: AccountTarget;
  status: 'pending' | 'running' | 'done' | 'error' | 'aborted';
  startedAt?: string;
  decision: 'scored' | 'partial' | 'unscorable' | 'not_model' | 'route_rejected' | 'error';
  snapshotSha256: string;
  snapshotBuiltAt: string;
  topCandidate: FingerprintCandidate | null;
  candidates: FingerprintCandidate[];
  samples: FingerprintSampleRecord[];
  routeVerification: RouteVerification;
  tokenizerProbe?: TokenizerProbeSummary;
  usage: TokenUsage;
  latencyMs: number;
  note?: string;
  error?: string;
}

export interface FingerprintRun {
  id: string;
  module: 'fingerprint';
  createdAt: string;
  protected?: boolean;
  planId?: string;
  strictMode: boolean;
  earlyStop: boolean;
  includeTokenizer: boolean;
  snapshotSha256: string;
  items: FingerprintRunItem[];
}

export type LabRun = PelicanRun | ReasoningRun | FingerprintRun;

export interface DegradationVerdict {
  targetKey: string;
  model: string;
  accountLabel: string;
  metric: 'visual_score' | 'reasoning_accuracy';
  status: 'degraded' | 'stable' | 'insufficient_data';
  comparableCount: number;
  baselineMean: number;
  recentMean: number;
  dropPoints: number;
  roundsDropped: number;
  evaluatedAt: string;
}

export interface QuietWindowConfig {
  enabled: boolean;
  start: string; // HH:MM
  end: string;   // HH:MM
}

export interface MonitorPlan {
  id: string;
  name: string;
  module: LabModule;
  enabled: boolean;
  intervalMinutes: number; // >= 60
  jitterMinutes: number;   // 0..15
  quietWindow: QuietWindowConfig;
  holidayRegion: 'CN' | 'US' | 'WEEKEND_ONLY';
  restDaySamples: number;  // 0..8
  targets: AccountTarget[];
  options: {
    suiteId?: string;
    includeTokenizer?: boolean;
    earlyStop?: boolean;
    visualJudgeTarget?: AccountTarget | null;
  };
  lastRunAt?: string;
  nextRunAt?: string;
}

export interface UsageLedgerEntry {
  provider: string;
  accountLabel: string;
  model: string;
  runs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  updatedAt: string;
}

export interface FingerprintCalendarCell {
  date: string; // YYYY-MM-DD
  targetKey: string;
  model: string;
  accountLabel: string;
  status: 'consistent' | 'changed' | 'route_mismatch' | 'error';
  topCandidates: string[];
  count: number;
}
