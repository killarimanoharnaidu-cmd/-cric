import { build } from 'esbuild';
import fs from 'fs';
import path from 'path';

const rootDir = process.cwd();

await Promise.all([
  build({
    entryPoints: [path.resolve(rootDir, 'src/firebase-client-entry.ts')],
    bundle: true,
    format: 'esm',
    minify: true,
    outfile: path.resolve(rootDir, 'frontend/assets/js/firebase-client.js'),
    platform: 'browser',
    target: ['es2022'],
  }),
  build({
    entryPoints: [path.resolve(rootDir, 'src/hls-vendor-entry.ts')],
    bundle: true,
    format: 'esm',
    minify: true,
    outfile: path.resolve(rootDir, 'frontend/assets/js/hls-vendor.js'),
    platform: 'browser',
    target: ['es2022'],
  }),
]);

const distDir = path.resolve(rootDir, 'dist');
if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}
fs.cpSync(path.resolve(rootDir, 'frontend'), path.resolve(distDir, 'frontend'), {
  recursive: true,
  force: true,
});

console.log('Built Firebase & HLS client bundles and copied static HTML5 frontend to dist/.');
