import type { NextConfig } from 'next';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const withBundleAnalyzer = require('@next/bundle-analyzer')({
  enabled: process.env.ANALYZE === 'true',
});

const isDev = process.env.NODE_ENV === 'development';
const configDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Emit a `.map` beside every browser chunk — for the build the perf suite
 * measures, never for a shipped image.
 *
 * The suite's attribution (`e2e/perf/fixtures/sourcemap.ts`) turns a slow
 * frame's `chunk.js @ offset` into a source file and line by fetching the map
 * served next to the chunk. Without maps every slow frame reads
 * `(anonymous) b895d1f2-….js @ ?`, which is where the first full run stopped
 * (agent_docs/ui-performance-roadmap.md, "Instrument gaps").
 *
 * Opt-in because the maps are the app's source: served from a production
 * deployment they would publish it, and they roughly double the export's size.
 * `e2e/scripts/run-perf.sh` sets it; the Dockerfile passes it through as a
 * build arg that defaults to off.
 */
const browserSourceMaps = process.env.NEUTRINO_BROWSER_SOURCEMAPS === '1';

/**
 * The ceiling on a request body passing through the dev `/api/*` proxy below.
 *
 * `next dev` clones the body of an externally-rewritten request through a
 * stream capped at `experimental.middlewareClientMaxBodySize`, which defaults
 * to 10 MB — and past that it *truncates* the clone rather than rejecting the
 * request. The Rust server then reaches EOF before the closing multipart
 * boundary and fails the upload with "Upload interrupted", which is issue
 * #102: in dev, every Drive upload over 10 MB dies, and a Google Takeout
 * import (all photos and videos) dies almost immediately.
 *
 * This is not where the real upload limit lives. Production is
 * `output: 'export'` — static files served by the Rust binary, with no Node
 * process anywhere near an upload — so nothing here applies to a deployed
 * instance; `MAX_UPLOAD_BYTES` on the server is the limit that counts. This
 * only needs to stop being the bottleneck in dev.
 *
 * Deliberately not enormous: the clone pushes into `PassThrough` streams in
 * flowing mode without honouring backpressure, so a value far above anything
 * a developer would actually upload buys nothing but unbounded heap growth if
 * the server ever drains slower than the browser sends.
 */
const DEV_PROXY_MAX_BODY_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * What the UI shows as "the version you are running" — see `src/lib/version.ts`.
 *
 * The numbers come from `web/version.txt` (`version=` / `commit=`), which the
 * Dockerfile's web stage generates per image — see `scripts/write-version.mjs`.
 * That file is deliberately not in the repo, so a build outside a container
 * falls back to no version and whatever commit git will name.
 *
 * Inlined here rather than read at runtime because a production build is
 * `output: 'export'`: there is no server process left to hold `process.env`.
 * Both values are best-effort — an unstamped build reports no version rather
 * than failing.
 */
const VERSION_FILE = path.resolve(configDir, '../../version.txt');

/**
 * Present only in an image build, where `scripts/write-version.mjs` wrote it
 * from the Dockerfile's build args. Absent everywhere else.
 */
function readVersionFile(): { version: string; commit: string } | null {
  let text: string;
  try {
    text = readFileSync(VERSION_FILE, 'utf8');
  } catch {
    return null;
  }
  const field = (key: string): string =>
    new RegExp(`^${key}=(.*)$`, 'm').exec(text)?.[1].trim() ?? '';
  return { version: field('version'), commit: field('commit') };
}

/**
 * A local build has no version — it is not a release and should not claim to
 * be one — but the commit is worth having and is one cheap command away, so
 * a dev build still identifies itself in the UI by what it was built from.
 */
function commitFromGit(): string {
  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: configDir,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    return '';
  }
}

const { version: appVersion, commit: buildCommit } =
  readVersionFile() ?? { version: '', commit: commitFromGit() };

const libsodiumWrappersCjs = path.resolve(
  configDir,
  '../../packages/e2e-crypto/node_modules/libsodium-wrappers/dist/modules/libsodium-wrappers.js',
);

