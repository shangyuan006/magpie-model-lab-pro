import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { loopbackFetch } from '../magpie/loopback.ts';

export interface ServiceOwnerRecord {
  pid: number;
  parentPid: number;
  port: number;
  generation: number;
  nonce: string;
  controlToken: string;
  startedAt: string;
}

const OWNER_FILE = 'service-owner.json';

export function makeControlToken(): string {
  return randomBytes(32).toString('hex');
}

export function safeTokenEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export async function readOwnerRecord(dataDir: string): Promise<ServiceOwnerRecord | null> {
  try {
    const raw = await readFile(join(dataDir, OWNER_FILE), 'utf8');
    const parsed = JSON.parse(raw) as ServiceOwnerRecord;
    if (
      typeof parsed?.port === 'number' &&
      typeof parsed?.controlToken === 'string' &&
      typeof parsed?.generation === 'number'
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export async function writeOwnerRecordAtomic(
  dataDir: string,
  record: ServiceOwnerRecord,
): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const target = join(dataDir, OWNER_FILE);
  const staging = join(dataDir, `${OWNER_FILE}.tmp-${randomBytes(8).toString('hex')}`);
  const fh = await open(staging, 'wx', 0o600);
  try {
    await fh.writeFile(JSON.stringify(record, null, 2), 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(staging, target);
}

export async function removeOwnerRecordIfMatch(dataDir: string, nonce: string): Promise<void> {
  const existing = await readOwnerRecord(dataDir);
  if (existing && existing.nonce === nonce) {
    await rm(join(dataDir, OWNER_FILE), { force: true }).catch(() => {});
  }
}

export async function probeExistingServiceHealth(
  port: number,
): Promise<{ ok: boolean; service?: string; configDigest?: string } | null> {
  try {
    const res = await loopbackFetch(`http://127.0.0.1:${port}/_lab/health`, { timeoutMs: 1_500 });
    if (!res.ok) return null;
    const data = await res.json<{ ok?: boolean; service?: string; configDigest?: string }>();
    if (data.ok && data.service === 'magpie-model-lab-pro') {
      return { ok: true, service: data.service, configDigest: data.configDigest };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Politely asks an existing instance on the same port to flush state and release the port.
 * Never kills unknown processes.
 */
export async function requestPortHandover(
  dataDir: string,
  port: number,
  myGeneration: number,
): Promise<boolean> {
  const owner = await readOwnerRecord(dataDir);
  if (!owner || owner.port !== port || !owner.controlToken) {
    return false;
  }
  try {
    const res = await loopbackFetch(`http://127.0.0.1:${port}/internal/handover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lab-control': owner.controlToken,
      },
      body: JSON.stringify({
        newerThan: myGeneration,
        parentPid: process.ppid,
        requesterPid: process.pid,
      }),
      timeoutMs: 3_000,
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Observes shared Magpie Bun host shutdown via stdin EOF without closing stdin or calling process.exit().
 * Only binds SIGTERM/SIGINT when `handleSignals: true` (standalone CLI mode), so we never swallow
 * process signals in the shared Magpie plugin host.
 */
export function attachHostLifecycleHooks(
  onShutdown: () => Promise<void> | void,
  opts: { handleSignals?: boolean } = {},
): () => void {
  let triggered = false;
  const trigger = () => {
    if (triggered) return;
    triggered = true;
    Promise.resolve(onShutdown()).catch(() => {});
  };

  const onStdinEnd = () => trigger();
  const onSig = () => trigger();

  if (process.stdin && !process.stdin.isTTY) {
    process.stdin.on('end', onStdinEnd);
    process.stdin.on('close', onStdinEnd);
  }
  if (opts.handleSignals) {
    process.on('SIGTERM', onSig);
    process.on('SIGINT', onSig);
  }

  return () => {
    if (process.stdin && !process.stdin.isTTY) {
      process.stdin.off('end', onStdinEnd);
      process.stdin.off('close', onStdinEnd);
    }
    if (opts.handleSignals) {
      process.off('SIGTERM', onSig);
      process.off('SIGINT', onSig);
    }
  };
}
