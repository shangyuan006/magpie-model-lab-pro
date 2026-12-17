import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decompress as fzstdDecompress } from 'fzstd';
import { decodeDetector } from './dubias/detector-codec.ts';
import { supportsSharedDetector, type SharedDetector } from './dubias/shared-detector.ts';
import { assertTokenizerBank, type TokenizerBank } from './dubias/tokenizer-bank.ts';
import type { Bank } from './dubias/types.ts';

export const DEFAULT_BANK_SOURCES = [
  'https://lm.ikale.io/data/',
  'https://cdn.jsdmirror.com/npm/lmfpd-data@latest/',
];

const DATA_SCHEMA = 'lmfpd-data-v1';
const DETECTOR_SCHEMA = 'shared-detector-v2';
const DETECTOR_KEY = 'shared_detector.bin';
const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_ZSTD_FRAMES = 4096;
const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MASK = 0xfffffff0;
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50;

export interface SnapshotMeta {
  sha256: string;
  builtAt: string;
  modelCount: number;
  downloadedAt: string;
  source: string;
}

export interface LoadedFingerprintSnapshot {
  meta: SnapshotMeta;
  bank: Bank;
  detector: SharedDetector;
}

/**
 * Hand-written RFC 8878 Zstandard multi-frame & block pre-check
 * to defend against decompression bombs (including multi-frame bombs, huge windows,
 * and unbounded streaming frames) before invoking fzstd.
 */
