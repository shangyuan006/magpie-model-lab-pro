import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface PluginOptions {
  port?: number;
  gatewayUrl?: string;
  apiKey?: string;
  gatewayKeyName?: string;
  dataDir?: string;
  bankSource?: string;
  demo?: boolean;
}

export interface ResolvedConfig {
  port: number;
  gatewayUrl: string;
  apiKey: string;
  gatewayKeyName: string;
  dataDir: string;
  magpieConfigDir: string;
  bankSource: string | null;
  demo: boolean;
}

export const DEFAULT_PORT = 3491;
export const DEFAULT_GATEWAY_ADDR = '127.0.0.1:3425';

/**
 * Normalizes MAGPIE_ADDR values such as "0.0.0.0:3425", "[::]:3425", or
 * "http://0.0.0.0:3425/v1" into a loopback-reachable base URL without trailing /v1.
 */
export function normalizeGatewayUrl(rawInput?: string): string {
  const trimmed = String(rawInput ?? '').trim();
  const withScheme = !trimmed
    ? `http://${DEFAULT_GATEWAY_ADDR}`
    : /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;

  const parsed = new URL(withScheme);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported gateway protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Gateway URL must not contain embedded credentials.');
  }

  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (rawHost === '0.0.0.0' || rawHost === '*') {
    parsed.hostname = '127.0.0.1';
  } else if (rawHost === '::' || rawHost === '0:0:0:0:0:0:0:0') {
    parsed.hostname = '[::1]';
  }

  parsed.search = '';
  parsed.hash = '';
  const base = parsed.href.replace(/\/+$/, '').replace(/\/v1$/i, '');
  return base;
}

export function resolveMagpieConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MAGPIE_CONFIG_DIR?.trim()) {
    return resolve(env.MAGPIE_CONFIG_DIR.trim());
  }
  if (env.XDG_CONFIG_HOME?.trim()) {
    return join(resolve(env.XDG_CONFIG_HOME.trim()), 'magpie');
  }
  if (process.platform === 'win32' && env.APPDATA?.trim()) {
    return join(resolve(env.APPDATA.trim()), 'magpie');
  }
  return join(homedir(), '.config', 'magpie');
}

export function resolvePluginDataDir(
  explicitDataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (explicitDataDir?.trim()) {
    return resolve(explicitDataDir.trim());
  }
  if (env.MODEL_LAB_PRO_DATA_DIR?.trim()) {
    return resolve(env.MODEL_LAB_PRO_DATA_DIR.trim());
  }
  if (env.XDG_DATA_HOME?.trim()) {
    return join(resolve(env.XDG_DATA_HOME.trim()), 'magpie-model-lab-pro');
  }
  if (env.MAGPIE_CONFIG_DIR?.trim()) {
    return join(resolve(env.MAGPIE_CONFIG_DIR.trim()), 'plugins-data', 'magpie-model-lab-pro');
  }
  return join(resolveMagpieConfigDir(env), 'plugins-data', 'magpie-model-lab-pro');
}

interface CallerKeyRecord {
  name?: string;
  key?: string;
  token?: string;
  disabled?: boolean;
  enabled?: boolean;
}

export function readCallerKeyFromConfigDir(
  magpieConfigDir: string,
  gatewayKeyName?: string,
): string {
  const candidates = [
    join(magpieConfigDir, 'caller-keys.json'),
    join(magpieConfigDir, 'gateway-keys.json'),
  ];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      const list: CallerKeyRecord[] = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { keys?: unknown }).keys)
          ? ((parsed as { keys: CallerKeyRecord[] }).keys)
          : [];
      const enabled = list.filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          item.disabled !== true &&
          item.enabled !== false &&
          typeof (item.key || item.token) === 'string' &&
          Boolean((item.key || item.token)?.trim()),
      );
      if (gatewayKeyName?.trim()) {
        const wanted = gatewayKeyName.trim().toLowerCase();
        const exact = enabled.filter((item) => String(item.name ?? '').trim().toLowerCase() === wanted);
        if (exact.length === 1) {
          return String(exact[0].key || exact[0].token).trim();
        }
        return '';
      }
      if (enabled.length > 0) {
        return String(enabled[0].key || enabled[0].token).trim();
      }
    } catch {
      // Ignore malformed optional key files
    }
  }
  return '';
}

export function resolveConfig(
  opts: PluginOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConfig {
  const portRaw = opts.port ?? Number(env.MODEL_LAB_PRO_PORT || DEFAULT_PORT);
  const port = Number.isInteger(portRaw) && portRaw >= 0 && portRaw <= 65535 ? portRaw : DEFAULT_PORT;

  const gatewayUrl = normalizeGatewayUrl(
    opts.gatewayUrl || env.MODEL_LAB_PRO_GATEWAY_URL || env.MAGPIE_ADDR || DEFAULT_GATEWAY_ADDR,
  );
  const magpieConfigDir = resolveMagpieConfigDir(env);
  const gatewayKeyName = String(opts.gatewayKeyName || env.MODEL_LAB_PRO_GATEWAY_KEY_NAME || '').trim();

  const apiKey =
    opts.apiKey?.trim() ||
    env.MODEL_LAB_PRO_API_KEY?.trim() ||
    env.MAGPIE_LOCAL_KEY?.trim() ||
    env.MAGPIE_KEY?.trim() ||
    env.MAGPIE_GATEWAY_KEY?.trim() ||
    env.MAGPIE_API_KEY?.trim() ||
    readCallerKeyFromConfigDir(magpieConfigDir, gatewayKeyName) ||
    'magpie';

  const dataDir = resolvePluginDataDir(opts.dataDir, env);
  const bankSource = (opts.bankSource || env.MODEL_LAB_PRO_BANK_SOURCE || '').trim() || null;
  const demo = Boolean(opts.demo || env.MODEL_LAB_PRO_DEMO === '1');

  return {
    port,
    gatewayUrl,
    apiKey,
    gatewayKeyName,
    dataDir,
    magpieConfigDir,
    bankSource,
    demo,
  };
}
