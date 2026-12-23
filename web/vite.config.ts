import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/** Tells the service worker which files make up this build, so it works offline after one visit. */
const precache = (): Plugin => ({
  name: 'precache',
  apply: 'build',
  closeBundle() {
    const files = readdirSync('dist/assets').filter((f) => !/greek|cyrillic/.test(f)).map((f) => `assets/${f}`);
    const version = createHash('sha256').update(files.join()).digest('hex').slice(0, 10);
    const sw = readFileSync('public/sw.js', 'utf8').replace("'dev'", `'${version}'`).replace('/* build files */', files.map((f) => `'${f}'`).join(', '));
    writeFileSync('dist/sw.js', sw);
  },
});

// Relative paths, so the build works from any folder, such as GitHub Pages.
export default defineConfig({
  base: './',
  plugins: [precache()],
  worker: { format: 'es' },
  build: { target: 'es2023', chunkSizeWarningLimit: 1200 },
  preview: { allowedHosts: ['.ts.net'] },
});
