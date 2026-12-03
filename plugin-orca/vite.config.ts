import { defineConfig } from 'vite';

/**
 * Сборка RSVP-редактора плагина: editor/main.tsx (+ React, remark, src/core
 * и src/web) → ОДИН ESM-бандл editor/dist/editor.js, который editor/index.html
 * грузит относительным <script type="module">. Orca не транспилирует его сам:
 * JSX-рантайм фрейма — наш, react из node_modules корня репозитория.
 *
 * dist не коммитится (gitignore); перед `orca plugin validate/dev load`
 * собрать: `npm --prefix plugin-orca run build` из корня репозитория.
 */
export default defineConfig({
  root: 'editor',
  base: './',
  // шрифты лежат рядом (editor/fonts) и грузятся кадром по относительному URL,
  // публичной директории у редактора нет
  publicDir: false,
  // The host generates its typecheck config on desktop. esbuild only needs JSX
  // settings when bundling the editor on a clean checkout or CI runner.
  esbuild: { jsx: 'automatic', tsconfigRaw: '{}' },
  // lib-режим vite не подставляет NODE_ENV сам (это делает только app-сборка),
  // а в Орка-кадре нет process — react/react-dom бандлы падали на
  // `process.env.NODE_ENV` (ReferenceError → чисто тёмный экран). Заменяем
  // статически на "production"; прочие `typeof process`-проверки безопасны
  // и без глобала, голых process.platform/nextTick в бандле нет.
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    license: { fileName: 'THIRD-PARTY-LICENSES.md' },
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    cssCodeSplit: false,
    lib: {
      entry: 'main.tsx',
      formats: ['es'],
      fileName: () => 'editor.js',
    },
  },
});
