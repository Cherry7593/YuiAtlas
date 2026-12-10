import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vite';

const outDir = fileURLToPath(new URL('../plugin/src/main/resources/web', import.meta.url));
const fzstdLicense = readFileSync(new URL('./node_modules/fzstd/LICENSE', import.meta.url), 'utf8').trim();
const banner = `/*! fzstd (MIT License) - https://github.com/101arrowz/fzstd\n${fzstdLicense}\n*/\n`;

/** Keeps the fzstd MIT notice in the hashed JS entry and CSS (bundled output is minified). */
function licenseBanner(): Plugin {
  return {
    name: 'yuiatlas-license-banner',
    apply: 'build',
    enforce: 'pre',
    transform(source, id) {
      if (id.endsWith('.css')) return banner + source;
    },
    augmentChunkHash: () => banner,
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk' && file.isEntry) file.code = banner + file.code;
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
        banner,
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
        entryFileNames: 'assets/app-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: (info) =>
          info.names.some((n) => n.endsWith('.css')) ? 'assets/app-[hash].css' : 'assets/[name]-[hash][extname]',
      },
    },
  },
  server: { proxy: { '/api': 'http://127.0.0.1:8765', '/ws': { target: 'ws://127.0.0.1:8765', ws: true } } },
});
