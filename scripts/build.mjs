import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { build as esbuild } from 'esbuild';

const root = process.cwd();
mkdirSync(resolve(root, 'dist'), { recursive: true });

// 1. Build Vite frontend into dist/ui (base: './')
const viteBin = resolve(
  root,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'vite.cmd' : 'vite',
);
execFileSync(viteBin, ['build'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

// 2. Bundle plugin entrypoint & CLI entrypoint as self-contained ESM (zero runtime node_modules needed in Magpie Bun/Node)
await esbuild({
  entryPoints: {
    plugin: resolve(root, 'src/plugin.ts'),
    cli: resolve(root, 'src/cli.ts'),
  },
  outdir: resolve(root, 'dist'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  packages: 'bundle',
  sourcemap: false,
  banner: {
    js: '// Bundled by magpie-model-lab-pro build script (Desktop + Docker/Web dual-compatible)',
  },
});

console.log('Build succeeded: dist/ui/*, dist/plugin.js, dist/cli.js');
