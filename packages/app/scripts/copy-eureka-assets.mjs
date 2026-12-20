#!/usr/bin/env node
/**
 * Copy the Eureka media browser's prebuilt browser files into public/eureka/
 * so the app serves them as static assets (gitignored; run from postinstall).
 *
 * The picker (`@pantry-host/shared/components/MediaSourcePicker`) loads them
 * with a <script type="module"> and a <link>, so neither Rex's bundler nor
 * the legacy (Chromium 75) build ever sees Eureka's code. The files go in a
 * folder named for the Eureka version, in the layout the element expects
 * under its `assets` base, and version.json beside it names that folder:
 *
 *   public/eureka/version.json                     { "version": "…" }
 *   public/eureka/{version}/js/eureka-browser.js   the <eureka-browser> element
 *   public/eureka/{version}/js/eureka-worker.js    its worker, found next to the element
 *   public/eureka/{version}/js/eureka-filter.js    the filter chunk, loaded on demand
 *   public/eureka/{version}/css/eureka.css
 *   public/eureka/{version}/img/icons.svg
 *   public/eureka/{version}/i18n/{lang}.json
 *
 * The version is in the address so that a browser (or the service worker)
 * holding an older copy cannot serve it after the pin moves: the picker reads
 * version.json fresh, and every other address is new. Folders of other
 * versions, and the unversioned layout this script used to write, are removed.
 *
 * Pass a target directory to copy somewhere else (the web tier's public/,
 * when it adopts the picker).
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

const { version } = JSON.parse(readFileSync(path.join(element, 'package.json'), 'utf8'));
// The version becomes a folder name and part of an address.
if (typeof version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)) {
  console.warn(`[eureka] unexpected version ${JSON.stringify(version)}; skipping the media browser assets`);
  process.exit(0);
}
const versioned = path.join(target, version);

const copies = [
  ...['eureka-browser.js', 'eureka-worker.js', 'eureka-filter.js'].map((f) => [path.join(element, 'dist', f), path.join('js', f)]),
  [path.join(css, 'dist', 'eureka.css'), path.join('css', 'eureka.css')],
  [path.join(css, 'assets', 'icons.svg'), path.join('img', 'icons.svg')],
  ...readdirSync(path.join(core, 'i18n'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => [path.join(core, 'i18n', f), path.join('i18n', f)]),
];

// Start this version's folder clean, and take away what an earlier run left:
// other versions' folders and the unversioned js/ css/ img/ i18n/. Nothing
// else in the target is touched, since it may be a directory someone passed.
const STALE = /^(?:js|css|img|i18n|\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?)$/;
rmSync(versioned, { recursive: true, force: true });
if (existsSync(target)) {
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== version && STALE.test(entry.name)) {
      rmSync(path.join(target, entry.name), { recursive: true, force: true });
    }
  }
}

let copied = 0;
for (const [from, rel] of copies) {
  if (!existsSync(from)) {
    console.warn(`[eureka] missing ${from}`);
    continue;
  }
  const to = path.join(versioned, rel);
  mkdirSync(path.dirname(to), { recursive: true });
  cpSync(from, to);
  copied += 1;
}
// Written last, so it never names a folder that is not there yet.
writeFileSync(path.join(target, 'version.json'), `${JSON.stringify({ version })}\n`);
console.log(`[eureka] copied ${copied} media browser files to ${path.relative(process.cwd(), versioned) || '.'}`);
