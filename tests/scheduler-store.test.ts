import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeDeterministicRestDayMinutes,
  computeNextScheduledTime,
  formatLocalDate,
  isInsideQuietWindow,
  isRestDay,
} from '../src/engines/scheduler.ts';
import { LabStore } from '../src/storage/store.ts';
import type { FingerprintRun, MonitorPlan } from '../src/types.ts';

test('Quiet window handles cross-midnight schedules and CN calendar overrides weekend on makeup workdays', () => {
  const quiet = { enabled: true, start: '23:30', end: '07:30' };
  assert.equal(isInsideQuietWindow(new Date('2026-12-17T23:45:00'), quiet), true);
  assert.equal(isInsideQuietWindow(new Date('2026-12-17T06:15:00'), quiet), true);
  assert.equal(isInsideQuietWindow(new Date('2026-12-17T12:00:00'), quiet), false);

  // 2026-02-14 is Saturday, but CN Spring Festival makeup workday -> NOT a rest day!
  assert.equal(isRestDay(new Date('2026-02-14T10:00:00'), 'CN'), false);
  // 2026-02-17 is Tuesday, CN Spring Festival holiday -> rest day!
  assert.equal(isRestDay(new Date('2026-02-17T10:00:00'), 'CN'), true);

  // Deterministic rest-day sampling returns identical slots and avoids quiet window
  const s1 = computeDeterministicRestDayMinutes('plan-a', '2026-02-17', quiet, 4);
  const s2 = computeDeterministicRestDayMinutes('plan-a', '2026-02-17', quiet, 4);
  assert.deepEqual(s1, s2);
  assert.equal(s1.length, 4);
  for (const min of s1) {
    assert.ok(min >= 7 * 60 + 30 && min < 23 * 60 + 30);
  }

  // P0-6 regression: rest day with restDaySamples=0 MUST skip directly to next workday (never run on rest day!)
  const zeroRestPlan: MonitorPlan = {
    id: 'plan-zero-rest',
    name: 'No rest day',
    module: 'fingerprint',
    enabled: true,
    intervalMinutes: 60,
    jitterMinutes: 0,
    quietWindow: quiet,
    holidayRegion: 'CN',
    restDaySamples: 0,
    targets: [],
    options: {},
  };
  // 2026-04-04 (Sat) .. 2026-04-06 (Mon) are Qingming holidays; next workday is 2026-04-07 (Tue)
  const nextAfterHoliday = computeNextScheduledTime(zeroRestPlan, new Date('2026-04-04T10:00:00'));
  assert.equal(formatLocalDate(nextAfterHoliday), '2026-04-07');
  assert.equal(isInsideQuietWindow(nextAfterHoliday, quiet), false);

  // After the last rest-day slot on a rest day, next run must move to the next day (NOT hourly tonight!)
  const threeRestPlan: MonitorPlan = { ...zeroRestPlan, id: 'plan-3-rest', restDaySamples: 3 };
  const lateRestDay = computeNextScheduledTime(threeRestPlan, new Date('2026-04-04T22:55:00'));
  assert.notEqual(formatLocalDate(lateRestDay), '2026-04-04');
});

test('LabStore keeps usage ledger on run deletion, protects locked runs, and computes fingerprint calendar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mlp-store-test-'));
  try {
    const store = new LabStore(dir);
    await store.load();

    await store.recordUsage('anthropic', 'acc-1', 'claude-sonnet-5', {
      promptTokens: 100,
      completionTokens: 200,
      totalTokens: 300,
      estimatedCostUsd: 0.005,
    });

    const mkFp = (id: string, topId: string, decision: FingerprintRun['items'][0]['decision']): FingerprintRun => ({
      id,
      module: 'fingerprint',
      createdAt: new Date().toISOString(),
      strictMode: false,
      earlyStop: true,
      includeTokenizer: false,
      snapshotSha256: 'abc123',
      items: [
        {
          id: `${id}-i1`,
          target: {
            id: 'a/1::m',
            provider: 'anthropic',
            providerLabel: 'Anthropic',
            accountLabel: 'acc-1',
            model: 'claude-sonnet-5',
            displayModel: 'claude-sonnet-5',
            protocol: 'chat',
            pricing: null,
            source: 'demo',
          },
          status: 'done',
          decision,
          snapshotSha256: 'abc123',
          snapshotBuiltAt: '2026-12-14T00:00:00Z',
          topCandidate: topId
            ? { id: topId, displayName: topId, family: 'claude', familyName: 'Claude', score: 2, probability: 0.9, rank: 1 }
            : null,
          candidates: [],
          samples: [],
          routeVerification: { status: decision === 'route_rejected' ? 'violation' : 'verified', requestedModel: 'claude-sonnet-5' },
          usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30, estimatedCostUsd: 0.001 },
          latencyMs: 500,
        },
      ],
    });

    await store.upsertRun(mkFp('fp-1', 'claude-sonnet-5', 'scored'));
    await store.setRunProtected('fp-1', true);
    await assert.rejects(() => store.deleteRun('fp-1'), /保护/);

    await store.upsertRun(mkFp('fp-2', 'gpt-5.2', 'scored'));
    const cal = store.getFingerprintCalendar(30);
    assert.equal(cal.length, 1);
    assert.equal(cal[0].status, 'changed');

    // Deleting fp-2 must NOT roll back usage ledger
    await store.deleteRun('fp-2');
    const ledger = store.getUsageLedger();
    assert.equal(ledger[0].totalTokens, 300);

    // Two-phase idempotent receipt deduplication
    assert.equal(store.hasReceiptForSlot('plan-x', '2026-12-17T10:00'), false);
    const rcpt = await store.createReceipt('plan-x', '2026-12-17T10:00');
    assert.equal(store.hasReceiptForSlot('plan-x', '2026-12-17T10:00'), true);
    await store.finishReceipt(rcpt.id, 'completed', { runId: 'fp-1' });

    // Visual judge setting defaults to false and persists across reloads
    assert.equal(store.getSettings().visualJudgeEnabled, false);
    await store.updateSettings({ visualJudgeEnabled: true });

    // Reload from disk verifies atomic persistence
    const reloaded = new LabStore(dir);
    await reloaded.load();
    assert.equal(reloaded.getRuns().length, 1);
    assert.equal(reloaded.getUsageLedger()[0].totalTokens, 300);
    assert.equal(reloaded.hasReceiptForSlot('plan-x', '2026-12-17T10:00'), true);
    assert.equal(reloaded.getSettings().visualJudgeEnabled, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
