import { build } from 'esbuild';
import { resolve } from 'node:path';

const shared = {
  bundle: true,
  external: ['postgres', 'pdfjs-dist', 'pdfjs-dist/*'],
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  tsconfig: 'tsconfig.json',
  alias: {
    '@': resolve('src'),
  },
  logLevel: 'info',
};

await Promise.all([
  build({
    ...shared,
    entryPoints: {
      server: 'src/server.ts',
    },
    outdir: 'dist',
    outExtension: { '.js': '.mjs' },
  }),
  build({
    ...shared,
    entryPoints: {
      'daily-scheduler': 'scripts/workers/daily-scheduler.ts',
      'pdf-worker': 'scripts/workers/pdf-worker.ts',
      'blog-worker': 'scripts/workers/blog-worker.ts',
      'danmaku-worker': 'scripts/workers/danmaku-worker.ts',
      'pdf-retention': 'scripts/workers/pdf-retention.ts',
      'github-discovery': 'scripts/workers/github-discovery.ts',
      'github-star-sync': 'scripts/workers/github-star-sync.ts',
    },
    outdir: 'dist/workers',
    outExtension: { '.js': '.mjs' },
  }),
]);
