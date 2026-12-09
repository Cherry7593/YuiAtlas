import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vite';

const outDir = fileURLToPath(new URL('../plugin/src/main/resources/web', import.meta.url));
const fzstdLicense = readFileSync(new URL('./node_modules/fzstd/LICENSE', import.meta.url), 'utf8').trim();
const banner = `/*! fzstd (MIT License) - https://github.com/101arrowz/fzstd\n${fzstdLicense}\n*/\n`;

/** Keeps the fzstd MIT notice in the stable JS entry and CSS (bundled output is minified). */
function licenseBanner(): Plugin {
  return {
    name: 'yuiatlas-license-banner',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk' && file.fileName === 'assets/app.js') {
          file.code = banner + file.code;
        } else if (file.type === 'asset' && file.fileName === 'assets/app.css') {
          file.source = banner + String(file.source);
        }
      }
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [licenseBanner()],
  worker: {
    format: 'es',
    rolldownOptions: {
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
      },
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    assetsDir: 'assets',
    cssCodeSplit: false,
    rolldownOptions: {
      output: {
        entryFileNames: 'assets/app.js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: (info) =>
          info.names.some((n) => n.endsWith('.css')) ? 'assets/app.css' : 'assets/[name]-[hash][extname]',
      },
    },
  },
  server: { proxy: { '/api': 'http://127.0.0.1:8765', '/ws': { target: 'ws://127.0.0.1:8765', ws: true } } },
});