export function precheckZstdBuffer(bytes: Uint8Array): { frames: number; declaredTotalBytes: number } {
  if (bytes.byteLength === 0) throw new Error('Empty Zstd payload.');
  if (bytes.byteLength > MAX_COMPRESSED_BYTES) {
    throw new Error(`Compressed payload (${bytes.byteLength} bytes) exceeds 32 MiB safety limit.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let frames = 0;
  let declaredTotalBytes = 0;

  while (offset < bytes.byteLength) {
    if (offset + 4 > bytes.byteLength) {
      throw new Error('Truncated trailing Zstd frame header.');
    }
    const magic = view.getUint32(offset, true);
    if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (offset + 8 > bytes.byteLength) throw new Error('Truncated Zstd skippable frame.');
      const skipSize = view.getUint32(offset + 4, true);
      if (offset + 8 + skipSize > bytes.byteLength) {
        throw new Error('Truncated Zstd skippable frame payload.');
      }
      offset += 8 + skipSize;
      frames++;
      if (frames > MAX_ZSTD_FRAMES) throw new Error('Too many Zstd frames.');
      continue;
    }
    if (magic !== ZSTD_MAGIC) {
      throw new Error('Invalid Zstd magic header.');
    }
    frames++;
    if (frames > MAX_ZSTD_FRAMES) throw new Error('Zstd frame count exceeds 4096 limit.');
    if (offset + 5 > bytes.byteLength) throw new Error('Truncated Zstd frame header.');

    const fhd = bytes[offset + 4];
    const fcsFlag = (fhd >>> 6) & 0x3;
    const singleSegment = Boolean((fhd >>> 5) & 0x1);
    const hasChecksum = Boolean((fhd >>> 2) & 0x1);
    const dictIdFlag = fhd & 0x3;
    let pos = offset + 5;

    if (!singleSegment) {
      if (pos >= bytes.byteLength) throw new Error('Truncated Zstd window descriptor.');
      const wd = bytes[pos++];
      const exponent = wd >>> 3;
      const mantissa = wd & 0x7;
      // Use floating-point exponentiation (NOT 32-bit `1 << n` which overflows at exponent >= 21!)
      const windowBase = 2 ** (10 + exponent);
      const windowSize = windowBase + (windowBase / 8) * mantissa;
      if (!Number.isFinite(windowSize) || windowSize > MAX_DECOMPRESSED_BYTES) {
        throw new Error(`Zstd window size (${windowSize}) exceeds 128 MiB limit.`);
      }
    }

    const dictBytes = dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4;
    pos += dictBytes;

    let fcsSize = 0;
    if (fcsFlag === 0) fcsSize = singleSegment ? 1 : 0;
    else if (fcsFlag === 1) fcsSize = 2;
    else if (fcsFlag === 2) fcsSize = 4;
    else fcsSize = 8;

    if (fcsSize === 0) {
      throw new Error('Zstd frame omits Frame_Content_Size (unbounded streaming frame rejected).');
    }
    if (pos + fcsSize > bytes.byteLength) throw new Error('Truncated Zstd frame content size.');

    let frameContentSize = 0;
    if (fcsSize === 1) {
      frameContentSize = bytes[pos];
    } else if (fcsSize === 2) {
      frameContentSize = view.getUint16(pos, true) + 256;
    } else if (fcsSize === 4) {
      frameContentSize = view.getUint32(pos, true);
    } else if (fcsSize === 8) {
      const lo = view.getUint32(pos, true);
      const hi = view.getUint32(pos + 4, true);
      if (hi > 0 || lo > MAX_DECOMPRESSED_BYTES) {
        throw new Error('Declared Zstd 64-bit content size exceeds 128 MiB limit.');
      }
      frameContentSize = lo;
    }
    pos += fcsSize;
    declaredTotalBytes += frameContentSize;
    if (declaredTotalBytes > MAX_DECOMPRESSED_BYTES) {
      throw new Error(`Declared Zstd decompressed size (${declaredTotalBytes}) exceeds 128 MiB limit.`);
    }

    // Walk every block inside this frame so subsequent concatenated frames are also validated
    let blockCount = 0;
    for (;;) {
      if (pos + 3 > bytes.byteLength) throw new Error('Truncated Zstd block header.');
      const bh = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16);
      pos += 3;
      const lastBlock = (bh & 1) === 1;
      const blockType = (bh >>> 1) & 3;
      const blockSize = bh >>> 3;
      blockCount++;
      if (blockCount > 65536) throw new Error('Zstd block count exceeds safety limit.');
      if (blockType === 3) throw new Error('Reserved Zstd block type encountered.');
      if (blockType === 1) {
        // RLE block: 1 byte in stream expands to blockSize bytes
        if (blockSize > MAX_DECOMPRESSED_BYTES) throw new Error('Zstd RLE block exceeds 128 MiB limit.');
        if (pos + 1 > bytes.byteLength) throw new Error('Truncated Zstd RLE block.');
        pos += 1;
      } else {
        // Raw (0) or Compressed (2): blockSize bytes in stream
        if (pos + blockSize > bytes.byteLength) throw new Error('Truncated Zstd block payload.');
        pos += blockSize;
      }
      if (lastBlock) break;
    }

    if (hasChecksum) {
      if (pos + 4 > bytes.byteLength) throw new Error('Truncated Zstd content checksum.');
      pos += 4;
    }
    offset = pos;
  }

  if (frames === 0) throw new Error('No valid Zstd frames found.');
  return { frames, declaredTotalBytes };
}

export function safeDecompressZstd(bytes: Uint8Array): Uint8Array {
  precheckZstdBuffer(bytes);
  const out = fzstdDecompress(bytes);
  if (out.byteLength > MAX_DECOMPRESSED_BYTES) {
    throw new Error(`Decompressed Zstd size (${out.byteLength}) exceeds 128 MiB limit.`);
  }
  return out;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function encodeSnapshotBundle(bundleBytes: Uint8Array, detectorBytes: Uint8Array): Uint8Array {
  const headerLen = new Uint8Array(4);
  new DataView(headerLen.buffer).setUint32(0, bundleBytes.byteLength, true);
  const out = new Uint8Array(4 + bundleBytes.byteLength + detectorBytes.byteLength);
  out.set(headerLen, 0);
  out.set(bundleBytes, 4);
  out.set(detectorBytes, 4 + bundleBytes.byteLength);
  return out;
}

function decodeSnapshotBundle(bytes: Uint8Array): { bank: Bank; detector: SharedDetector; detectorBytes: Uint8Array } {
  if (bytes.byteLength < 8) throw new Error('Corrupted snapshot file.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = view.getUint32(0, true);
  if (4 + len >= bytes.byteLength) throw new Error('Invalid snapshot header length.');
  const bank = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + len))) as Bank;
  const detectorBytes = bytes.subarray(4 + len);
  const detector = decodeDetector(detectorBytes);
  if (!supportsSharedDetector(bank, detector)) {
    throw new Error('Reference bank metadata does not match decoded detector.');
  }
  return { bank, detector, detectorBytes };
}

async function writeBytesAtomic(filePath: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const staging = `${filePath}.tmp-${randomBytes(8).toString('hex')}`;
  const fh = await open(staging, 'wx', 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(staging, filePath);
}

/**
 * Content-addressed multi-snapshot manager for Dubias fingerprint reference banks.
 * Preserves historical snapshots (<sha256>.bin) for exact-condition historical retesting.
 */
export class FingerprintBankManager {
  private bankDir: string;
  private sources: string[];
  private localDir: string | null;
  private cachedTokenizerBank: TokenizerBank | null = null;
  private lastRefreshAttemptAt = 0;

  constructor(dataDir: string, bankSource?: string | null) {
    this.bankDir = join(dataDir, 'fingerprint-banks');
    if (bankSource && !/^https?:\/\//i.test(bankSource)) {
      this.localDir = resolve(bankSource);
      this.sources = [];
    } else if (bankSource) {
      const normalized = bankSource.endsWith('/') ? bankSource : `${bankSource}/`;
      this.localDir = null;
      this.sources = [normalized, ...DEFAULT_BANK_SOURCES];
    } else {
      this.localDir = null;
      this.sources = [...DEFAULT_BANK_SOURCES];
    }
  }

  async listSnapshots(): Promise<SnapshotMeta[]> {
    try {
      const files = await readdir(this.bankDir);
      const metas: SnapshotMeta[] = [];
      for (const f of files) {
        if (!f.endsWith('.meta.json')) continue;
        try {
          const raw = await readFile(join(this.bankDir, f), 'utf8');
          metas.push(JSON.parse(raw) as SnapshotMeta);
        } catch {
          // Skip damaged meta
        }
      }
      return metas.sort((a, b) => b.builtAt.localeCompare(a.builtAt));
    } catch {
      return [];
    }
  }

  async getCurrentMeta(): Promise<SnapshotMeta | null> {
    try {
      const raw = await readFile(join(this.bankDir, 'current.json'), 'utf8');
      return JSON.parse(raw) as SnapshotMeta;
    } catch {
      const all = await this.listSnapshots();
      return all[0] || null;
    }
  }

  async loadSnapshot(sha256?: string): Promise<LoadedFingerprintSnapshot> {
    if (sha256) {
      const clean = sha256.toLowerCase().replace(/[^a-f0-9]/g, '');
      const binPath = join(this.bankDir, `${clean}.bin`);
      const metaPath = join(this.bankDir, `${clean}.meta.json`);
      const [bytes, metaRaw] = await Promise.all([readFile(binPath), readFile(metaPath, 'utf8')]);
      const decoded = decodeSnapshotBundle(bytes);
      const actualHash = sha256Hex(decoded.detectorBytes);
      if (actualHash !== clean) {
        throw new Error(`Snapshot SHA-256 mismatch: expected ${clean}, got ${actualHash}`);
      }
      return {
        meta: JSON.parse(metaRaw) as SnapshotMeta,
        bank: decoded.bank,
        detector: decoded.detector,
      };
    }

    // Local offline directory mode
    if (this.localDir) {
      const [bankRaw, detBytes] = await Promise.all([
        readFile(join(this.localDir, 'unified_bank.json'), 'utf8'),
        readFile(join(this.localDir, DETECTOR_KEY)),
      ]);
      const bank = JSON.parse(bankRaw) as Bank;
      const detector = decodeDetector(detBytes);
      if (!supportsSharedDetector(bank, detector)) {
        throw new Error('Local bank does not match shared_detector.bin.');
      }
      const hash = sha256Hex(detBytes);
      const meta: SnapshotMeta = {
        sha256: hash,
        builtAt: bank.built_at,
        modelCount: bank.models.length,
        downloadedAt: new Date().toISOString(),
        source: this.localDir,
      };
      return { meta, bank, detector };
    }

    const current = await this.getCurrentMeta();
    if (current) {
      // Stale-while-revalidate every 12h in background
      const ageMs = Date.now() - Date.parse(current.downloadedAt);
      if (ageMs > 12 * 3600_000 && Date.now() - this.lastRefreshAttemptAt > 5 * 60_000) {
        this.refreshFromRemote().catch(() => {});
      }
      return this.loadSnapshot(current.sha256);
    }

    return this.refreshFromRemote();
  }

  async refreshFromRemote(): Promise<LoadedFingerprintSnapshot> {
    this.lastRefreshAttemptAt = Date.now();
    await mkdir(this.bankDir, { recursive: true, mode: 0o700 });
    const current = await this.getCurrentMeta();
    const failures: string[] = [];

    for (const source of this.sources) {
      try {
        const bundleRes = await fetch(`${source}bundle.json`, { signal: AbortSignal.timeout(15_000) });
        if (!bundleRes.ok) throw new Error(`bundle.json HTTP ${bundleRes.status}`);
        const bundleBytes = new Uint8Array(await bundleRes.arrayBuffer());
        const bundle = JSON.parse(new TextDecoder().decode(bundleBytes)) as Bank & {
          detector_schema?: string;
          files?: Record<string, { parts: string[]; sha256: string; bytes?: number }>;
        };

        if (bundle.schema !== DATA_SCHEMA || bundle.detector_schema !== DETECTOR_SCHEMA) {
          throw new Error(`Unsupported schema ${bundle.schema}/${bundle.detector_schema}`);
        }
        const entry = bundle.files?.[DETECTOR_KEY];
        if (!entry || !Array.isArray(entry.parts) || typeof entry.sha256 !== 'string') {
          throw new Error('Missing shared_detector.bin manifest entry.');
        }

        // Reject downgrade from a stale mirror
        if (current && bundle.built_at && current.builtAt && bundle.built_at < current.builtAt) {
          throw new Error(`Mirror ${source} is older (${bundle.built_at}) than cached (${current.builtAt}).`);
        }

        const expectedSha = entry.sha256.toLowerCase();
        if (current && current.sha256 === expectedSha) {
          const updatedMeta: SnapshotMeta = { ...current, downloadedAt: new Date().toISOString() };
          await writeBytesAtomic(join(this.bankDir, 'current.json'), JSON.stringify(updatedMeta, null, 2));
          return this.loadSnapshot(expectedSha);
        }

        const partChunks: Uint8Array[] = [];
        let compressedTotal = 0;
        for (const part of entry.parts) {
          if (part.includes('..') || part.includes('/')) throw new Error(`Invalid chunk name: ${part}`);
          const partRes = await fetch(`${source}chunks/${part}`, { signal: AbortSignal.timeout(120_000) });
          if (!partRes.ok) throw new Error(`chunk ${part} HTTP ${partRes.status}`);
          const chunk = new Uint8Array(await partRes.arrayBuffer());
          compressedTotal += chunk.byteLength;
          if (compressedTotal > MAX_COMPRESSED_BYTES) {
            throw new Error('Combined compressed reference bank exceeds 32 MiB limit.');
          }
          partChunks.push(chunk);
        }

        const mergedCompressed = new Uint8Array(compressedTotal);
        let offset = 0;
        for (const c of partChunks) {
          mergedCompressed.set(c, offset);
          offset += c.byteLength;
        }

        const detectorBytes = safeDecompressZstd(mergedCompressed);
        const actualSha = sha256Hex(detectorBytes);
        if (actualSha !== expectedSha) {
          throw new Error(`SHA-256 verification failed: expected ${expectedSha}, got ${actualSha}`);
        }

        const detector = decodeDetector(detectorBytes);
        if (!supportsSharedDetector(bundle, detector)) {
          throw new Error('Downloaded bank does not match decoded shared_detector.bin.');
        }

        const meta: SnapshotMeta = {
          sha256: actualSha,
          builtAt: bundle.built_at,
          modelCount: bundle.models.length,
          downloadedAt: new Date().toISOString(),
          source,
        };

        await writeBytesAtomic(
          join(this.bankDir, `${actualSha}.bin`),
          encodeSnapshotBundle(bundleBytes, detectorBytes),
        );
        await writeBytesAtomic(join(this.bankDir, `${actualSha}.meta.json`), JSON.stringify(meta, null, 2));
        await writeBytesAtomic(join(this.bankDir, 'current.json'), JSON.stringify(meta, null, 2));

        return { meta, bank: bundle, detector };
      } catch (err) {
        failures.push(`${source}: ${(err as Error).message}`);
      }
    }

    if (current) {
      return this.loadSnapshot(current.sha256);
    }
    throw new Error(`无法下载 Dubias 指纹参考库：${failures.join(' | ')}`);
  }

  async deleteSnapshot(sha256: string): Promise<void> {
    const clean = sha256.toLowerCase().replace(/[^a-f0-9]/g, '');
    await rm(join(this.bankDir, `${clean}.bin`), { force: true }).catch(() => {});
    await rm(join(this.bankDir, `${clean}.meta.json`), { force: true }).catch(() => {});
  }

  /**
   * Loads bundled offline Dubias tokenizer_bank.json (72 probes, 62 classes, MIT).
   */
  async loadTokenizerBank(): Promise<TokenizerBank> {
    if (this.cachedTokenizerBank) return this.cachedTokenizerBank;
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join(process.cwd(), 'data', 'tokenizer_bank.json'),
      resolve(here, '..', '..', 'data', 'tokenizer_bank.json'),
      resolve(here, '..', 'data', 'tokenizer_bank.json'),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        const raw = await readFile(p, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        assertTokenizerBank(parsed);
        this.cachedTokenizerBank = parsed;
        return parsed;
      }
    }
    throw new Error('Missing bundled data/tokenizer_bank.json');
  }
}
