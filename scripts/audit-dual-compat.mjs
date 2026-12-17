import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.cwd();
const errors = [];

function fail(msg) {
  errors.push(msg);
}

// 1. Verify package.json Magpie dual-compat manifest invariants
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
if (!Array.isArray(pkg.keywords) || !pkg.keywords.includes('magpie-plugin') || !pkg.keywords.includes('magpie-page')) {
  fail('package.json keywords must include both "magpie-plugin" and "magpie-page".');
}
if (!pkg.magpie?.page?.keepAlive) {
  fail('package.json magpie.page.keepAlive must be true.');
}
if (!pkg.magpie?.page?.service?.port || !pkg.magpie?.page?.service?.option) {
  fail('package.json magpie.page.service must declare both port and option.');
}
if (!pkg.main || !existsSync(resolve(root, pkg.main))) {
  fail(`package.json main (${pkg.main}) must exist after build.`);
}

// 2. Verify page/index.html is strictly inlineable by yetone/magpie pageinline.go
const pageHtmlPath = resolve(root, 'page/index.html');
const pageHtml = readFileSync(pageHtmlPath, 'utf8');
if (pageHtml.includes('\r\n')) {
  fail('page/index.html must use LF line endings (required by Magpie inlinePage hash stability).');
}
if (/type\s*=\s*["']module["']/i.test(pageHtml)) {
  fail('page/index.html must NOT use type="module" scripts (breaks magpie web inlinePage).');
}
if (/src\s*=\s*["'][^"']*[?#]/i.test(pageHtml)) {
  fail('page/index.html script src must NOT contain ? or # query/fragment.');
}
if (/url\s*\(/i.test(pageHtml)) {
  fail('page/index.html inline CSS must NOT contain url() references.');
}

// 3. Verify page/boot.js never calls fetch() (connect-src 'none' on entry page) and reads window.magpie.service
const bootJs = readFileSync(resolve(root, 'page/boot.js'), 'utf8');
if (/\bfetch\s*\(/.test(bootJs)) {
  fail('page/boot.js must NOT call fetch() because entry page CSP sets connect-src none.');
}
if (!bootJs.includes('window.magpie?.service')) {
  fail('page/boot.js must read window.magpie?.service for Magpie Docker/Web proxy.');
}

// 4. Verify dist/ui/index.html and built assets contain zero ../ traversal or root /api/ or /assets/ references
const uiDir = resolve(root, 'dist/ui');
if (!existsSync(join(uiDir, 'index.html'))) {
  fail('dist/ui/index.html missing. Run npm run build first.');
} else {
  const uiHtml = readFileSync(join(uiDir, 'index.html'), 'utf8');
  if (/(?:src|href)\s*=\s*["']\/(?!\/)/i.test(uiHtml)) {
    fail('dist/ui/index.html contains root-absolute / asset path (breaks /_magpie/service/ subpath proxy).');
  }
  if (/(?:src|href)\s*=\s*["']\.\.\//i.test(uiHtml)) {
    fail('dist/ui/index.html contains ../ traversal path (breaks /_magpie/service/ subpath proxy).');
  }

  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (name.endsWith('.js') || name.endsWith('.mjs')) {
        const text = readFileSync(full, 'utf8');
        if (/['"]\.\.\/lib\//.test(text)) {
          fail(`${full} contains ../lib/ import that escapes _magpie/service/ prefix!`);
        }
        if (/fetch\(\s*['"]\/api\//.test(text)) {
          fail(`${full} contains root-absolute fetch("/api/...") instead of "./api/...".`);
        }
      }
    }
  };
  walk(uiDir);
}

// 5. Verify server CSP never emits root frame-ancestors
const serverSrc = readFileSync(resolve(root, 'src/service/server.ts'), 'utf8');
if (/frame-ancestors/i.test(serverSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''))) {
  fail('src/service/server.ts must NOT emit frame-ancestors on root HTML (breaks macOS/Linux Wails desktop).');
}

if (errors.length > 0) {
  console.error('DUAL-COMPAT STATIC AUDIT FAILED:');
  for (const e of errors) console.error('  -', e);
  process.exit(1);
}

console.log('DUAL-COMPAT STATIC AUDIT PASSED (manifest, page inlineability, ./ relative paths, CSP invariants).');
