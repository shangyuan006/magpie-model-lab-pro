import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MonitorPlan, QuietWindowConfig } from '../types.ts';
import type { LabStore } from '../storage/store.ts';
import type { EventStreamHub } from '../service/event-stream.ts';
import type { FingerprintBankManager } from './fingerprint-bank.ts';
import { executePelicanRun } from './pelican.ts';
import { executeReasoningRun } from './reasoning.ts';
import { executeFingerprintRun } from './fingerprint-runner.ts';
import { captureFramesHeadlessCdp, runVisualJudge } from './visual-judge.ts';

interface HolidayCalendarFile {
  regions: Record<
    string,
    {
      name: string;
      holidays: string[];
      makeupWorkdays: string[];
    }
  >;
}

let cachedHolidays: HolidayCalendarFile | null = null;

export function loadHolidayCalendar(): HolidayCalendarFile {
  if (cachedHolidays) return cachedHolidays;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(process.cwd(), 'data', 'holidays.json'),
    resolve(here, '..', '..', 'data', 'holidays.json'),
    resolve(here, '..', 'data', 'holidays.json'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      cachedHolidays = JSON.parse(readFileSync(p, 'utf8')) as HolidayCalendarFile;
      return cachedHolidays;
    }
  }
  cachedHolidays = {
    regions: {
      CN: { name: 'China Mainland', holidays: [], makeupWorkdays: [] },
      US: { name: 'United States', holidays: [], makeupWorkdays: [] },
      WEEKEND_ONLY: { name: 'Weekends Only', holidays: [], makeupWorkdays: [] },
    },
  };
  return cachedHolidays;
}

export function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseTimeToMinutes(hhmm: string): number {
  const [hStr, mStr] = String(hhmm || '00:00').split(':');
  const h = Math.max(0, Math.min(23, Number(hStr) || 0));
  const m = Math.max(0, Math.min(59, Number(mStr) || 0));
  return h * 60 + m;
}

/**
 * Checks whether a timestamp falls inside a quiet window (supports cross-midnight windows like 23:00-07:30).
 */
export function isInsideQuietWindow(date: Date, quiet?: QuietWindowConfig): boolean {
  if (!quiet || !quiet.enabled) return false;
  const start = parseTimeToMinutes(quiet.start);
  const end = parseTimeToMinutes(quiet.end);
  if (start === end) return false;
  const cur = date.getHours() * 60 + date.getMinutes();
  if (start < end) {
    return cur >= start && cur < end;
  }
  return cur >= start || cur < end;
}

/**
 * Determines whether a date is a rest day. Makeup workdays override weekends (China calendar semantics).
 */
export function isRestDay(date: Date, region: MonitorPlan['holidayRegion']): boolean {
  const dateStr = formatLocalDate(date);
  const cal = loadHolidayCalendar().regions[region];
  if (cal?.makeupWorkdays?.includes(dateStr)) return false;
  if (cal?.holidays?.includes(dateStr)) return true;
  const dow = date.getDay();
  return dow === 0 || dow === 6;
}

/**
 * Computes deterministic, stateless rest-day sample minutes using SHA-256(planId + '@' + dateStr),
 * distributed evenly across non-quiet minutes of the day (inspired by fengcyborg/magpie-pelican-hour).
 */
export function computeDeterministicRestDayMinutes(
  planId: string,
  dateStr: string,
  quiet: QuietWindowConfig | undefined,
  sampleCount: number,
): number[] {
  const count = Math.max(0, Math.min(8, Math.floor(sampleCount)));
  if (count === 0) return [];

  const available: number[] = [];
  const probe = new Date(`${dateStr}T00:00:00`);
  for (let m = 0; m < 1440; m++) {
    probe.setHours(Math.floor(m / 60), m % 60, 0, 0);
    if (!isInsideQuietWindow(probe, quiet)) {
      available.push(m);
    }
  }
  if (available.length === 0) return [];

  const digest = createHash('sha256').update(`${planId}@${dateStr}`).digest();
  const sliceSize = available.length / count;
  const picked: number[] = [];
  for (let i = 0; i < count; i++) {
    const sliceStart = Math.floor(i * sliceSize);
    const sliceEnd = Math.max(sliceStart + 1, Math.floor((i + 1) * sliceSize));
    const span = sliceEnd - sliceStart;
    // Sample within the middle 50% of each slice to keep spacing natural
    const midStart = sliceStart + Math.floor(span * 0.25);
    const midSpan = Math.max(1, Math.floor(span * 0.5));
    const randVal = digest.readUInt16BE((i * 2) % (digest.length - 1));
    const chosenIdx = Math.min(available.length - 1, midStart + (randVal % midSpan));
    picked.push(available[chosenIdx]);
  }
  return Array.from(new Set(picked)).sort((a, b) => a - b);
}

function firstAvailableTimeOnDay(dayStart: Date, quiet?: QuietWindowConfig): Date | null {
  const probe = new Date(dayStart);
  for (let m = 0; m < 1440; m += 5) {
    probe.setHours(Math.floor(m / 60), m % 60, 0, 0);
    if (!isInsideQuietWindow(probe, quiet)) {
      return new Date(probe);
    }
  }
  return null;
}

