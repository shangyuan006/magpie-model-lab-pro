export interface BootContext {
  token: string;
  demo: boolean;
  theme: string;
  lang: string;
  provider: string;
  tab: string;
  chromeAvailable: boolean;
}

export interface MagpieThemePayload {
  dark?: boolean;
  lang?: string;
  wall?: boolean;
  tokens?: Record<string, string>;
}

export interface MagpieActionPayload {
  id?: string;
  provider?: { id?: string; name?: string };
}

export interface MagpieBridgeApi {
  theme: MagpieThemePayload | null;
  context: { provider?: { id?: string; name?: string } };
  visible: boolean;
  ready: Promise<MagpieThemePayload | null>;
  busy(isBusy: boolean): void;
  copy(text: string): Promise<{ ok?: boolean }>;
  image: {
    copy(png: Blob): Promise<unknown>;
    save(png: Blob, name: string): Promise<{ path?: string }>;
  };
  onTheme(cb: (theme: MagpieThemePayload) => void): () => void;
  onAction(cb: (action: MagpieActionPayload) => void): () => void;
  onVisibility(cb: (visible: boolean) => void): () => void;
}

declare global {
  interface Window {
    magpie?: Partial<MagpieBridgeApi>;
  }
}

const memoryStorage = new Map<string, string>();
let installedBridge: MagpieBridgeApi | null = null;

export function isEmbeddedInMagpie(): boolean {
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
}

function applyThemeTokens(theme: MagpieThemePayload | null): void {
  if (!theme) return;
  const root = document.documentElement;
  if (typeof theme.dark === 'boolean') {
    root.dataset.theme = theme.dark ? 'dark' : 'light';
    root.style.colorScheme = theme.dark ? 'dark' : 'light only';
  }
  if (theme.lang) root.lang = theme.lang;
  root.toggleAttribute('data-magpie-wall', Boolean(theme.wall));
  if (theme.tokens && typeof theme.tokens === 'object') {
    for (const [k, v] of Object.entries(theme.tokens)) {
      root.style.setProperty(`--magpie-${k}`, String(v));
    }
  }
}

/**
 * Installs a full yetone/magpie postMessage bridge client on the redirected service page
 * (`window.parent.postMessage({ magpie: 1, ... }, '*')`) so theme sync, busy pill,
 * `image.save`, `copy`, and repeated `keepAlive` provider menu actions work seamlessly
 * across Magpie Desktop AND Magpie Docker/Web!
 */
export function ensureMagpieBridge(): MagpieBridgeApi | null {
  if (!isEmbeddedInMagpie()) return null;
  if (installedBridge) return installedBridge;

  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 0;
  const themeListeners = new Set<(theme: MagpieThemePayload) => void>();
  const visibilityListeners = new Set<(visible: boolean) => void>();
  const actionListeners = new Set<(action: MagpieActionPayload) => void>();
  const queuedActions: MagpieActionPayload[] = [];

  const callParent = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (waiting.has(id)) {
          waiting.delete(id);
          reject(new Error(`Magpie bridge call "${method}" timed out.`));
        }
      }, 8_000);
      waiting.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        window.parent.postMessage({ magpie: 1, id, method, params }, '*');
      } catch (err) {
        clearTimeout(timer);
        waiting.delete(id);
        reject(err as Error);
      }
    });
  };

  window.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== window.parent) return;
    const m = e.data as {
      magpie?: number;
      id?: number;
      event?: string;
      data?: unknown;
      result?: unknown;
      error?: string;
      code?: string;
    } | null;
    if (!m || m.magpie !== 1) return;

    if (m.event === 'theme') {
      const t = (m.data || {}) as MagpieThemePayload;
      bridge.theme = t;
      applyThemeTokens(t);
      for (const fn of themeListeners) fn(t);
      return;
    }
    if (m.event === 'visibility') {
      const vis = Boolean((m.data as { visible?: boolean } | undefined)?.visible);
      bridge.visible = vis;
      for (const fn of visibilityListeners) fn(vis);
      return;
    }
    if (m.event === 'action') {
      const act = (m.data || {}) as MagpieActionPayload;
      if (actionListeners.size === 0) {
        queuedActions.push(act);
      } else {
        for (const fn of actionListeners) fn(act);
      }
      return;
    }
    if (typeof m.id === 'number' && waiting.has(m.id)) {
      const w = waiting.get(m.id)!;
      waiting.delete(m.id);
      if (m.error) {
        w.reject(Object.assign(new Error(m.error), m.code ? { code: m.code } : {}));
      } else {
        w.resolve(m.result);
      }
    }
  });

  const bridge: MagpieBridgeApi = {
    theme: null,
    context: {},
    visible: true,
    ready: Promise.resolve(null),
    busy(on: boolean) {
      try {
        window.parent.postMessage({ magpie: 1, method: 'busy', params: { busy: Boolean(on) } }, '*');
      } catch {
        // Ignore
      }
    },
    copy(text: string) {
      return callParent('text.copy', { text }) as Promise<{ ok?: boolean }>;
    },
    image: {
      copy(png: Blob) {
        return callParent('image.copy', { png });
      },
      save(png: Blob, name: string) {
        return callParent('image.save', { png, name }) as Promise<{ path?: string }>;
      },
    },
    onTheme(cb) {
      themeListeners.add(cb);
      if (bridge.theme) cb(bridge.theme);
      return () => themeListeners.delete(cb);
    },
    onVisibility(cb) {
      visibilityListeners.add(cb);
      return () => visibilityListeners.delete(cb);
    },
    onAction(cb) {
      actionListeners.add(cb);
      while (queuedActions.length > 0) {
        cb(queuedActions.shift()!);
      }
      return () => actionListeners.delete(cb);
    },
  };

  bridge.ready = callParent('hello')
    .then((res) => {
      const obj = (res || {}) as MagpieThemePayload & {
        context?: { provider?: { id?: string; name?: string } };
        visible?: boolean;
      };
      bridge.theme = obj;
      if (obj.visible === false) bridge.visible = false;
      if (obj.context) bridge.context = obj.context;
      applyThemeTokens(obj);
      for (const fn of themeListeners) fn(obj);
      return obj;
    })
    .catch(() => null);

  installedBridge = bridge;
  window.magpie = bridge;
  return bridge;
}

