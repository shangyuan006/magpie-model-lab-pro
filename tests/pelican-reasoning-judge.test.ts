import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditPelicanArtwork,
  createPendingPelicanRun,
  extractPelicanArtwork,
  normalizeReasoningEffort,
} from '../src/engines/pelican.ts';
import { generateReasoningQuestions, gradeReasoningAnswer } from '../src/engines/reasoning.ts';
import {
  applyVisualJudgeRubric,
  evaluateDegradationVerdicts,
  isSameModelFamily,
} from '../src/engines/visual-judge.ts';
import type { ReasoningRun } from '../src/types.ts';

test('Pelican extractor skips small icons, preserves XMLNS, flags external URLs & missing challenge codes', () => {
  const sampleHtml = `
  Here is your animation:
  \`\`\`html
  <!doctype html><html><body>
    <svg width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>
    <svg xmlns="http://www.w3.org/2000/svg" width="800" height="500">
      <rect width="800" height="500" fill="#111"/>
      <text x="100" y="100">A9X4Q2</text>
      <g><animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="2s" repeatCount="indefinite"/></g>
    </svg>
  </body></html>
  \`\`\`
  `;
  const art = extractPelicanArtwork(sampleHtml);
  assert.ok(art);
  assert.equal(art.kind, 'html');
  assert.ok(art.mainSvg?.includes('800'));

  const okAudit = auditPelicanArtwork(art, 'A9X4Q2');
  assert.equal(okAudit.passedStatic, true);
  assert.equal(okAudit.hasExternalResources, false);

  const missingCodeAudit = auditPelicanArtwork(art, 'ZZZZ99');
  assert.equal(missingCodeAudit.passedStatic, false);
  assert.equal(missingCodeAudit.hasChallengeCode, false);

  const extArt = extractPelicanArtwork('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.test/x.png"/></svg>');
  const extAudit = auditPelicanArtwork(extArt, 'A9X4Q2');
  assert.equal(extAudit.hasExternalResources, true);

  // Reasoning effort normalization & propagation into pending Pelican runs
  assert.equal(normalizeReasoningEffort('HIGH'), 'high');
  assert.equal(normalizeReasoningEffort('xhigh'), 'xhigh');
  assert.equal(normalizeReasoningEffort('invalid-level'), undefined);
  const pending = createPendingPelicanRun({
    targets: [
      {
        id: 'openai/main::gpt-5.2',
        provider: 'openai',
        providerLabel: 'OpenAI',
        accountLabel: 'main',
        model: 'gpt-5.2',
        displayModel: 'gpt-5.2',
        protocol: 'responses',
        pricing: null,
        source: 'demo',
      },
    ],
    reasoningEffort: 'high',
  });
  assert.equal(pending.reasoningEffort, 'high');
  assert.equal(pending.items[0].target.reasoningEffort, 'high');
});

test('Seeded reasoning suite is deterministic and grades FINAL_ANSWER / boxed formats accurately', () => {
  const q1 = generateReasoningQuestions('full-reasoning-v1', 123456);
  const q2 = generateReasoningQuestions('full-reasoning-v1', 123456);
  const q3 = generateReasoningQuestions('full-reasoning-v1', 654321);

  assert.equal(q1.length, 8);
  assert.deepEqual(q1, q2);
  assert.notEqual(
    q1.map((q) => q.expectedAnswer).join(','),
    q3.map((q) => q.expectedAnswer).join(','),
  );

  assert.equal(gradeReasoningAnswer(`推演完成。\nFINAL_ANSWER: ${q1[0].expectedAnswer}`, q1[0]).correct, true);
  assert.equal(gradeReasoningAnswer(`因此答案为 \\boxed{${q1[0].expectedAnswer}}`, q1[0]).correct, true);
  assert.equal(gradeReasoningAnswer(`嵌套花括号测试 \\boxed{\\text{答} ${q1[0].expectedAnswer}}`, q1[0]).correct, true);
  assert.equal(gradeReasoningAnswer('FINAL_ANSWER: 9999999', q1[0]).correct, false);
});

