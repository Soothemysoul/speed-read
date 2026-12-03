/**
 * Entry-модуль бандла editor/dist/editor.js (пишется в index.html как
 * <script type="module" src="./dist/editor.js">). Orca НЕ транспилирует его —
 * это собранный vite ES-модуль; React- JSX в фрейм привозим своим рантаймом.
 *
 * Порядок старта (plugin-authoring «Custom editors»): session() резолвится,
 * когда theme/locale и первый документ уже в кадре — рендерить начинаем из неё.
 */
import { createRoot } from 'react-dom/client';
import { openDocument } from './doc';
import { applyPalette, type PaletteKey } from '../../src/web/theme';
import { SETTINGS_KEY } from '../../src/web/store';
import App from './App';

/**
 * Тема Орки как СТАРТОВАЯ палитра: тёмная — A, светлая — «бумага» C.
 * Как только пользователь выбрал палитру в панели настроек (sr.settings.*
 * записан — store общий с SPA), тема его выбор больше не перебивает:
 * палитру ведёт Chrome.tsx через settings.palette.
 */
const ambientOf = (scheme: 'light' | 'dark'): PaletteKey => (scheme === 'light' ? 'C' : 'A');

function hasUserSettings(): boolean {
  try {
    return globalThis.localStorage?.getItem(SETTINGS_KEY) != null;
  } catch {
    return true; // хранилище недоступно — с Chrome за палитру не спорим
  }
}

async function start(): Promise<void> {
  const doc = await openDocument();
  // shell уже повесил light/dark класс на <html> до нашего скрипта
  const ambientPalette = hasUserSettings()
    ? undefined
    : ambientOf(document.documentElement.classList.contains('light') ? 'light' : 'dark');
  if (ambientPalette !== undefined) applyPalette(ambientPalette);

  // дальше — событие theme (меняем только пока своей палитры не выбрано)
  globalThis.orca.on('theme', ({ colorScheme }) => {
    if (hasUserSettings()) return;
    applyPalette(ambientOf(colorScheme));
  });

  const root = createRoot(document.getElementById('root') as HTMLElement);
  const render = (md: string): void => {
    root.render(<App md={md} ambientPalette={ambientPalette} />);
  };
  render(doc.value);
  // внешняя правка файла (агент/Source-вкладка) — пересобрать программу;
  // App остаётся тем же элементом, useReader сохранит позицию через seedRef.
  doc.onReplace((md) => render(md));
}

start().catch((error: unknown) => {
  const el = document.getElementById('root');
  if (el) el.textContent = `Скорочтение: ${error instanceof Error ? error.message : String(error)}`;
  throw error; // в orca plugin logs как [frame] ошибка
});
