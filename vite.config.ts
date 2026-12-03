import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readState, resolveHome } from './src/server/daemon.ts';

/**
 * Конфигурация web-слоя speed-read (spec §2, plan 2 task 6).
 *
 * Здесь же живёт конфиг vitest (vitest.config.ts удалён — vitest подхватывает
 * vite.config.ts): два проекта, «node» (core/server/cli) и «web» (jsdom),
 * чтобы браузерные тесты src/web не тянули DOM в серверные и наоборот.
 */

/**
 * Порт демона для dev-прокси: SPEEDREAD_DEV_PORT (например, stdout спавна),
 * иначе порт из server.json в resolveHome() — боевой демон CLI. Нулевой/битый
 * env молча пропускаем; если state-файла нет — заглушка :1 (ECONNREFUSED в
 * логе vite честнее молчаливого 404 от vite).
 */
function apiPort(): number {
  const fromEnv = Number(process.env.SPEEDREAD_DEV_PORT);
  if (Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536) return fromEnv;
  return readState(resolveHome())?.port ?? 1;
}

export default defineConfig({
  plugins: [react()],
  // Plan 3 task 1 (spec §10): woff2 живут в src/web/public/fonts — vite копирует
  // publicDir в outDir as-is, т.е. dist/web/fonts/*.woff2 (демон раздаёт эти
  // пути, CSP font-src 'self'). По умолчанию publicDir — <root>/public, поэтому
  // указываем явно: web-ассеты держим рядом с web-кодом.
  publicDir: 'src/web/public',
  server: {
    proxy: {
      // changeOrigin — ОБЯЗАТЕЛЬНО: демон сверяет Host с фактическим портом
      // (I-1, DNS-rebinding), а без этой опции vite проксирует исходный
      // Host: localhost:5173 и каждый /api из dev-режима получал бы 403.
      '/api': { target: `http://127.0.0.1:${apiPort()}`, changeOrigin: true },
      '/health': { target: `http://127.0.0.1:${apiPort()}`, changeOrigin: true },
    },
  },
  build: {
    license: { fileName: 'THIRD-PARTY-LICENSES.md' },
    // Демоном раздаётся как webRoot=dist/web (resolveWebRoot); см. task 13.
    outDir: 'dist/web',
    // Polish task 11: раньше здесь жил emptyOutDir:false — не опция комфорта, а
    // условие работоспособности CLI: общий модуль лежал в src/web, tsc-нога
    // эмитила dist/web/routes.js, и vite стирать её артефакты было нельзя.
    // Теперь контракт перенесён в src/shared (эмитится dist/shared/routes.js,
    // вне outDir), так что vite ЧИСТИТ dist/web на каждой сборке — это и есть
    // рабочее значение по умолчанию, опция убрана. Гарант когерентности dist —
    // test/e2e/build-smoke.test.ts (включая замок «CLI живёт без dist/web»).
  },
  test: {
    // Серверные тесты спавнят демон и ждут порт / graceful stop / IPC: внутренние
    // бюджеты daemon.test.ts — 15 с на старт и 8 с на стоп, поэтому дефолтный
    // лимит vitest (5 с) вешал бы тест как «timed out», не доходя до его же
    // содержательной ошибки. См. review I-4.
    testTimeout: 25_000,
    projects: [
      {
        extends: true,
        // test/e2e — смоки на реальном dist/ (task 13): node-env, без браузера.
        test: { name: 'node', include: ['src/**/*.test.ts', 'test/e2e/**/*.test.ts'], exclude: ['src/web/**'] },
      },
      {
        extends: true,
        test: { name: 'web', environment: 'jsdom', include: ['src/web/**/*.test.{ts,tsx}'] },
      },
    ],
  },
});