test('Visual judge blocks same-model self-judging and applies critical-item caps', () => {
  assert.equal(isSameModelFamily('claude-sonnet-5', 'anthropic/claude-sonnet-5-20260601'), true);
  assert.equal(isSameModelFamily('claude-sonnet-5', 'gemini-3.5-pro'), false);

  const staticCap = applyVisualJudgeRubric({
    rawDimensions: {
      pelicanAnatomy: 24,
      bicycleMechanics: 24,
      motionQuality: 18,
      scenePromptAdherence: 14,
      aestheticCraft: 14,
    },
    motionDetected: false,
  });
  assert.equal(staticCap.rawTotal, 94);
  assert.equal(staticCap.cappedTotal, 55);
  assert.ok(staticCap.capReasons.length >= 1);

  const lowAnatomyCap = applyVisualJudgeRubric({
    rawDimensions: {
      pelicanAnatomy: 5,
      bicycleMechanics: 22,
      motionQuality: 16,
      scenePromptAdherence: 13,
      aestheticCraft: 13,
    },
    motionDetected: true,
  });
  assert.equal(lowAnatomyCap.cappedTotal, 45);

  // P1-5 regression: when rawTotal <= 55 and motionQuality is reduced to 4, cappedTotal must equal adjusted sum (43, NOT 54!)
  const consistentSumCap = applyVisualJudgeRubric({
    rawDimensions: {
      pelicanAnatomy: 12,
      bicycleMechanics: 12,
      motionQuality: 15,
      scenePromptAdherence: 8,
      aestheticCraft: 7,
    },
    motionDetected: false,
  });
  const dimSum =
    consistentSumCap.dimensions.pelicanAnatomy +
    consistentSumCap.dimensions.bicycleMechanics +
    consistentSumCap.dimensions.motionQuality +
    consistentSumCap.dimensions.scenePromptAdherence +
    consistentSumCap.dimensions.aestheticCraft;
  assert.equal(consistentSumCap.cappedTotal, dimSum);
  assert.equal(consistentSumCap.cappedTotal, 43);
});

test('Degradation verdict flags degraded only when mean drop >= 15 and >= 2/3 recent rounds dropped >= 15', () => {
  const makeRun = (idx: number, acc: number): ReasoningRun => ({
    id: `r-${idx}`,
    module: 'reasoning',
    createdAt: new Date(Date.UTC(2026, 11, 1 + idx)).toISOString(),
    suiteId: 'candy-classic-v1',
    suiteVersion: '1.0',
    seed: 100 + idx,
    questions: [],
    items: [
      {
        id: `i-${idx}`,
        target: {
          id: 'p/a::m1',
          provider: 'p',
          providerLabel: 'P',
          accountLabel: 'acc',
          model: 'm1',
          displayModel: 'm1',
          protocol: 'chat',
          pricing: null,
          source: 'demo',
        },
        status: 'done',
        correctCount: 1,
        totalCount: 1,
        accuracy: acc,
        latencyMs: 1000,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, estimatedCostUsd: null },
        routeVerification: { status: 'verified', requestedModel: 'm1' },
        answers: [
          {
            questionId: 'q1',
            title: 'q1',
            category: 'c',
            expectedAnswer: '1',
            extractedAnswer: '1',
            correct: true,
            rawExcerpt: '',
            latencyMs: 100,
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, estimatedCostUsd: null },
            routeVerification: { status: 'verified', requestedModel: 'm1' },
          },
        ],
      },
    ],
  });

  // Baseline: 90, 95 (mean 92.5); Recent 3: 70, 72, 68 (mean 70 -> drop 22.5, all 3 dropped >= 15)
  const degraded = evaluateDegradationVerdicts([
    makeRun(1, 90),
    makeRun(2, 95),
    makeRun(3, 70),
    makeRun(4, 72),
    makeRun(5, 68),
  ]);
  assert.equal(degraded[0].status, 'degraded');
  assert.equal(degraded[0].roundsDropped, 3);

  // Insufficient data (< 4 runs)
  const insufficient = evaluateDegradationVerdicts([makeRun(1, 90), makeRun(2, 60), makeRun(3, 55)]);
  assert.equal(insufficient[0].status, 'insufficient_data');
});