/**
 * Computes next future execution time for a plan, never catching up missed historical cycles.
 * On rest days:
 *   - If restDaySamples === 0, skips rest days completely until the first non-quiet slot of the next workday.
 *   - If restDaySamples > 0, strictly follows deterministic rest-day slots and NEVER falls back to workday frequency!
 */
export function computeNextScheduledTime(plan: MonitorPlan, now = new Date()): Date {
  const minInterval = Math.max(60, Math.floor(plan.intervalMinutes || 60));
  const jitter = Math.max(0, Math.min(15, Math.floor(plan.jitterMinutes || 0)));

  const seedKey = `${plan.id}@${formatLocalDate(now)}:${now.getHours()}`;
  const hash = createHash('sha256').update(seedKey).digest();
  const jitterDelta = jitter > 0 ? (hash[0] % (jitter * 2 + 1)) - jitter : 0;

  const findNextSlotFromFutureDay = (startDayOffset: number): Date => {
    for (let d = startDayOffset; d <= startDayOffset + 31; d++) {
      const day = new Date(now);
      day.setDate(day.getDate() + d);
      day.setHours(0, 0, 0, 0);
      const dayStr = formatLocalDate(day);
      if (isRestDay(day, plan.holidayRegion)) {
        if (plan.restDaySamples > 0) {
          const slots = computeDeterministicRestDayMinutes(
            plan.id,
            dayStr,
            plan.quietWindow,
            plan.restDaySamples,
          );
          if (slots.length > 0) {
            day.setHours(Math.floor(slots[0] / 60), slots[0] % 60, 0, 0);
            return day;
          }
        }
        continue;
      }
      const firstWork = firstAvailableTimeOnDay(day, plan.quietWindow);
      if (firstWork) return firstWork;
    }
    return new Date(now.getTime() + minInterval * 60_000);
  };

  if (isRestDay(now, plan.holidayRegion)) {
    if (plan.restDaySamples > 0) {
      const todayStr = formatLocalDate(now);
      const curMin = now.getHours() * 60 + now.getMinutes();
      const todaySlots = computeDeterministicRestDayMinutes(
        plan.id,
        todayStr,
        plan.quietWindow,
        plan.restDaySamples,
      );
      const nextToday = todaySlots.find((m) => m > curMin);
      if (nextToday !== undefined) {
        const target = new Date(now);
        target.setHours(Math.floor(nextToday / 60), nextToday % 60, 0, 0);
        return target;
      }
    }
    return findNextSlotFromFutureDay(1);
  }

  let candidate = new Date(now.getTime() + Math.max(60, minInterval + jitterDelta) * 60_000);
  let guard = 0;
  while (isInsideQuietWindow(candidate, plan.quietWindow) && guard < 1440) {
    candidate = new Date(candidate.getTime() + 5 * 60_000);
    guard += 5;
  }

  // If advancing crossed midnight into a rest day, obey rest-day rules for that day
  if (isRestDay(candidate, plan.holidayRegion)) {
    const dayStr = formatLocalDate(candidate);
    if (plan.restDaySamples > 0) {
      const slots = computeDeterministicRestDayMinutes(
        plan.id,
        dayStr,
        plan.quietWindow,
        plan.restDaySamples,
      );
      const candMin = candidate.getHours() * 60 + candidate.getMinutes();
      const slot = slots.find((m) => m >= candMin);
      if (slot !== undefined) {
        candidate.setHours(Math.floor(slot / 60), slot % 60, 0, 0);
        return candidate;
      }
    }
    return findNextSlotFromFutureDay(formatLocalDate(candidate) === formatLocalDate(now) ? 1 : 2);
  }

  return candidate;
}

export interface MonitorSchedulerDeps {
  gatewayUrl: string;
  apiKey: string;
  store: LabStore;
  events: EventStreamHub;
  bankManager: FingerprintBankManager;
  demo: boolean;
}

export class MonitorScheduler {
  private deps: MonitorSchedulerDeps;
  private timer?: ReturnType<typeof setInterval>;
  private activeControllers = new Map<string, AbortController>();
  private closed = false;