const nextConfig: NextConfig = {
  outputFileTracingRoot: path.resolve(configDir, '../..'),
  env: {
    NEXT_PUBLIC_APP_VERSION: appVersion,
    NEXT_PUBLIC_BUILD_ID: buildCommit,
  },
  output: isDev ? undefined : 'export',
  productionBrowserSourceMaps: browserSourceMaps,
  ...(isDev && {
    async rewrites() {
      return [
        {
          source: '/api/:path*',
          destination: 'http://localhost:8080/api/:path*',
        },
      ];
    },
  }),
  trailingSlash: true,
  skipTrailingSlashRedirect: true,
  transpilePackages: [
    '@neutrino/ui',
    '@neutrino/layout',
    '@neutrino/auth',
    '@neutrino/tokens',
    '@neutrino/api-core',
    '@neutrino/api-admin',
    '@neutrino/api-calendar',
    '@neutrino/api-drive',
    '@neutrino/api-docs',
    '@neutrino/api-links',
    '@neutrino/api-sheets',
    '@neutrino/api-slides',
    '@neutrino/api-photos',
    '@neutrino/api-diagrams',
    '@neutrino/api-drawing',
    '@neutrino/api-lists',
    '@neutrino/atlas',
    '@neutrino/hooks',
    '@neutrino/offline',
    '@neutrino/utils',
    '@neutrino/e2e-crypto',
    '@neutrino/sheet-embed',
  ],
  webpack(config, { isServer }) {
    // `@neutrino/preferences` (its registry is ~10 KB of JSON) and TanStack Query are used by
    // the app shell and by most pages. The app router makes layouts and pages separate entries,
    // and splitChunks was copying each into two chunks on the same page whenever the sets of
    // pages sharing them differed, so one new consumer could add ~20 KB to unrelated routes.
    // One named chunk each holds them once; every signed-in route already loads both.
    if (!isServer && config.optimization?.splitChunks) {
      const split = config.optimization.splitChunks;
      split.cacheGroups = {
        ...(split.cacheGroups ?? {}),
        neutrinoPreferences: {
          test: /[\\/]packages[\\/]preferences[\\/]/,
          name: 'neutrino-preferences',
          chunks: 'all',
          priority: 40,
          enforce: true,
        },
        tanstackQuery: {
          test: /[\\/]node_modules[\\/](\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?@tanstack[\\/](query-core|react-query)[\\/]/,
          name: 'tanstack-query',
          chunks: 'all',
          priority: 40,
          enforce: true,
        },
      };
    }

    // libsodium-wrappers@0.7.16 has a broken ESM entry that imports
    // ./libsodium.mjs from the wrappers package instead of the libsodium package.
    // Point webpack at the CommonJS build until that upstream packaging issue is fixed.
    config.resolve.alias = {
      ...(config.resolve.alias ?? {}),
      'libsodium-wrappers$': libsodiumWrappersCjs,
      // The build with TensorFlow.js inside. By another name because the package's own types declare
      // WebGPU's over the browser's for the whole app; `lib/people/face-api.d.ts` has what is used.
      'face-api$': path.resolve(configDir, 'node_modules/@vladmandic/face-api/dist/face-api.esm.js'),
    };

    // Keep .mjs files in node_modules loadable as regular JS modules.
    config.module.rules.push({
      test: /\.mjs$/,
      include: /node_modules/,
      type: 'javascript/auto',
    });
    return config;
  },
  serverExternalPackages: ['libsodium-wrappers'],
  experimental: {
    // Import only the components a page uses from these barrels, not every module they
    // re-export: without it each route pulled in the whole of `@neutrino/ui` (and with it
    // framer-motion), sign-in included. The barrels are pure re-exports, which this needs.
    optimizePackageImports: ['@neutrino/ui', '@neutrino/layout'],
    // `app/global-not-found.tsx` is the 404 page with its own document, so it is not rendered
    // inside (and does not ship the scripts of) one of the three root layouts.
    globalNotFound: true,

    // Only meaningful alongside the dev rewrite above — see
    // DEV_PROXY_MAX_BODY_BYTES. Kept in this block rather than in the `isDev`
    // spread because a later literal key would override the spread wholesale.
    ...(isDev && { middlewareClientMaxBodySize: DEV_PROXY_MAX_BODY_BYTES }),
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**',
      },
    ],
    unoptimized: true,
  },
};

export default withBundleAnalyzer(nextConfig);
