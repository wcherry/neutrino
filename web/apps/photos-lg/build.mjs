// Bundles the app and its background service into dist/; with --package, into an .ipk as well.
//
// Plain scripts rather than a dev-server framework: the TV loads the page from a file, where module
// scripts and code splitting are blocked, and the service runs on the TV's own Node.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)), at = (...p) => join(here, ...p);
const { version } = JSON.parse(readFileSync(at('package.json'), 'utf8'));
const ID = 'com.neutrino.photos.lg', SERVICE = `${ID}.service`;
// libsodium-wrappers' ESM entry imports a file it does not ship; use its CommonJS build, as the web app does.
const fromCrypto = createRequire(at('../../packages/e2e-crypto/package.json'));
const alias = { 'libsodium-wrappers': fromCrypto.resolve('libsodium-wrappers') };

rmSync(at('dist'), { recursive: true, force: true });
mkdirSync(at('dist/service'), { recursive: true });
cpSync(at('public'), at('dist/app'), { recursive: true });
// Read by the page only when there is a HEIC to convert. Kept as its own file, unmodified: it is LGPL.
cpSync(at('node_modules/heic-to/dist/iife/heic-to.js'), at('dist/app/heic.js'), { dereference: true });

await build({
  entryPoints: { app: at('src/main.tsx') }, outdir: at('dist/app'), bundle: true, minify: true, format: 'iife', jsx: 'automatic',
  target: 'chrome108', alias, logLevel: 'warning', logOverride: { 'direct-eval': 'silent' }, define: { 'process.env.NODE_ENV': '"production"', __VERSION__: JSON.stringify(version) },
});
await build({
  entryPoints: { service: at('src/service/main.ts') }, outdir: at('dist/service'), bundle: true, platform: 'node', format: 'cjs',
  target: 'node16', external: ['webos-service'], logLevel: 'warning',
});

const json = (file, value) => writeFileSync(at('dist', file), JSON.stringify(value, null, 2));
json('app/appinfo.json', {
  id: ID, version, vendor: 'Neutrino', type: 'web', main: 'index.html', title: 'Neutrino Photos', icon: 'icon80.png', largeIcon: 'icon130.png',
  resolution: '1920x1080', disableBackHistoryAPI: true, screenSaverProperties: { preferredType: 3 }, useGalleryMode: true,
});
json('service/package.json', { name: SERVICE, version, main: 'service.js' });
json('service/services.json', { id: SERVICE, description: 'Neutrino Photos', services: [{ name: SERVICE, description: 'Neutrino Photos' }] });

if (process.argv.includes('--package')) {
  // LG's CLI is large and used by nothing else here, so it is not a workspace dependency: name one with ARES_PACKAGE.
  const ares = process.env.ARES_PACKAGE, args = ['--no-minify', '--outdir', at('dist'), at('dist/app'), at('dist/service')];
  if (ares) execFileSync(ares, args, { stdio: 'inherit' });
  else execFileSync('npx', ['--yes', '--package=@webos-tools/cli@3.2.6', 'ares-package', ...args], { stdio: 'inherit' });
}
