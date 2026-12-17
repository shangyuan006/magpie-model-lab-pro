import { applyPalette, GIFEncoder, quantize } from 'gifenc';

/**
 * Builds a strict double-sandboxed data:text/html URL for untrusted model SVG/HTML artwork.
 * Prevents scripts inside model output from reading Magpie plugin token URLs or making network calls.
 */
export function buildSandboxedPreviewDataUrl(kind: 'svg' | 'html', code: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />`;
  let doc: string;
  if (kind === 'svg') {
    doc = `<!doctype html><html><head><meta charset="utf-8"/>${cspMeta}<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#0f172a;display:grid;place-items:center;}svg{max-width:100%;max-height:100%;width:100%;height:100%;display:block;}</style></head><body>${code}</body></html>`;
  } else {
    doc = /<head[^>]*>/i.test(code)
      ? code.replace(/<head([^>]*)>/i, `<head$1>${cspMeta}`)
      : `<!doctype html><html><head><meta charset="utf-8"/>${cspMeta}</head><body>${code}</body></html>`;
  }
  return `data:text/html;charset=utf-8,${encodeURIComponent(doc)}`;
}

function extractMainSvg(code: string): string | null {
  const matches = Array.from(code.matchAll(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi)).map((m) => m[0]);
  if (!matches.length) return null;
  matches.sort((a, b) => b.length - a.length);
  return matches[0];
}

/**
 * Pure-browser stepped SVG renderer: mounts a cloned SVG in a hidden container,
 * steps SMIL/CSS animations to `tSec`, serializes the evaluated state, and rasterizes onto Canvas.
 * Works identically in Magpie Desktop AND headless Magpie Docker with zero Chromium/Edge backend dependency!
 */
async function renderSvgAtTimeToCanvas(
  svgMarkup: string,
  tSec: number,
  width: number,
  height: number,
): Promise<HTMLCanvasElement> {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:800px;height:500px;visibility:hidden;pointer-events:none;';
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

    // Step SMIL animations and bake current animated transforms/attributes into static snapshot
    try {
      svgEl.pauseAnimations?.();
      svgEl.setCurrentTime?.(tSec);
    } catch {
      // Some browsers don't support setCurrentTime on detached/hidden SVGs
    }

    // Bake SMIL <animateTransform> at tSec into concrete transform attribute for canvas rasterization
    const animatedTransforms = Array.from(svgEl.querySelectorAll('animateTransform'));
    for (const anim of animatedTransforms) {
      const parent = anim.parentElement;
      if (!parent) continue;
      const baked = evaluateAnimateTransformAt(anim, tSec);
      if (baked) {
        const existing = parent.getAttribute('transform') || '';
        parent.setAttribute('transform', existing ? `${existing} ${baked}` : baked);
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

/**
 * Captures 6 stepped PNG frames from an SVG/HTML artwork in the browser for Vision LLM judging.
 */
export async function captureSvgFramesInBrowser(
  code: string,
  frameCount = 6,
): Promise<string[]> {
  const svg = extractMainSvg(code);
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

/**
 * Exports a single high-resolution PNG Blob from an SVG artwork directly in browser.
 */
export async function exportSvgAsPngBlob(code: string): Promise<Blob> {
  const svg = extractMainSvg(code);
  if (!svg) throw new Error('未找到可导出的 <svg> 元素。');
  const canvas = await renderSvgAtTimeToCanvas(svg, 0.25, 800, 500);
  return new Promise<Blob>((resolveBlob, rejectBlob) => {
    canvas.toBlob((blob) => {
      if (blob) resolveBlob(blob);
      else rejectBlob(new Error('PNG 导出失败。'));
    }, 'image/png');
  });
}

/**
 * Pure-browser animated GIF encoder (gifenc) — works in Docker/Web without Chrome/Edge/FFmpeg!
 */
export async function exportSvgAsGifBlob(
  code: string,
  frameCount = 16,
  fps = 10,
): Promise<Blob> {
  const svg = extractMainSvg(code);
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
