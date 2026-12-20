#!/usr/bin/env node
/**
 * Copy the Eureka media browser's prebuilt browser files into public/eureka/
 * so the app serves them as static assets (gitignored; run from postinstall).
 *
 * The picker (`@pantry-host/shared/components/MediaSourcePicker`) loads them
 * with a <script type="module"> and a <link>, so neither Rex's bundler nor
 * the legacy (Chromium 75) build ever sees Eureka's code. The layout is the
 * one the element expects under its `assets` base:
 *
 *   public/eureka/js/eureka-browser.js   the <eureka-browser> element
 *   public/eureka/js/eureka-worker.js    its worker, found next to the element
 *   public/eureka/js/eureka-filter.js    the filter chunk, loaded on demand
 *   public/eureka/css/eureka.css
 *   public/eureka/img/icons.svg
 *   public/eureka/i18n/{lang}.json
 *
 * Pass a target directory to copy somewhere else (the web tier's public/,
 * when it adopts the picker).
 */
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(process.argv[2] ?? path.join(here, '..', 'public', 'eureka'));

function packageDir(name) {
  try {
    return path.dirname(require.resolve(`${name}/package.json`));
  } catch {
    return null;
  }
}

const element = packageDir('@markuptips/eureka');
const css = packageDir('@markuptips/eureka-css');
const core = packageDir('@markuptips/eureka-core');
if (!element || !css || !core) {
  // Optional feature: a production install without devDependencies just
  // ships no picker assets, and the picker reports that it could not load.
  console.log('[eureka] packages not installed; skipping the media browser assets');
  process.exit(0);
}

const copies = [
  ...['eureka-browser.js', 'eureka-worker.js', 'eureka-filter.js'].map((f) => [path.join(element, 'dist', f), path.join('js', f)]),
  [path.join(css, 'dist', 'eureka.css'), path.join('css', 'eureka.css')],
  [path.join(css, 'assets', 'icons.svg'), path.join('img', 'icons.svg')],
  ...readdirSync(path.join(core, 'i18n'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => [path.join(core, 'i18n', f), path.join('i18n', f)]),
];

let copied = 0;
for (const [from, rel] of copies) {
  if (!existsSync(from)) {
    console.warn(`[eureka] missing ${from}`);
    continue;
  }
  const to = path.join(target, rel);
  mkdirSync(path.dirname(to), { recursive: true });
  cpSync(from, to);
  copied += 1;
}
console.log(`[eureka] copied ${copied} media browser files to ${path.relative(process.cwd(), target) || '.'}`);
