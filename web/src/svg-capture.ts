import { applyPalette, GIFEncoder, quantize } from 'gifenc';

/**
 * Builds a standalone self-contained HTML document suitable for local saving and opening in any browser.
 */
export function buildStandaloneArtworkHtml(kind: 'svg' | 'html', code: string, title = 'Pelican Animation'): string {
  const safeTitle = title
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  const trimmed = String(code ?? '').trim();
  if (kind === 'svg') {
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    html, body {
      margin: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #0f172a;
      display: grid;
      place-items: center;
    }
    svg {
      max-width: 100%;
      max-height: 100%;
      width: 100%;
      height: 100%;
      display: block;
    }
  </style>
</head>
<body>
${trimmed}
</body>
</html>
`;
  }
  if (/<!doctype\s+html/i.test(trimmed)) {
    return trimmed;
  }
  if (/<html[\s>]/i.test(trimmed)) {
    return `<!doctype html>\n${trimmed}`;
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
</head>
<body>
${trimmed}
</body>
</html>
`;
}

/**
 * In-memory Web Storage polyfill injected inside double-sandboxed preview iframes (`sandbox="allow-scripts"`).
 * Prevents model-generated HTML animations that touch `localStorage` / `sessionStorage` from crashing with SecurityError,
 * while remaining strictly isolated in memory and cleared on every reload/replay.
 */
const SANDBOX_MEMORY_STORAGE_SHIM = `<script>(function(){function makeStore(){var m=Object.create(null);return{get length(){return Object.keys(m).length;},key:function(i){return Object.keys(m)[i]??null;},getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(m,k)?m[k]:null;},setItem:function(k,v){m[String(k)]=String(v);},removeItem:function(k){delete m[String(k)];},clear:function(){m=Object.create(null);}};}for(var n of['localStorage','sessionStorage']){try{void window[n];}catch(_e){try{Object.defineProperty(window,n,{configurable:true,enumerable:true,value:makeStore()});}catch(_e2){}}}})();</script>`;

/**
 * Builds a strict double-sandboxed data:text/html URL for untrusted model SVG/HTML artwork.
 * Strips HTML comments before locating `<head>` so `<!-- <head> -->` cannot bypass CSP placement.
 */
export function buildSandboxedPreviewDataUrl(kind: 'svg' | 'html', code: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />`;
  const headInject = `${cspMeta}${SANDBOX_MEMORY_STORAGE_SHIM}`;
  let doc: string;
  if (kind === 'svg') {
    doc = `<!doctype html><html><head><meta charset="utf-8"/>${headInject}<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#0f172a;display:grid;place-items:center;}svg{max-width:100%;max-height:100%;width:100%;height:100%;display:block;}</style></head><body>${code}</body></html>`;
  } else {
    // Strip leading HTML comments before finding real <head> tag, or wrap cleanly at top
    const cleaned = code.replace(/<!--[\s\S]*?-->/g, '');
    if (/<head(?:\s[^>]*)?>/i.test(cleaned)) {
      doc = cleaned.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${headInject}`);
    } else if (/<html(?:\s[^>]*)?>/i.test(cleaned)) {
      doc = cleaned.replace(/<html(?:\s[^>]*)?>/i, (m) => `${m}<head><meta charset="utf-8"/>${headInject}</head>`);
    } else {
      doc = `<!doctype html><html><head><meta charset="utf-8"/>${headInject}</head><body>${cleaned}</body></html>`;
    }
  }
  return `data:text/html;charset=utf-8,${encodeURIComponent(doc)}`;
}

/**
 * Extracts main <svg> while preserving any parent HTML `<style>` blocks (so CSS `@keyframes`
 * defined in `<head><style>` remain active during browser-side frame stepping!).
 */
function extractMainSvgWithStyles(code: string): string | null {
  const matches = Array.from(code.matchAll(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi)).map((m) => m[0]);
  if (!matches.length) return null;
  matches.sort((a, b) => b.length - a.length);
  let mainSvg = matches[0];

  const externalStyles = Array.from(code.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    .map((m) => m[1])
    .filter((css) => !mainSvg.includes(css));

  if (externalStyles.length > 0) {
    const styleBlock = `<style>${externalStyles.join('\n')}</style>`;
    mainSvg = mainSvg.replace(/<svg\b[^>]*>/i, (openTag) => `${openTag}${styleBlock}`);
  }
  return mainSvg;
}

const BAKED_CSS_PROPS = [
  'transform',
  'transform-origin',
  'opacity',
  'stroke-dashoffset',
  'fill',
  'stroke',
] as const;

/**
 * Pure-browser stepped SVG renderer supporting BOTH:
 * 1) CSS `@keyframes` / Web Animations API (stepped via `getAnimations({ subtree: true })` + computed style baking)
 * 2) SVG SMIL `<animateTransform>` (respecting `additive="replace"` vs `"sum"`) and `<animate>` attributes!
 */
async function renderSvgAtTimeToCanvas(
  svgMarkup: string,
  tSec: number,
  width: number,
  height: number,
): Promise<HTMLCanvasElement> {
  const host = document.createElement('div');
  // Keep opacity: 0.01 (not visibility: hidden / display: none) so browser runs CSS animations!
  host.style.cssText =
    `position:fixed;left:-10000px;top:0;width:${width}px;height:${height}px;opacity:0.01;pointer-events:none;overflow:hidden;`;
  host.innerHTML = svgMarkup;
  document.body.appendChild(host);

  try {
    const svgEl = host.querySelector('svg') as SVGSVGElement | null;
    if (!svgEl) throw new Error('未找到有效的 <svg> 元素，无法在浏览器端抽帧。');

    if (!svgEl.getAttribute('xmlns')) {
      svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }
    svgEl.setAttribute('width', String(width));
    svgEl.setAttribute('height', String(height));

    // Force layout so CSS @keyframes animations instantiate
    void svgEl.getBoundingClientRect();

    // 1. Step CSS / Web Animations to exact tSec and bake their computed styles onto targets
    const cssAnims = typeof svgEl.getAnimations === 'function' ? svgEl.getAnimations({ subtree: true }) : [];
    const animatedTargets = new Set<Element>();
    for (const anim of cssAnims) {
      try {
        anim.pause();
        anim.currentTime = tSec * 1000;
        const target = (anim.effect as KeyframeEffect | null)?.target;
        if (target instanceof Element) animatedTargets.add(target);
      } catch {
        // Ignore unsupported animations
      }
    }

    for (const el of animatedTargets) {
      const cs = window.getComputedStyle(el);
      const inlineParts: string[] = [];
      for (const prop of BAKED_CSS_PROPS) {
        const val = cs.getPropertyValue(prop);
        if (val && val !== 'none') {
          inlineParts.push(`${prop}:${val}`);
        }
      }
      if (inlineParts.length > 0) {
        const prevStyle = el.getAttribute('style') || '';
        el.setAttribute('style', `${prevStyle};${inlineParts.join(';')};animation:none !important;`);
      }
    }

    // 2. Step & bake SMIL <animateTransform> (respecting additive="replace" vs "sum")
    const animatedTransforms = Array.from(svgEl.querySelectorAll('animateTransform'));
    for (const anim of animatedTransforms) {
      const parent = anim.parentElement;
      if (!parent) continue;
      const baked = evaluateAnimateTransformAt(anim, tSec);
      if (baked) {
        const additive = (anim.getAttribute('additive') || 'replace').toLowerCase();
        const existing = parent.getAttribute('transform') || '';
        if (additive === 'sum' && existing) {
          parent.setAttribute('transform', `${existing} ${baked}`);
        } else {
          parent.setAttribute('transform', baked);
        }
      }
      anim.remove();
    }

    // 3. Step & bake SMIL <animate> numeric/color attributes
    const smilAnims = Array.from(svgEl.querySelectorAll('animate'));
    for (const anim of smilAnims) {
      const parent = anim.parentElement;
      const attr = anim.getAttribute('attributeName');
      if (parent && attr) {
        const bakedVal = evaluateAnimateAttrAt(anim, tSec);
        if (bakedVal !== null) {
          parent.setAttribute(attr, bakedVal);
        }
      }
      anim.remove();
    }

    const serialized = new XMLSerializer().serializeToString(svgEl);
    const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    try {
      const img = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
        const image = new Image();
        image.onload = () => resolveImg(image);
        image.onerror = () => rejectImg(new Error('SVG 渲染到图像失败。'));
        image.src = url;
      });

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法初始化 Canvas 2D 上下文。');
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      return canvas;
    } finally {
      URL.revokeObjectURL(url);
    }
  } finally {
    host.remove();
  }
}

function parseDurSec(raw: string | null): number {
  if (!raw) return 2;
  const s = raw.trim().toLowerCase();
  if (s.endsWith('ms')) return Math.max(0.05, parseFloat(s) / 1000);
  return Math.max(0.05, parseFloat(s) || 2);
}

function parseNumTuple(str: string): number[] {
  return str
    .trim()
    .split(/[\s,]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
}

function evaluateAnimateTransformAt(anim: Element, tSec: number): string | null {
  const type = anim.getAttribute('type') || 'translate';
  const dur = parseDurSec(anim.getAttribute('dur'));
  const phase = (tSec % dur) / dur;

  const valuesAttr = anim.getAttribute('values');
  let keyframes: number[][] = [];
  if (valuesAttr) {
    keyframes = valuesAttr
      .split(';')
      .map((part) => parseNumTuple(part))
      .filter((arr) => arr.length > 0);
  } else {
    const fromAttr = anim.getAttribute('from');
    const toAttr = anim.getAttribute('to');
    if (fromAttr && toAttr) {
      keyframes = [parseNumTuple(fromAttr), parseNumTuple(toAttr)];
    }
  }
  if (keyframes.length < 2) return null;

  const segCount = keyframes.length - 1;
  const scaled = phase * segCount;
  const segIdx = Math.min(segCount - 1, Math.floor(scaled));
  const localT = scaled - segIdx;
  const a = keyframes[segIdx];
  const b = keyframes[segIdx + 1];
  const len = Math.max(a.length, b.length);
  const interp: number[] = [];
  for (let i = 0; i < len; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? va;
    interp.push(Math.round((va + (vb - va) * localT) * 100) / 100);
  }
  return `${type}(${interp.join(' ')})`;
}

function evaluateAnimateAttrAt(anim: Element, tSec: number): string | null {
  const dur = parseDurSec(anim.getAttribute('dur'));
  const phase = (tSec % dur) / dur;
  const valuesAttr = anim.getAttribute('values');
  let rawFrames: string[] = [];
  if (valuesAttr) {
    rawFrames = valuesAttr
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
  } else {
    const f = anim.getAttribute('from')?.trim();
    const t = anim.getAttribute('to')?.trim();
    if (f && t) rawFrames = [f, t];
  }
  if (rawFrames.length < 2) return null;

  const nums = rawFrames.map((s) => Number(s));
  const segCount = rawFrames.length - 1;
  const scaled = phase * segCount;
  const segIdx = Math.min(segCount - 1, Math.floor(scaled));
  const localT = scaled - segIdx;
  if (nums.every((n) => Number.isFinite(n))) {
    const val = nums[segIdx] + (nums[segIdx + 1] - nums[segIdx]) * localT;
    return String(Math.round(val * 1000) / 1000);
  }
  return rawFrames[Math.round(scaled)] ?? rawFrames[0];
}

export async function captureSvgFramesInBrowser(
  code: string,
  frameCount = 6,
): Promise<string[]> {
  const svg = extractMainSvgWithStyles(code);
  if (!svg) {
    throw new Error('该作品不含可提取的主 <svg> 元素，纯浏览器端抽帧仅支持 SVG 动画；复杂 Canvas/HTML 需服务端 Chrome CDP。');
  }
  const frames: string[] = [];
  for (let i = 0; i < frameCount; i++) {
    const canvas = await renderSvgAtTimeToCanvas(svg, i * 0.35, 640, 400);
    frames.push(canvas.toDataURL('image/png'));
  }
  return frames;
}

export async function exportSvgAsPngBlob(code: string): Promise<Blob> {
  const svg = extractMainSvgWithStyles(code);
  if (!svg) throw new Error('未找到可导出的 <svg> 元素。');
  const canvas = await renderSvgAtTimeToCanvas(svg, 0.25, 800, 500);
  return new Promise<Blob>((resolveBlob, rejectBlob) => {
    canvas.toBlob((blob) => {
      if (blob) resolveBlob(blob);
      else rejectBlob(new Error('PNG 导出失败。'));
    }, 'image/png');
  });
}

export async function exportSvgAsGifBlob(
  code: string,
  frameCount = 16,
  fps = 10,
): Promise<Blob> {
  const svg = extractMainSvgWithStyles(code);
  if (!svg) throw new Error('未找到可导出动图的 <svg> 元素。');

  const width = 480;
  const height = 300;
  const gif = GIFEncoder();
  const delayMs = Math.round(1000 / fps);

  for (let i = 0; i < frameCount; i++) {
    const canvas = await renderSvgAtTimeToCanvas(svg, i * (1 / fps), width, height);
    const ctx = canvas.getContext('2d')!;
    const { data } = ctx.getImageData(0, 0, width, height);
    const palette = quantize(data, 128);
    const index = applyPalette(data, palette);
    gif.writeFrame(index, width, height, { palette, delay: delayMs, repeat: 0 });
  }

  gif.finish();
  const bytes = gif.bytes();
  return new Blob([new Uint8Array(bytes)], { type: 'image/gif' });
}