export function readBootContext(): BootContext {
  const meta = document.querySelector('meta[name="model-lab-boot"]');
  if (meta) {
    try {
      const parsed = JSON.parse(meta.getAttribute('content') || '{}') as Partial<BootContext>;
      return {
        token: String(parsed.token || ''),
        demo: Boolean(parsed.demo),
        theme: String(parsed.theme || ''),
        lang: String(parsed.lang || 'zh-Hans'),
        provider: String(parsed.provider || ''),
        tab: String(parsed.tab || 'pelican'),
        chromeAvailable: Boolean(parsed.chromeAvailable),
      };
    } catch {
      // Fall through
    }
  }
  return {
    token: '',
    demo: false,
    theme: '',
    lang: 'zh-Hans',
    provider: '',
    tab: 'pelican',
    chromeAvailable: false,
  };
}

export function safeGetStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return memoryStorage.get(key) ?? null;
  }
}

export function safeSetStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    memoryStorage.set(key, value);
  }
}

export function setHostBusy(busy: boolean): void {
  try {
    const b = ensureMagpieBridge();
    b?.busy(busy);
  } catch {
    // Standalone browser fallback
  }
}

export async function copyTextSafely(text: string): Promise<boolean> {
  const b = ensureMagpieBridge();
  if (b) {
    try {
      await b.copy(text);
      return true;
    } catch {
      // Fall through to navigator.clipboard
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Exports a Blob cleanly in BOTH Magpie sandboxed iframe (where `<a download>` is blocked!)
 * and standalone browsers:
 * - PNG in Magpie: uses native `magpie.image.save(blob, stem)` over postMessage
 * - Standalone browser: uses `<a download>`
 * - Non-PNG (GIF/JSON) in Magpie sandbox: returns `{ needsManualModal: true, dataUrl }` so UI offers copy/right-click save!
 */
export async function exportBlobSafely(
  blob: Blob,
  filename: string,
): Promise<{ savedVia: 'magpie' | 'browser' | 'modal'; dataUrl?: string }> {
  const embedded = isEmbeddedInMagpie();
  const b = ensureMagpieBridge();

  if (embedded && filename.endsWith('.png') && b) {
    try {
      const stem = filename.replace(/\.png$/i, '');
      await b.image.save(blob, stem);
      return { savedVia: 'magpie' };
    } catch {
      // Fallback to modal below
    }
  }

  if (embedded) {
    // Magpie outer iframe has sandbox="allow-scripts" (no allow-downloads), so <a download> is blocked.
    const dataUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      const reader = new FileReader();
      reader.onload = () => resolveUrl(String(reader.result || ''));
      reader.onerror = () => rejectUrl(new Error('无法生成导出预览数据。'));
      reader.readAsDataURL(blob);
    });
    return { savedVia: 'modal', dataUrl };
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return { savedVia: 'browser' };
}

export function maskAccountName(name: string, masked: boolean): string {
  if (!masked) return name;
  const trimmed = String(name || '').trim();
  if (trimmed.length <= 4) return '****';
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
}
