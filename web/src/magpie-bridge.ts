export interface BootContext {
  token: string;
  demo: boolean;
  theme: string;
  lang: string;
  provider: string;
  tab: string;
  chromeAvailable: boolean;
}

declare global {
  interface Window {
    magpie?: {
      ready?: Promise<{ dark?: boolean; lang?: string }>;
      busy?: (isBusy: boolean) => void;
      copy?: (text: string) => Promise<void> | void;
      image?: {
        save?: (blob: Blob, filename: string) => Promise<void> | void;
      };
      onTheme?: (cb: (theme: { dark?: boolean; lang?: string }) => void) => void;
      onVisibility?: (cb: (visible: boolean) => void) => void;
    };
  }
}

const memoryStorage = new Map<string, string>();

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

export function isEmbeddedInMagpie(): boolean {
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
}

export function setHostBusy(busy: boolean): void {
  try {
    window.magpie?.busy?.(busy);
  } catch {
    // Standalone browser fallback
  }
}

export function downloadBlob(blob: Blob, filename: string): void {
  if (filename.endsWith('.png') && window.magpie?.image?.save) {
    try {
      void window.magpie.image.save(blob, filename);
      return;
    } catch {
      // Fallback to browser download
    }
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
}

export function maskAccountName(name: string, masked: boolean): string {
  if (!masked) return name;
  const trimmed = String(name || '').trim();
  if (trimmed.length <= 4) return '****';
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
}