  constructor(deps: MonitorSchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.timer) return;
    // Never burst-run stale plans on startup: push any overdue nextRunAt into the future first.
    this.normalizeStaleNextRuns().catch(() => {});
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, 30_000);
    this.timer.unref?.();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
    this.activeControllers.clear();
  }

  private async normalizeStaleNextRuns(): Promise<void> {
    const now = new Date();
    const plans = this.deps.store.getPlans();
    for (const plan of plans) {
      if (!plan.enabled) continue;
      if (!plan.nextRunAt || Date.parse(plan.nextRunAt) <= now.getTime()) {
        plan.nextRunAt = computeNextScheduledTime(plan, now).toISOString();
        await this.deps.store.upsertPlan(plan);
      }
    }
  }

  private async tick(): Promise<void> {
    if (this.closed || this.deps.demo) return;
    const now = new Date();
    const plans = this.deps.store.getPlans();

    for (const plan of plans) {
      // Abort in-flight scheduled job if entering quiet window
      if (isInsideQuietWindow(now, plan.quietWindow)) {
        const running = this.activeControllers.get(plan.id);
        if (running) {
          running.abort();
          this.activeControllers.delete(plan.id);
        }
        continue;
      }

      if (!plan.enabled || !plan.targets.length) continue;
      if (!plan.nextRunAt) {
        plan.nextRunAt = computeNextScheduledTime(plan, now).toISOString();
        await this.deps.store.upsertPlan(plan);
        continue;
      }

      const dueAt = Date.parse(plan.nextRunAt);
      if (Number.isFinite(dueAt) && now.getTime() >= dueAt) {
        // Compute next slot immediately so we never double-fire
        const slotKey = plan.nextRunAt.slice(0, 16);
        plan.nextRunAt = computeNextScheduledTime(plan, now).toISOString();
        await this.deps.store.upsertPlan(plan);

        if (!this.deps.store.hasReceiptForSlot(plan.id, slotKey)) {
          this.executePlan(plan, slotKey).catch(() => {});
        }
      }
    }
  }

  async triggerNow(planId: string): Promise<{ runId?: string; skipped?: string }> {
    const plan = this.deps.store.getPlans().find((p) => p.id === planId);
    if (!plan) throw new Error(`未找到巡检计划 ${planId}`);
    const slotKey = `manual-${Date.now()}`;
    return this.executePlan(plan, slotKey);
  }

  private async executePlan(
    plan: MonitorPlan,
    slotKey: string,
  ): Promise<{ runId?: string; skipped?: string }> {
    if (this.activeControllers.has(plan.id)) {
      return { skipped: '该巡检计划正在运行中' };
    }

    // Two-phase idempotent receipt BEFORE any billable gateway call
    const receipt = await this.deps.store.createReceipt(plan.id, slotKey);
    const controller = new AbortController();
    this.activeControllers.set(plan.id, controller);

    try {
      let runId: string | undefined;
      if (plan.module === 'pelican') {
        const run = await executePelicanRun({
          gatewayUrl: this.deps.gatewayUrl,
          apiKey: this.deps.apiKey,
          store: this.deps.store,
          events: this.deps.events,
          targets: plan.targets,
          planId: plan.id,
          signal: controller.signal,
        });
        runId = run.id;

        // Optional headless CDP visual auto-judge if configured AND Chrome exists
        const judgeTarget = plan.options.visualJudgeTarget;
        if (judgeTarget && !controller.signal.aborted) {
          for (const item of run.items) {
            if (item.status !== 'done' || !item.previewId) continue;
            const art = this.deps.store.getPreview(item.previewId);
            if (!art) continue;
            const htmlDoc =
              art.kind === 'svg'
                ? `<!doctype html><html><body style="margin:0;background:#111;display:grid;place-items:center;height:100vh">${art.code}</body></html>`
                : art.code;
            const cap = await captureFramesHeadlessCdp(htmlDoc, 6);
            if (!cap.available || cap.frames.length === 0) break;
            try {
              item.visualJudge = await runVisualJudge({
                gatewayUrl: this.deps.gatewayUrl,
                apiKey: this.deps.apiKey,
                judgeTarget,
                testedTarget: item.target,
                sceneTitle: run.sceneTitle,
                challengeCode: run.challengeCode,
                frames: cap.frames,
                captureMode: 'headless-cdp',
                audit: item.audit,
                store: this.deps.store,
                signal: controller.signal,
              });
              await this.deps.store.upsertRun(run);
            } catch {
              // Preserve pelican run even if visual judge fails
            }
          }
        }
      } else if (plan.module === 'reasoning') {
        const run = await executeReasoningRun({
          gatewayUrl: this.deps.gatewayUrl,
          apiKey: this.deps.apiKey,
          store: this.deps.store,
          events: this.deps.events,
          targets: plan.targets,
          suiteId: plan.options.suiteId,
          planId: plan.id,
          signal: controller.signal,
        });
        runId = run.id;
      } else if (plan.module === 'fingerprint') {
        const run = await executeFingerprintRun({
          gatewayUrl: this.deps.gatewayUrl,
          apiKey: this.deps.apiKey,
          store: this.deps.store,
          events: this.deps.events,
          bankManager: this.deps.bankManager,
          targets: plan.targets,
          earlyStop: plan.options.earlyStop !== false,
          includeTokenizer: Boolean(plan.options.includeTokenizer),
          planId: plan.id,
          signal: controller.signal,
        });
        runId = run.id;
      }

      plan.lastRunAt = new Date().toISOString();
      await this.deps.store.upsertPlan(plan);
      await this.deps.store.finishReceipt(
        receipt.id,
        controller.signal.aborted ? 'aborted' : 'completed',
        { runId },
      );
      this.deps.events.emit('plan:update', { planId: plan.id, plan });
      return { runId };
    } catch (err) {
      await this.deps.store.finishReceipt(receipt.id, 'failed', {
        error: (err as Error).message,
      });
      throw err;
    } finally {
      this.activeControllers.delete(plan.id);
    }
  }
}
