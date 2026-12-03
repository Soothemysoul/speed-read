// jsdom-регресс СОБРАННОГО бандла RSVP-редактора (plugin-orca/editor/dist/editor.js).
// Прогон: npm --prefix plugin-orca run build && node plugin-orca/editor/editor.dom.regress.mjs
// (из корня репозитория; jsdom резолвится из корневых node_modules).
//
// Регресс паритета редактора с SPA: хром рисуется НАСТОЯЩИМИ Chrome.tsx/Stage.tsx
// из бандла, поэтому проверяем контракт их testid-ов + редакторские надстройки:
//  1. стабильный бокс сцены (находки живой приёмки 2026-11-12): рельсы/фит
//     считают геометрию от контейнера (width:100%), а не от слова;
//  2. полный хром: header (имя из первого H1 + «§ N/M»), секция, трек прогресса,
//     footer с SVG-иконками (play/restart/next/±wpm/⚙), wpm-бейдж;
//  3. управление: Space (глобальный хоткей, bubble-фаза), клик по play-toggle,
//     ←/→ шаги; панель настроек: ⚙ открывает, Space при открытой панели МОЛЧИТ
//     (гард settingsPanelOpen), Esc закрывает;
//  4. палитра из панели: клик чипа B красит <html> токенами B (applyPalette) и
//     пишет sr.settings.* в localStorage (store общий с SPA);
//  5. редакторские отличия/паритет 2026-11-13: колонка min(100%,var(--appw,900px))
//     (тот же механизм panelWidth, что в SPA; --appw инлайнит реюзнутый Chrome),
//     uiScale → inline zoom на корне, пресеты (apply → stageHeight/zoom/--appw),
//     «театр» живёт как в SPA (playing-класс на корне Chrome), высота сцены —
//     settings.stageHeight (190);
//  6. полка «Контент/Главы/Ссылки» (реюзнутый Drawers.tsx): табы под футером,
//     unread-бейдж после прохода таблицы, drawer с content-item и link-row;
//     «Ссылки» — redizайн 2026-11-15: одна flex-строка (иконка/анкор/url-хвост),
//     клик по ссылке = embedded-copy (clipboard mock) + тост «скопировано»,
//     без <a target> и без навигации;
//     «Главы» (приёмка 2026-11-14 B): клик по строке = seek на первое слово +
//     пауза, ✓/▶ подсветка, пустая глава — no-op; открытая полка переживает
//     remount Session (приёмка C); CSS/DOM-пины drawer-as-fixed-sheet
//     (fix-приёмка 2026-11-15 v4: portal в body, fixed от низа карточки
//     [+6px, инлайн top из measure()] до низа вьюпорта; page-scroll запрещён).
//
// Макетных измерений у jsdom нет (offsetWidth ≡ 0), поэтому инвариант «бокс
// сцены не меняет ширину от слова» проверяется на уровне вычисленного CSS:
// ширина .stage — 100% контейнера (стабильный источник), а НЕ auto/max-content;
// замер повторяется на коротком и длинном словах — значения обязаны совпасть.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const require = createRequire(new URL('../../package.json', here));
const { JSDOM } = require('jsdom');

const BUNDLE = new URL('./dist/editor.js', here);
const EDITOR_CSS = readFileSync(new URL('./editor.css', here), 'utf8');

// «за» — короткое, «береговосчитывающегоParоv» — длинное: ровно та пара, на
// которой на приёмке рельсы разъезжались. Таблица между ними — источник
// staticPass (unread-бейдж полки), ссылка — program.references (таб «Ссылки»).
const MD = `# Берега

## 1. Раз
за

| a | b |
| - | - |
| 1 | 2 |

береговосчитывающегоParоv его [справка](https://example.org/spr)
`;

const dom = new JSDOM(
  `<!doctype html><html><body><div id="root"></div></body></html>`,
  { url: 'https://local.test/', pretendToBeVisual: true },
);
const w = dom.window;
const define = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
define('window', w);
define('document', w.document);
define('navigator', w.navigator);
define('location', w.location);
// embedded-safe open (живая приёмка 2026-11-15): в jsdom нет navigator.clipboard —
// мокаем с записью: клик по ссылке в редакторском кадре = копирование url, НЕ навигация.
const copies = [];
Object.defineProperty(w.navigator, 'clipboard', {
  configurable: true,
  value: { writeText: async (t) => { copies.push(String(t)); } },
});
let windowOpens = 0;
w.open = () => { windowOpens += 1; return null; };
for (const k of ['HTMLElement', 'HTMLDivElement', 'KeyboardEvent', 'Event', 'MessageChannel',
  'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver',
  'Node', 'Element', 'CustomEvent', 'localStorage']) {
  if (k in w) define(k, w[k]);
}
if (!globalThis.matchMedia) {
  define('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
}
// Пресет в seed-хранилище (тест «применить пресет → stageHeight меняется» ниже):
// остальные поля — битые/отсутствующие → loadSettings клампит в дефолты
// (theater true, stageHeight 190, uiScale 1, panelWidth 900).
w.localStorage.setItem(
  'sr.settings',
  JSON.stringify({ presets: [{ name: 'Широкий', uiScale: 1.2, stageHeight: 300, panelWidth: 1100 }] }),
);
// editor.css кадр грузит <link>'ом; jsdom без resources:usable его бы не
// прочитал — кладём тем же текстом в <style> (каскад и селекторы те же:
// <style> Chrome инжектится позже, его переигрывают только более
// специфичные селекторы editor.css — ровно как в живом кадре).
const style = w.document.createElement('style');
style.textContent = EDITOR_CSS;
w.document.head.appendChild(style);

let replaceDocument;
globalThis.orca = {
  document: {
    session: async () => ({ value: MD, onReplace: (handler) => { replaceDocument = handler; }, applyEdit: () => {} }),
  },
  on: () => () => {},
};

const errors = [];
w.addEventListener('error', (ev) => errors.push(String(ev.error ?? ev.message)));
process.on('unhandledRejection', (err) => errors.push(`unhandledRejection: ${err}`));

// в Орка-кадре process нет — убираем на время импорта (регресс blank-screen)
const nodeProcess = globalThis.process;
// React registers the editor's hotkeys in a passive effect after mounting.
// The first keypress must wait for this separately scheduled task on slow CI.
const keyboardReady = Promise.withResolvers();
const addListener = w.addEventListener;
w.addEventListener = function (type, ...args) {
  addListener.call(this, type, ...args);
  if (type === 'keydown') keyboardReady.resolve();
};
const readyTimeout = setTimeout(() => keyboardReady.reject(new Error('Editor keyboard handler did not mount')), 10_000);
delete globalThis.process;
try {
  await import(BUNDLE.href);
  await keyboardReady.promise;
} finally {
  globalThis.process = nodeProcess;
  clearTimeout(readyTimeout);
  w.addEventListener = addListener;
}

const d = w.document;
const $ = (sel) => d.querySelector(sel);
const byTestId = (id) => $(`[data-testid="${id}"]`);
const css = (sel, prop) => {
  const el = $(sel);
  if (!el) throw new Error(`нет элемента ${sel}`);
  return w.getComputedStyle(el)[prop];
};
const fail = (msg) => {
  console.error('FAIL:', msg, '\nerrors:', errors);
  process.exit(1);
};
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const click = (el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const key = (k) => w.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true }));

if (errors.length) fail('ошибки при загрузке бандла: ' + errors.join('; '));

// ── 2. полный хром Chrome.tsx присутствует ──────────────────────────────────
// let (не const): «Home» в §6b пересоздаёт Session (key) и весь DOM карточки —
// ссылки перечитываются после remount, дальше по скрипту живут свежие узлы.
let root = byTestId('chrome');
if (!root) fail('нет Chrome-хрома ([data-testid="chrome"]) — реюз не собрался?');
if (root.dataset.state !== 'idle') fail(`ожидание idle-состояния, получили: ${root.dataset.state}`);
if ($('#root .chrome .app') === null) fail('ничего не отрендерено внутри .app (тёмный экран)');

const title = byTestId('chrome-file')?.textContent?.trim();
if (title !== 'Берега') fail(`в header не имя документа (первый H1): "${title}"`);
if (!/^§ \d+\/\d+$/.test(byTestId('chrome-count')?.textContent?.trim() ?? '')) {
  fail('в header нет «§ N/M»: ' + byTestId('chrome-count')?.textContent);
}
if (!/\d+\s*WPM/.test(byTestId('wpm-badge')?.textContent ?? '')) fail('нет wpm-бейджа');
if (!byTestId('chrome-section')) fail('нет строки текущей секции (.sec)');
if (!byTestId('progress-track') || !byTestId('progress-bar')) fail('нет трека прогресса');

// footer-иконки: play/pause, restart, next, ±wpm, gear
for (const id of ['play-toggle', 'restart-section', 'next-section', 'wpm-down', 'wpm-up', 'settings-toggle']) {
  if (!byTestId(id)) fail(`в футере/хедере нет кнопки ${id}`);
}
if (!byTestId('icon-play')) fail('на паузе обязан быть SVG-глиф play (icon-play)');
// var()-фолбэки: обвязка читаема, даже если палитра не легла на <html>
const varRefs = EDITOR_CSS.match(/var\(--[a-z]+\)(?!\s*,)/g) ?? [];
if (varRefs.length) fail('var() без fallback в editor.css: ' + varRefs.join(', '));

// ── 5. редакторская колонка/масштабы: тот же механизм --appw, zoom, полка ────
const stage0 = $('.stage');
if (!stage0) fail('нет сцены .stage');
let stage = stage0; // перечитывается после remount в §6b (см. root)
if (stage.style.height !== '190px') fail(`высота сцены не 190px: ${stage.style.height}`);
// Колонка: редактор перебивает .chrome .app тем же механизмом, что SPA
// (min(100%,var(--appw,900px)) — не шире таба, сжимается от panelWidth).
// jsdom min()/var() не вычисляет, поэтому пинним текст CSS + inline-атрибуты.
if (!/\.chrome \.app \{ width: min\(100%, var\(--appw, 900px\)\); \}/.test(EDITOR_CSS)) {
  fail('editor.css: колонка сошла с механизма min(100%, var(--appw, 900px))');
}
if (root.style.getPropertyValue('--appw') !== '900px') {
  fail(`--appw не прокинут инлайном на корень Chrome: "${root.style.getPropertyValue('--appw')}"`);
}
if (root.style.zoom !== '1') fail(`uiScale не прокинут в inline zoom: "${root.style.zoom}"`);

// полка Drawers.tsx: табы присутствуют даже в idle («пустой» таб видим всегда)
if (!byTestId('section-tabs')) fail('нет полки section-tabs (реюз Drawers.tsx)');
if (!byTestId('tab-content') || !byTestId('tab-sections') || !byTestId('tab-links')) {
  fail('нет табов «Контент»/«Главы»/«Ссылки»');
}
// приёмка 2026-11-14 B: DOM-порядок табов — Контент | Главы | Ссылки
{
  const ids = [...byTestId('section-tabs').querySelectorAll('button')].map((b) => b.getAttribute('data-testid'));
  if (ids.join(',') !== 'tab-content,tab-sections,tab-links') fail('порядок табов поехал: ' + ids.join(','));
}
// полка ПОД футером плеера (как в SPA): DOM-порядок внутри .app
{
  const ftEl = $('#root .chrome .app > .ft');
  const tabsEl = byTestId('section-tabs');
  if (!ftEl || !tabsEl) fail('нет .ft или section-tabs для проверки порядка полки');
  else if (!(ftEl.compareDocumentPosition(tabsEl) & w.Node.DOCUMENT_POSITION_FOLLOWING)) {
    fail('полка табов стоит НЕ под футером плеера');
  }
}
if (root.classList.contains('theater')) fail('theater-класс висит уже в idle');

// ── 3. управление: Space/клик/wpm ───────────────────────────────────────────
key(' ');
await tick(60);
if (root.dataset.state !== 'playing') fail('Space не запустил игру: ' + root.dataset.state);
if (!byTestId('icon-pause')) fail('в игре обязан быть SVG-глиф pause');
// «театр» живёт (дефолт settings.theater=true): Chrome сам рулит playing-классом
if (!root.classList.contains('theater')) fail('в игре на корне Chrome нет theater-класса');

// ── theater-тонировка сегмент-панели режимов (находка живой приёмки 2026-11-13) ─
// В «театре» всё тонет, КРОМЕ верхней сегмент-панели «Как есть | ✨ Адаптировано»,
// которая обязана тонироваться ПОСЛОЙНО с .adapt-note (Chrome.tsx её не знает —
// ModeBar живёт в editor.css). Пин правил + DOM: без hover/focus-wake активная
// кнопка сегмента стала бы некликабельной невидимкой.
{
  const bar = $('.theater .mode-bar');
  if (!bar) fail('в playing+theater нет .mode-bar внутри .theater (слот headerNote)');
  // DOM-структура: панель — прямой ребёнок .app между .hd и .sec (слот headerNote)
  const hd = $('#root .chrome .app > .hd');
  const sec = byTestId('chrome-section');
  if (!hd || !sec || !bar.parentElement?.classList.contains('app')) {
    fail('.mode-bar стоит не прямым ребёнком .app (слот headerNote поехал)');
  }
  if (!(hd.compareDocumentPosition(bar) & w.Node.DOCUMENT_POSITION_FOLLOWING)) {
    fail('.mode-bar идёт не после .hd');
  }
  if (!(bar.compareDocumentPosition(sec) & w.Node.DOCUMENT_POSITION_FOLLOWING)) {
    fail('.mode-bar идёт не перед .sec');
  }
  // вычисленный стиль: панель тонет вместе с остальным хромом
  const barStyle = w.getComputedStyle(bar);
  if (parseFloat(barStyle.opacity) !== 0.32) {
    fail(`theater: .mode-bar не затемнён (opacity=${barStyle.opacity || '∅'})`);
  }
  if (!/saturate\(\.?0?\.4\)/.test(barStyle.filter)) {
    fail(`theater: .mode-bar без saturate(.4) (filter=${barStyle.filter || '∅'})`);
  }
  // пин CSS-правил в editor.css: dim / hover+wake / focus-within wake / reduced-motion
  for (const [re, what] of [
    [/\.theater \.mode-bar\s*\{[^}]*opacity:\s*\.32[^}]*filter:\s*saturate\(\.4\)[^}]*transition:\s*\.35s[^}]*\}/,
      'dim-правило .theater .mode-bar (opacity .32 / saturate .4 / .35s)'],
    [/\.theater \.mode-bar:hover[^{]*\{[^}]*opacity:\s*1[^}]*filter:\s*saturate\(1\)/,
      'hover-wake .theater .mode-bar'],
    [/\.theater \.mode-bar:focus-within[^{]*\{[^}]*opacity:\s*1[^}]*filter:\s*saturate\(1\)/,
      'focus-within-wake .theater .mode-bar (активная кнопка не невидимка)'],
    [/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.theater \.mode-bar[^{]*\{[^}]*transition:\s*none/,
      'reduced-motion: transition none для .theater .mode-bar'],
  ]) {
    if (!re.test(EDITOR_CSS)) fail('editor.css: нет правила — ' + what);
  }
}

key(' ');
await tick(60);
if (root.dataset.state !== 'paused') fail('Space не поставил на паузу: ' + root.dataset.state);
if (root.classList.contains('theater')) fail('theater-класс остался после паузы');

click(byTestId('play-toggle'));
await tick(60);
if (root.dataset.state !== 'playing') fail('клик play-toggle не запустил игру');
click(byTestId('play-toggle'));
await tick(60);

// ── 1. стабильный бокс сцены: ширина НЕ от слова (шаги ←/→ с клавиатуры) ────
const boxSamples = [];
const wordsSeen = () => boxSamples.map((s) => s.word).filter(Boolean);
const sample = () => {
  const word = [$('.wgrid .wb'), $('.wgrid .wo'), $('.wgrid .wa')].map((e) => e?.textContent ?? '').join('');
  boxSamples.push({ word, stageWidth: css('.stage', 'width'), guidePos: css('.guides', 'position'), railLeft: css('.rail.l', 'left') });
};
sample(); // idle/пауза
for (
  let i = 0;
  i < 12 && !(wordsSeen().some((t) => t.length <= 3) && wordsSeen().some((t) => t.length >= 8));
  i += 1
) {
  key('ArrowRight');
  await tick(60);
  sample();
}
const words = boxSamples.map((s) => s.word).filter(Boolean);
const short = words.find((t) => t.length <= 3);
const long = words.find((t) => t.length >= 8);
if (!short || !long) fail(`не пойманы короткое и длинное слова (были: ${JSON.stringify(words)})`);
const widths = new Set(boxSamples.map((s) => s.stageWidth));
if (widths.size !== 1) fail(`бокс сцены меняет ширину от слова: ${JSON.stringify(boxSamples)}`);
const [stageWidth] = [...widths];
if (stageWidth !== '100%') fail(`ширина .stage должна быть 100% контейнера, а не "${stageWidth}"`);
for (const s of boxSamples) {
  if (s.guidePos !== 'absolute' || s.railLeft !== '10%') {
    fail(`рельсы позиционированы не от бокса сцены: ${JSON.stringify(s)}`);
  }
}

// ── 6. полка «Контент/Ссылки» (реюз Drawers.tsx) ────────────────────────────
// шаги ←/→ прошли таблицу → staticPass → unread-бейдж на «Контенте»
{
  const badge = byTestId('tab-content-badge');
  if (!badge || badge.textContent.trim() !== '1') {
    fail(`нет unread-бейджа на табе «Контент» (статика пройдена): "${badge?.textContent ?? '∅'}"`);
  }
  click(byTestId('tab-content'));
  await tick(60);
  if (!byTestId('drawer-content')) fail('клик по «Контенту» не открыл drawer');
  if (!byTestId('content-item')) fail('в drawer «Контент» нет content-item (прошедшая таблица)');
  if (byTestId('tab-content-badge')) fail('открытие таба не обнулило unread-бейдж');
  click(byTestId('tab-content')); // повторный клик — закрыть
  await tick(60);
  if (byTestId('drawer-content')) fail('повторный клик по табу не закрыл drawer');
  // «Ссылки»: program.references
  const linksCount = byTestId('tab-links-count');
  if (!linksCount || linksCount.textContent.trim() === '0') {
    fail(`на табе «Ссылки» нет счётчика references: "${linksCount?.textContent ?? '∅'}"`);
  }
  click(byTestId('tab-links'));
  await tick(60);
  const linksDrawer = byTestId('drawer-links');
  if (!linksDrawer) fail('клик по «Ссылкам» не открыл drawer');
  const linkRow = linksDrawer.querySelector('[data-testid="link-row"]');
  if (!linkRow) fail('в drawer «Ссылки» нет link-row');
  // redizайн (живая приёмка 2026-11-15): ОДНА flex-строка = иконка kind + анкор + url-хвост
  if (!linkRow.querySelector('svg.lk-ico')) fail('на строке «Ссылок» нет иконки kind');
  if (linkRow.querySelector('.lk-url')?.textContent !== 'https://example.org/spr') {
    fail(`url-хвост строки неверный: "${linkRow.querySelector('.lk-url')?.textContent}"`);
  }
  // embedded-safe open: <a target>/window.open в изолированном кадре блокируется →
  // анкор здесь кнопка (не <a>), клик = копирование url в буфер + тост «скопировано»
  if (linksDrawer.querySelector('a[target]')) fail('в редакторском кадре ссылка осталась <a target> — навигацию блокирует фрейм');
  const anchor = linkRow.querySelector('[data-testid="link-anchor"]');
  if (!anchor || anchor.tagName !== 'BUTTON') fail(`анкор ссылки в кадре — не кнопка: ${anchor?.tagName ?? '∅'}`);
  const hrefBefore = w.location.href;
  click(anchor);
  await tick(80);
  if (!copies.includes('https://example.org/spr')) fail(`клик по ссылке не скопировал url в буфер: ${JSON.stringify(copies)}`);
  const copyToast = byTestId('copy-toast');
  if (!copyToast || !/скопировано/.test(copyToast.textContent ?? '')) {
    fail(`нет фидбека «скопировано» после клика по ссылке: "${copyToast?.textContent ?? '∅'}"`);
  }
  if (w.location.href !== hrefBefore || windowOpens !== 0) fail('клик по ссылке в embedded-кадре ушёл в навигацию');
  click(byTestId('tab-links'));
  await tick(60);
}

// ── 6b. таб «Главы» (приёмка 2026-11-14 B): список, переход seek, живучесть полки ──
{
  click(byTestId('tab-sections'));
  await tick(60);
  const drawer = byTestId('drawer-sections');
  if (!drawer) fail('клик «Главы» не открыл drawer');
  const rows = [...drawer.querySelectorAll('[data-testid="section-row"]')];
  if (rows.length !== 2) fail(`в drawer «Главы» ждём 2 секции («Берега» + «1. Раз»), получили ${rows.length}`);
  if (!/§ 2 — 1\. Раз/.test(rows[1].textContent ?? '')) fail('в строке нет заголовка главы: ' + rows[1].textContent);

  // переход по главе: seek на первое слово секции, ПАУЗА (jump сам не играет)
  click(rows[1]);
  await tick(60);
  if (root.dataset.state !== 'paused') fail(`после перехода по главе состояние ${root.dataset.state}, ждём paused`);
  const word = ['.wgrid .wb', '.wgrid .wo', '.wgrid .wa'].map((s) => $(s)?.textContent ?? '').join('');
  if (word !== 'за') fail(`переход не встал на первое слово главы («за»), показали: «${word}»`);
  if (byTestId('chrome-count').textContent.trim() !== '§ 2/2') fail('после jump не «§ 2/2»: ' + byTestId('chrome-count').textContent);
  {
    const active = [...drawer.querySelectorAll('[data-state="active"]')];
    if (active.length !== 1 || !/§ 2 — 1\. Раз/.test(active[0].textContent ?? '')) fail('нет подсветки активной главы');
    if (!active[0].querySelector('.mark')?.textContent.includes('▶')) fail('на активной главе нет ▶');
    const read = [...drawer.querySelectorAll('[data-state="read"]')];
    if (read.length !== 1 || !read[0].querySelector('.mark')?.textContent.includes('✓')) fail('пройденная глава не помечена ✓');
  }

  // пустая глава (§ 1 «Берега» без блоков) — no-op, без крэша: позиция не едет
  click(rows[0]);
  await tick(60);
  if (root.dataset.state !== 'paused') fail('jump в пустую главу сдвинул состояние: ' + root.dataset.state);
  if (byTestId('chrome-count').textContent.trim() !== '§ 2/2') fail('jump в пустую главу не должен менять позицию');

  // приёмка C: «в начало» (Home → run++, пересоздание Session) — открытая полка живёт
  key('Home');
  await tick(60);
  root = byTestId('chrome'); // remount: старый узел открепился, ссылки обновляем
  stage = $('.stage');
  if (!byTestId('drawer-sections')) fail('Home («в начало», remount Session) закрыл открытый drawer');
  {
    const states = [...byTestId('drawer-sections').querySelectorAll('.section-row')].map((r) => r.getAttribute('data-state'));
    if (states.some((s) => s !== 'todo')) fail('после remount позиции глав не сбросились: ' + states.join(','));
  }
  click(byTestId('tab-sections'));
  await tick(60);
  if (byTestId('drawer-sections')) fail('повторный клик по «Главам» не закрыл drawer');
}

// ── 6c. fix-приёмка 2026-11-15 v4/v5: drawer — fixed sheet ОТ ПОЛОСКИ ТАБОВ ДО НИЗА ВЬЮПОРТА (§6c) ──
// Требования владельца (окончательные): 1) страница не скроллится никогда;
// 2) сцена/карточка не двигаются при open/close/смене таба; 3) панель занимает
// ВСЁ оставшееся место: fixed от rect(.tabs).bottom + 6px (инлайн top из
// measure()) до низа вьюпорта (bottom:0), контент скроллится ВНУТРИ
// (overflow-y:auto). v5 (живая приёмка со скрин): клампа top ≤ vh−140 УБРАНА —
// на опущенной карточке она задирала панель ВЫШЕ низа табов и накрывала их
// (закрыть/переключить полку было нельзя); мало места — панель короче, резерв
// низа обеспечивает drag (см. §8c, shelfOpen).
// v3 attached-sheet (absolute top:100% ребёнком карточки) elongировал документ →
// прокрутка страницы (живая приёмка bebe9f5) — под анти-пинами. Portal в body —
// как панель настроек (51331f4): layout карточки от drawer не зависит вовсе.
// editor.css НЕ знает слот-правил drawer (рецидив ae6ef8e — под анти-пином) и
// не вешает overflow-y на .app; :has-якорь ec079cf отменён.
{
  const shelfCss = EDITOR_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [re, what] of [
    [/\.chrome \.app\{display:flex;flex-direction:column;max-height:calc\(100vh - var\(--chrome-min-offset,24px\)\)\}/,
      'карточка .app — flex-колонка с КАПОМ (не height!) на высоту кадра — защита кадра от переполнения'],
    [/\.chrome \.app > \*\{flex:0 0 auto\}/, 'ряды карточки не сжимаются'],
    // горизонтальный скролл документа (артефакт 4): кадр обязан жить в той же
    // модели box-sizing, что SPA (PAGE_SHELL_CSS) и prototype-v6: без border-box
    // 1px рамка .app поверх min(100%,--appw) вылезала за вьюпорт узкого таба.
    [/^\*\{box-sizing:border-box/m, 'глобальный *{box-sizing:border-box} (паритет с SPA-оболочкой)'],
  ]) {
    if (!re.test(shelfCss)) fail('editor.css: нет правила — ' + what);
  }
  // Анти-пин: overflow-y:auto на .app — карточка снова scroll-контейнер:
  // двойная полоса прокрутки, а page-scroll и так запрещён (html,body hidden, §7).
  if (/\.chrome \.app\{[^}]*overflow-y:\s*auto/.test(shelfCss)) {
    fail('editor.css: overflow-y:auto на .app вернулось — карточка снова scroll-контейнер, скролл живёт в drawer-панели');
  }
  // Анти-пин: ЛЮБОЕ знание editor.css о drawer — рецидив слот-механики
  // (ae6ef8e/c8fb5f7): высота карточки становилась функцией объёма табов.
  // В v4 drawer вообще вне DOM карточки (portal в body) — тем более нечего ему
  // живать в редакторской обвязке (все пины — в DRAWER_CSS бандла).
  if (/\.drawer/.test(shelfCss)) {
    fail('editor.css: снова есть правила про .drawer — drawer — fixed sheet из бандла (portal в body), слот-механика умерла');
  }
  if (/:has\(/.test(shelfCss)) fail('editor.css: :has продублирован в editor.css — якорь :has отменён (drawer вне DOM карточки, править justify-content не от чего)');
  if (/\.chrome\{[^}]*height:calc/.test(shelfCss)) {
    fail('editor.css: .chrome снова фиксированной высоты — база для height:100% карточки (рецидив 4859454)');
  }
  if (/\.app[^{]*\{[^}]*height:100%/.test(shelfCss)) fail('editor.css: height:100% на карточке — она превысит вьюпорт, сцена уедет за верх');
  if (/min-height:\s*min-content/.test(shelfCss)) fail('editor.css: min-height:min-content — карточке разрешено вылезать за вьюпорт');
  if (/flex:\s*1\s+1\s+auto/.test(shelfCss) || /flex-grow:\s*1/.test(shelfCss)) {
    fail('editor.css: ряды карточки растягиваются flex-grow — мёртвое пустое поле под контентом');
  }
  // Реюзнутый бандл (Chrome.tsx/Drawers.tsx): drawer — fixed sheet (position:fixed,
  // left/right/bottom:0, overflow-y:auto, БЕЗ absolute/top:100%/max-height — v3-рецидив);
  // .app — overflow:visible + position:relative (наследие v3, безвредно); скругление
  // 16px — на первого/последнего in-flow детей. :has-якорь (ec079cf) вычищен и отсюда.
  const bundleCss = [...d.querySelectorAll('style')].map((s) => s.textContent).join('');
  if (/:has\(/.test(bundleCss)) {
    fail('в бандле снова :has-якорь (ec079cf) — открытый drawer менял justify-content .chrome, сцена прыгала между «центр» и «верх»');
  }
  // Правила DRAWER_CSS — построчно; искать именно начало строки `.drawer{`
  // (иначе матчится «мёртвый» .theater .drawer{...} из CHROME_CSS).
  const drawerRule = bundleCss.split('\n').find((l) => l.startsWith('.drawer{')) ?? '';
  if (!drawerRule) fail('в бандле нет правила .drawer (DRAWER_CSS не инжектирован)');
  if (!/position:fixed/.test(drawerRule)) {
    fail('DRAWER_CSS: .drawer не fixed — рецидив v3 attached-sheet (absolute elongирует документ → page-scroll, живая приёмка bebe9f5)');
  }
  if (!/left:0/.test(drawerRule) || !/right:0/.test(drawerRule) || !/bottom:0/.test(drawerRule)) {
    fail('DRAWER_CSS: .drawer не растянут на всё оставшееся место (left/right/bottom:0 — от низа карточки до низа вьюпорта)');
  }
  if (!/overflow-y:auto/.test(drawerRule)) {
    fail('DRAWER_CSS: у .drawer нет overflow-y:auto — контент обязан скроллиться ВНУТРИ панели');
  }
  if (/position:absolute/.test(drawerRule) || /top:100%/.test(drawerRule)) {
    fail('DRAWER_CSS: .drawer снова absolute/top:100% — attached-sheet v3 удлиннял документ (прокрутка страницы)');
  }
  if (/max-height/.test(drawerRule)) {
    fail('DRAWER_CSS: у .drawer снова max-height — «не растягивать» отменено владельцем: панель всегда до низа вьюпорта');
  }
  const appRule = bundleCss.split('\n').find((l) => l.startsWith('.app{')) ?? '';
  if (!/overflow:visible/.test(appRule) || !/position:relative/.test(appRule)) {
    fail('CHROME_CSS: .app без overflow:visible/position:relative — откат оставленного правила v3 (на drawer в v4 не влияет, но children-radius пины на нём)');
  }
  if (!bundleCss.includes('.app>.hd{border-radius:16px 16px 0 0}') || !bundleCss.includes('.app>.tabs{border-radius:0 0 16px 16px}')) {
    fail('CHROME_CSS: скругление не переехало на .app>.hd / .app>.tabs — после снятия clip углы карточки «поедут»');
  }
  // Живой DOM: открытый drawer — ПРЯМОЙ ребёнок body (portal v4), с измеренным
  // инлайн top v5: top = rect(.tabs).bottom + 6, БЕЗ клампы vh−140. jsdom без
  // layout → mockim rect полоски табов низко у края вьюпорта (vh−20): старая
  // клампа дала бы 628px (панель НАКРЫВАЛА бы табы) — анти-рецидив ловит здесь.
  const tabsEl = byTestId('section-tabs');
  if (!tabsEl) fail('6c: нет полки section-tabs для проверки measure()');
  const tabsBottom = w.innerHeight - 20;
  tabsEl.getBoundingClientRect = () =>
    ({ height: 0, top: tabsBottom, bottom: tabsBottom, left: 0, right: 0, width: 0 });
  click(byTestId('tab-sections'));
  await tick(60);
  const drawerEl = byTestId('drawer-sections');
  if (!drawerEl) fail('клик «Главы» не открыл drawer (секция 6c fixed sheet)');
  else {
    if (drawerEl.parentElement !== d.body) {
      fail('drawer — не ребёнок body: portal v4 поехал (attached-ребёнок .app elongирует документ → page-scroll)');
    }
    const topPx = parseFloat(drawerEl.style.top);
    if (!Number.isFinite(topPx)) {
      fail(`у drawer нет инлайн top из measure(): "${drawerEl.style.top}"`);
    } else if (topPx !== tabsBottom + 6) {
      fail(`drawer top = "${drawerEl.style.top}", ожидали rect(.tabs).bottom+6 = ${tabsBottom + 6}px — рецидив клампы vh−140?`);
    } else if (topPx < tabsBottom) {
      fail(`drawer top = "${drawerEl.style.top}" ВЫШЕ низа полоски табов (${tabsBottom}px) — панель накрывает табы`);
    }
    click(byTestId('tab-sections')); // закрыть — дальше по сценарию полка закрыта
    await tick(60);
    if (d.body.querySelector(':scope > .drawer')) fail('drawer не уборился из body после закрытия таба');
    // rect-мок снимаем: §8 читает rect'ы .chrome/.app, .tabs пусть останется в нулях
    tabsEl.getBoundingClientRect = () =>
      ({ height: 0, top: 0, bottom: 0, left: 0, right: 0, width: 0 });
  }
}

// ±wpm: кнопка из header-панели Chrome правит ЖИВУЮ скорость движка
const wpmBefore = byTestId('wpm-badge').textContent.trim();
click(byTestId('wpm-up'));
await tick(60);
const wpmAfter = byTestId('wpm-badge').textContent.trim();
if (wpmBefore === wpmAfter) fail(`+25 wpm не поменял бейдж: ${wpmBefore} → ${wpmAfter}`);

// ── 3/4. панель настроек: ⚙, гард Space, палитра B, Esc ─────────────────────
click(byTestId('settings-toggle'));
await tick(60);
const panel = byTestId('settings-panel');
if (!panel) fail('⚙ не открыл панель настроек');
if (root.dataset.panelOpen !== 'true') fail('при открытой панели нет data-panel-open на корне Chrome');

// «театр» — как в SPA (паритет 2026-11-13): строка панели ЯВНА, чекбокс живой
const theaterRow = panel.querySelector('label[for="sr-theater"]');
if (!theaterRow) fail('в панели нет строки sr-theater');
if (w.getComputedStyle(theaterRow).display === 'none') fail('строка «театр» скрыта в редакторе — паритет сломан');

// Space при открытой панели молчит (гард settingsPanelOpen)
const stateBeforePanel = root.dataset.state;
key(' ');
await tick(60);
if (root.dataset.state !== stateBeforePanel) fail('Space при открытой панели запустил движок');

// палитра B: <html> красится токенами B + настройка уезжает в sr.settings.*
click(byTestId('set-palette-B'));
await tick(60);
const htmlStyle = d.documentElement.style;
const bgToken = htmlStyle.getPropertyValue('--bg') || (htmlStyle.cssText.match(/--bg:\s*([^;]+)/)?.[1] ?? '').trim();
if (bgToken.toLowerCase() !== '#16324f') fail(`applyPalette(B) непокрасил <html> (--bg=${bgToken || '∅'})`);
const savedSettings = JSON.parse(w.localStorage.getItem('sr.settings') ?? 'null');
if (!savedSettings || savedSettings.palette !== 'B') fail('смена палитры не сохранена в sr.settings.*: ' + w.localStorage.getItem('sr.settings'));

// пресеты (приёмка 2026-11-13): «Широкий» из seed → stageHeight/zoom/--appw едут
const presetBtn = byTestId('preset-apply-0');
if (!presetBtn) fail('в панели не видно seed-пресета «Широкий» (sr.settings.presets)');
click(presetBtn);
await tick(60);
if (stage.style.height !== '300px') fail(`применение пресета не поменяло высоту сцены: ${stage.style.height}`);
if (root.style.zoom !== '1.2') fail(`пресет не поменял inline zoom: "${root.style.zoom}"`);
if (root.style.getPropertyValue('--appw') !== '1100px') {
  fail(`пресет не поменял --appw: "${root.style.getPropertyValue('--appw')}"`);
}
const afterPreset = JSON.parse(w.localStorage.getItem('sr.settings') ?? 'null');
if (
  !afterPreset ||
  afterPreset.stageHeight !== 300 ||
  afterPreset.uiScale !== 1.2 ||
  afterPreset.panelWidth !== 1100 ||
  !Array.isArray(afterPreset.presets) ||
  afterPreset.presets.length !== 1
) {
  fail('применение пресета не доехало в sr.settings: ' + w.localStorage.getItem('sr.settings'));
}

// Esc закрывает
key('Escape');
await tick(60);
if (byTestId('settings-panel')) fail('Esc не закрыл панель настроек');

// ── 3b. панель — portal в body: системный слой вне uiScale zoom (fix 2026-11-15) ─
// Требование владельца: zoom корня .chrome (inline uiScale) НЕ должен масштабировать
// панель настроек. DOM-контракт: открытая панель и scrim — дети document.body,
// внутри .chrome их нет; data-panel-open по-прежнему на корне (гард Reader читает
// его с document); z-порядок: drawer (30) под панелью (40).
{
  click(byTestId('settings-toggle'));
  await tick(60);
  const slider = byTestId('set-ui-scale');
  if (!slider) fail('в панели нет слайдера set-ui-scale');
  // React value-tracker: руками .value писать нельзя (событие глушится) —
  // ставим через нативный сеттер прототипа и дёргаем input (тот же приём, что RTL).
  const setRange = (el, v) => {
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set.call(el, String(v));
    el.dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  setRange(slider, 1.5);
  await tick(60);
  // zoom-пин на корне остаётся (uiScale живёт, просто панели не властен)
  if (root.style.zoom !== '1.5') fail(`uiScale не прокинут в inline zoom корня: "${root.style.zoom}"`);
  const panel2 = byTestId('settings-panel');
  if (!panel2) fail('⚙ не открыл панель при uiScale 1.5');
  if (panel2.parentElement !== d.body) {
    fail('панель настроек — ребёнок .chrome: uiScale zoom масштабирует системный слой ( нужен createPortal(document.body))');
  }
  if (root.querySelector('.settings-panel')) fail('внутри .chrome найден .settings-panel — panel снова in-tree');
  if (byTestId('panel-scrim').parentElement !== d.body) fail('scrim панели не в body (portal неполный)');
  if (root.dataset.panelOpen !== 'true') fail('data-panel-open уехал с корня Chrome — гард Reader (querySelector с document) сломан');
  // z-порядок из бандла: drawer —Attached-sheet (30), панель поверх (40)
  const bundleCss2 = [...d.querySelectorAll('style')].map((s) => s.textContent).join('');
  const panelRule = bundleCss2.split('\n').find((l) => l.startsWith('.settings-panel{')) ?? '';
  const drawerRule2 = bundleCss2.split('\n').find((l) => l.startsWith('.drawer{')) ?? '';
  const zOf = (rule) => Number(rule.match(/z-index:(\d+)/)?.[1] ?? '0');
  if (!/position:fixed/.test(panelRule)) fail('CHROME_CSS: .settings-panel без position:fixed — вне zoom-контейнера не viewport-слой');
  if (!(zOf(panelRule) > zOf(drawerRule2))) {
    fail(`z-порядок поехал: panel z=${zOf(panelRule)} !> drawer z=${zOf(drawerRule2)}`);
  }
  // вернуть масштаб (дальнейшие секции живут при zoom 1.2 из пресета) и закрыть
  setRange(slider, 1.2);
  await tick(60);
  key('Escape');
  await tick(60);
  if (byTestId('settings-panel')) fail('Esc не закрыл portal-панель');
  if (d.body.querySelector('.settings-panel, .panel-scrim')) fail('portal-мусор остался в body после закрытия');
}

// ── 7. safe centering + --chrome-min-offset (живая приёмка 2026-11-13) ──────
// Низкий таб + uiScale>1 + высокая карточка: justify-content:center в flex-контейнере
// отрезал верх .hd (кнопки ±/⚙ и drag-ручка) без доступа скроллом. Chrome.tsx чинит
// оба механизма разом; здесь — пины что ЧИН Доехал и в бандл, и в редакторский CSS.
{
  // Chrome CSS приезжает в бандле инжектом <style data-chrome> — читаем его из DOM
  const chromeCss = d.querySelector('style[data-chrome]')?.textContent ?? '';
  if (!/\.chrome\{[^}]*justify-content:center;justify-content:safe center/.test(chromeCss)) {
    fail('в бандле .chrome без safe center — высокая карточка обрежет хедер в низком табе');
  }
  if (!/min-height:calc\(100vh - var\(--chrome-min-offset,70px\)\)/.test(chromeCss)) {
    fail('в бандле min-height .chrome не на переменной --chrome-min-offset');
  }
  if (!/--chrome-min-offset:\s*24px/.test(EDITOR_CSS)) {
    fail('editor.css не переопределяет --chrome-min-offset: 24px (SPA-пададинги 70px надуты в кадре)');
  }
  // страница НЕ скроллится никогда (требование владельца, v4): html/body кадра
  // ОБЯЗАНЫ резать document-скролл (карточка прижимается safe center'ом, весь
  // внутренний скролл — у drawer-панели и панели настроек).
  // (комментарии вырезаем: в них упоминание overflow:hidden — текст объяснения, не CSS)
  const cssCode = EDITOR_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const htmlBodyRules = [...cssCode.matchAll(/(?:^|\})\s*(html[^{]*|body)\s*\{([^}]*)\}/gm)];
  if (!htmlBodyRules.some((rule) => /overflow\s*:\s*hidden/.test(rule[2]))) {
    fail('editor.css: нет overflow:hidden на html/body — страница скроллится (требование v4: никогда)');
  }
  const html0 = readFileSync(new URL('./index.html', here), 'utf8');
  if (/overflow\s*:\s*hidden/.test(html0)) fail('index.html: лишние inline-стили со scroll-механикой — цепочка ведёт из editor.css');
  // PAGE_SHELL_CSS (SPA) — тот же контракт: страница не скроллится никогда
  // (drawer — fixed sheet в portal, не elongирует документ; src/web/App.tsx).
  const pageShell = readFileSync(new URL('../../src/web/App.tsx', here), 'utf8');
  if (!pageShell.includes('html,body{overflow:hidden}')) {
    fail('PAGE_SHELL_CSS: нет html,body{overflow:hidden} — в SPAdrawer v3 удлиннял документ (прокрутка страницы, приёмка bebe9f5)');
  }
}

// ── 8. drag-контракт в кадре: transform на .app, commit в store, dblclick-сброс ─
// jsdom без layout, но контракт проверяется на уровне inline-атрибутов (тот же
// механизм, что в Chrome.test): pointerdown/move/up на .hd (React слушает нативные
// pointer*-события на корне — MouseEvent с типом pointerdown достаточно;
// setPointerCapture в jsdom отсутствует — Chrome зовёт его optional-вызовом).
//
// Живая приёмка 2026-11-15 («унесли за нижний край, поднять не даёт»): карточка
// живёт на ОДНОМ клипнутом visual offset — transform, grab и store. Пины ниже:
//  • zoom-арифметика: delta указателя — визуальные px, offset — локальные
//    (при uiScale 1.2 карточка идёт ЗА курсором 1:1: 144px мыши = 120px offset);
//  • grab от ВИДУАЛЬНОЙ позиции: невалидный хранимый offset (600) кликнут на
//    render, drag отвечает с первого px (мёртвой зоны нет);
//  • self-heal: pointerup пишет в store ровно показанное (легальное) значение;
//  • жёсткий кап инварианта v2: cardTop ≥ 4 И cardBottom ≤ vh − 12 ОТ ВЬЮПОРТА
//    (jsdom innerHeight 768) — оба якоря (хедер-drag и полка с drawer-табами)
//    на экране; при невлезании (cardH > vh − 16) приоритет НИЗУ, up-clip
//    спасает dblclick-рескейв по любой свободной точке карточки (.sec),
//    dblclick по кнопке — НЕ сбрасывает (target-guard).
{
  const chromeEl = $('#root .chrome');
  const hd = $('#root .chrome .app > .hd');
  const app = $('#root .chrome .app');
  if (!hd || !app || !chromeEl) fail('нет .hd/.app/.chrome для drag-проверки');
  // uiScale после пресета «Широкий» — 1.2 (спенлен §5/§3b), zoom инлайном на корне
  const zoom = Number(chromeEl.style.zoom) || 1;
  if (zoom !== 1.2) fail(`ожидали drag-контракт при zoom 1.2, получили "${chromeEl.style.zoom}"`);
  const vh = w.innerHeight; // 768 в jsdom
  const pointer = (type, y) =>
    hd.dispatchEvent(new w.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientY: y }));
  const storeOffset = () => JSON.parse(w.localStorage.getItem('sr.settings') ?? 'null')?.cardOffset;
  // rect-мок: Chrome читает .height; drawer (если открыт) — .bottom; остальное
  // не нужно. jsdom без ResizeObserver → fallback на window.resize.
  const rectH = (el, h) => {
    el.getBoundingClientRect = () => ({ height: h, top: 0, bottom: h, left: 0, right: 0, width: 0 });
  };
  const remeasure = async () => {
    w.dispatchEvent(new w.Event('resize'));
    await tick(30);
  };

  if (app.style.transform !== 'translateY(0px)') {
    fail(`стартовый transform карточки не нулевой: "${app.style.transform}"`);
  }
  // layout не измерен (jsdom rect = 0) → потолок ±1200, delta делится на zoom:
  // 144px мыши ⇒ 120px локального offset (курсор 1:1)
  pointer('pointerdown', 100);
  await tick(30);
  if (!root.classList.contains('dragging')) fail('во время drag на корне нет класса dragging');
  pointer('pointermove', 100 + Math.round(120 * zoom));
  await tick(30);
  if (app.style.transform !== 'translateY(120px)') {
    fail(`pointermove не сдвинул карточку на 120px локальных (transform="${app.style.transform}")`);
  }
  pointer('pointerup', 100 + Math.round(120 * zoom));
  await tick(60);
  if (storeOffset() !== 120) {
    fail(`drag не закоммитил cardOffset=120 в sr.settings: ${JSON.stringify(storeOffset())}`);
  }
  if (app.style.transform !== 'translateY(120px)') {
    fail(`владелец state не применил cardOffset (transform="${app.style.transform}")`);
  }
  // двойной клик по хедеру — сброс в 0 (центровка), store тоже
  hd.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  await tick(60);
  if (app.style.transform !== 'translateY(0px)') {
    fail(`dblclick не сбросил offset (transform="${app.style.transform}")`);
  }
  if (storeOffset() !== 0) fail('dblclick не сохранил cardOffset=0 в sr.settings');

  // ── 8b. grab от визуала + self-heal + жёсткий кап «хедер достижим» ────────
  // 1) пишем «легальный при потолке» 600, пока layout не измерен:
  pointer('pointerdown', 100);
  pointer('pointermove', 100 + Math.round(600 * zoom));
  await tick(30);
  if (app.style.transform !== 'translateY(600px)') {
    fail(`drag до 600px на немереном layout не сработал (transform="${app.style.transform}")`);
  }
  pointer('pointerup', 100 + Math.round(600 * zoom));
  await tick(60);
  if (storeOffset() !== 600) fail(`600 не закоммичен в store: ${JSON.stringify(storeOffset())}`);
  // 2) «пришёл» resize с другим кадром: контейнер 600 / карточка 420 (внешние px) →
  //    base = 90, live = 90/1.2 = 75 (капы [−71.67, 205] не мешают) —
  //    визуал кликнется в 75, store МОЛЧИТ (перепишет ближайший pointerup)
  rectH(chromeEl, 600);
  rectH(app, 420);
  await remeasure();
  if (app.style.transform !== 'translateY(75px)') {
    fail(`хранимый 600 не кликнут визуально в live-лимит 75: "${app.style.transform}"`);
  }
  if (storeOffset() !== 600) fail('resize переписал store (должен молчать до pointerup)');
  // 3) мёртвой зоны нет: grab от ВИДИМЫХ 75, −60px мыши (= −50 локальных) → 25
  pointer('pointerdown', 300);
  pointer('pointermove', 240);
  await tick(30);
  if (app.style.transform !== 'translateY(25px)') {
    fail(`мёртвая зона: drag не ответил от визуальной позиции (transform="${app.style.transform}")`);
  }
  pointer('pointerup', 240);
  await tick(60);
  if (storeOffset() !== 25) {
    fail(`self-heal: pointerup не записал показанный offset в store: ${JSON.stringify(storeOffset())}`);
  }
  // 4) нижний якорь v2: контейнер 1272 ВЫШЕ вьюпорта 768 (zoom-вздутый min-height) —
  //    live-лимит (426/1.2 = 355) и v1-кап «только хедер» выпускали низ карточки
  //    за край; v2 держит cardBottom ≤ vh − 12 = 756 → off_max = (756 − 426 − 420)/1.2 = −75
  rectH(chromeEl, 1272);
  rectH(app, 420);
  await remeasure();
  const offMax = Math.round((vh - 12 - (1272 - 420) / 2 - 420) / zoom); // −75
  if (app.style.transform !== `translateY(${offMax}px)`) {
    fail(`валидный 25 не кликнут нижним капом vh − 12 (transform="${app.style.transform}", ожидали ${offMax})`);
  }
  if (storeOffset() !== 25) fail('рендер-кломп переписал store (должен молчать до pointerup)');
  pointer('pointerdown', 100);
  pointer('pointermove', 5000); // «вниз до отказа»
  await tick(30);
  if (app.style.transform !== `translateY(${offMax}px)`) {
    fail(`жёсткий кап не удержал полку на экране (transform="${app.style.transform}", ожидали ${offMax})`);
  }
  pointer('pointerup', 5000);
  await tick(60);
  if (storeOffset() !== offMax) {
    fail(`капнутый offset не доехал в store: ${JSON.stringify(storeOffset())} !!= ${offMax}`);
  }
  // 5) не влезает (cardH 800 > vh − 16): ПРИОРИТЕТ НИЗУ — полка у vh − 12
  //    (off = (756 − 236 − 800)/1.2 = −233), хедер уходит за верх (cardTop < 4)
  //    — рендер кликнет валидный −75 сам, store до pointerup молчит
  rectH(chromeEl, 1272);
  rectH(app, 800);
  await remeasure();
  const bottomCap = Math.round((vh - 12 - (1272 - 800) / 2 - 800) / zoom); // −233
  if (app.style.transform !== `translateY(${bottomCap}px)`) {
    fail(`приоритет низу не сработал (transform="${app.style.transform}", ожидали ${bottomCap})`);
  }
  if (storeOffset() !== offMax) fail('up-clip рендером переписал store (должен молчать)');
  // 6) dblclick-РЕСКУП: хедер-ручка недоступна (up-clip) — сброс по ЛЮБОЙ
  //    свободной точке карточки; dblclick по кнопке — НЕ сбрасывает (guard)
  byTestId('settings-toggle').dispatchEvent(
    new w.MouseEvent('dblclick', { bubbles: true, cancelable: true }),
  );
  await tick(60);
  if (storeOffset() !== offMax) {
    fail(`dblclick по кнопке сбросил offset (store="${storeOffset()}", должно быть ${offMax})`);
  }
  byTestId('chrome-section').dispatchEvent(
    new w.MouseEvent('dblclick', { bubbles: true, cancelable: true }),
  );
  await tick(60);
  if (storeOffset() !== 0) fail(`dblclick-рескейв не вернул cardOffset=0 в sr.settings: ${JSON.stringify(storeOffset())}`);
  if (app.style.transform !== `translateY(${bottomCap}px)`) {
    fail(`рескейв убрал нижний кап при невлезании (transform="${app.style.transform}")`);
  }
}

// ── 8d. fix-приёмка 2026-11-15 v5: открытая полка резервирует низ; top = tabs.bottom + 6 ──
// Drawer-панель БОЛЬШЕ не клампится вверх (vh−140): живая приёмка со скрин —
// на опущенной карточке клампа задирала панель ВЫШЕ низа табов и накрывала их
// («Контент/Главы/Ссылки» недоступны). Новый контракт: 1) panel top инлайном =
// rect(.tabs).bottom + 6 ВСЕГДА (панель строго под полоской, табы кликабельны);
// 2) резерв низа переехал в drag: при shelfOpen computeVisualOffset держит
// cardBottom ≤ vh − 146 (SHELF_OPEN_BOTTOM_MARGIN = DRAWER_MIN_HEIGHT 140 + 6).
{
  const chromeEl = $('#root .chrome');
  const app = $('#root .chrome .app');
  const hd = $('#root .chrome .app > .hd');
  if (!hd || !app || !chromeEl) fail('нет .hd/.app/.chrome для 8d-проверки');
  const zoom = Number(chromeEl.style.zoom) || 1; // 1.2 после пресета
  const vh = w.innerHeight; // 768
  const pointer = (type, y) =>
    hd.dispatchEvent(new w.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientY: y }));
  const storeOffset = () => JSON.parse(w.localStorage.getItem('sr.settings') ?? 'null')?.cardOffset;
  const rectOf = (el, bottom) => {
    el.getBoundingClientRect = () => ({ height: bottom, top: 0, bottom, left: 0, right: 0, width: 0 });
  };
  const rectH = (el, h) => rectOf(el, h); // Chrome читает .height == bottom при top 0

  // 1) полка открыта при смонтированном rect-моке .tabs (bottom 621) → top = 627px
  const tabsEl = byTestId('section-tabs');
  rectOf(tabsEl, 621);
  click(byTestId('tab-sections'));
  await tick(60);
  const drawerEl = byTestId('drawer-sections');
  if (!drawerEl) fail('8d: клик «Главы» не открыл drawer');
  else {
    if (drawerEl.style.top !== '627px') {
      fail(`8d: panel top "${drawerEl.style.top}" ≠ rect(.tabs).bottom+6 = 627px (без vh−140 клампы)`);
    }
    if (parseFloat(drawerEl.style.top) < 621) fail('8d: panel top ВЫШЕ низа табов — панель накрывает табы');
    if (vh - 627 < 140) fail('8d: под панелью осталось < 140px — резерв низа не обеспечен');
  }
  // 2) drag-кап при ОТКРЫТОЙ полке: base = (1272−420)/2 = 426 →
  //    off_max_open = (768 − 146 − 426 − 420)/1.2 = −186.67 → −187
  rectH(chromeEl, 1272);
  rectH(app, 420);
  w.dispatchEvent(new w.Event('resize'));
  await tick(30);
  const offMaxOpen = Math.round((vh - 146 - (1272 - 420) / 2 - 420) / zoom);
  if (offMaxOpen !== -187) fail(`8d: арифметика капа поехала (ожидали −187, получили ${offMaxOpen})`);
  if (app.style.transform !== `translateY(${offMaxOpen}px)`) {
    fail(`8d: открытая полка не зарезервировала низ при рендер-клампе (transform="${app.style.transform}")`);
  }
  pointer('pointerdown', 100);
  pointer('pointermove', 5000); // «вниз до отказа»
  await tick(30);
  if (app.style.transform !== `translateY(${offMaxOpen}px)`) {
    fail(`8d: drag продавил резерв vh−146 (transform="${app.style.transform}")`);
  }
  // panel всё ещё строго под табами (MO на style .app → пересчёт, мок статичен)
  if (drawerEl && drawerEl.style.top !== '627px') {
    fail(`8d: после drag panel top уехал с tabs.bottom+6: "${drawerEl.style.top}"`);
  }
  pointer('pointerup', 5000);
  await tick(60);
  if (storeOffset() !== offMaxOpen) fail(`8d: капнутый offset не закоммичен: ${JSON.stringify(storeOffset())}`);
  // 3) полка закрыта — резерв СНИМАЕТСЯ, но карточка сама не едет (store и
  //    визуал молчат); следующий drag вниз теперь доходит до v2-капа vh−12:
  //    off_max_closed = (768 − 12 − 426 − 420)/1.2 = −75
  click(byTestId('tab-sections'));
  await tick(60);
  if (byTestId('drawer-sections')) fail('8d: повторный клик по «Главам» не закрыл drawer');
  if (app.style.transform !== `translateY(${offMaxOpen}px)`) {
    fail(`8d: закрытие полки сдвинуло карточку сама (transform="${app.style.transform}", должно остаться ${offMaxOpen})`);
  }
  pointer('pointerdown', 100);
  pointer('pointermove', 5000);
  await tick(30);
  const offMaxClosed = Math.round((vh - 12 - (1272 - 420) / 2 - 420) / zoom); // −75
  if (app.style.transform !== `translateY(${offMaxClosed}px)`) {
    fail(`8d: закрытая полка не вернула кап vh−12 для drag (transform="${app.style.transform}", ожидали ${offMaxClosed})`);
  }
  pointer('pointerup', 5000);
  await tick(60);
  if (storeOffset() !== offMaxClosed) fail(`8d: v2-кап не закоммичен после закрытия полки: ${JSON.stringify(storeOffset())}`);
  // cleanup: dblclick-рескейв — store в 0 (как в конце §8)
  byTestId('chrome-section').dispatchEvent(
    new w.MouseEvent('dblclick', { bubbles: true, cancelable: true }),
  );
  await tick(60);
  if (storeOffset() !== 0) fail(`8d: dblclick-рескейв не вернул cardOffset=0: ${JSON.stringify(storeOffset())}`);
  tabsEl.getBoundingClientRect = () =>
    ({ height: 0, top: 0, bottom: 0, left: 0, right: 0, width: 0 });
}

console.log(`OK: хром Chrome.tsx (имя «${title}», ${byTestId('chrome-count').textContent.trim()}, ${wpmAfter}, ${byTestId('chrome-section').textContent.trim()})`);
console.log('OK: Space/клик/wpm-кнопки/панель работают; палитра B в <html> и sr.settings; «театр» живёт (playing-класс)');
console.log(`OK: полка «Контент/Главы/Ссылки» под футером: unread-бейдж, drawer с таблицей и ссылкой; «Главы» — jump seek+paused, ✓/▶, no-op пустой главы, живучесть на remount`);
console.log('OK: drawer — fixed sheet (portal в body, position:fixed left/right/bottom:0 + инлайн top = rect(.tabs).bottom+6 БЕЗ клампы vh−140 — панель никогда не накрывает табы, overflow-y:auto внутри): editor.css ничего не знает о .drawer и не клипует карточку, CHROME_CSS без :has — сцена не зависит от состояния полки, page-scroll запрещён (html,body overflow:hidden)');
console.log('OK: uiScale → inline zoom, panelWidth → --appw, пресет «Широкий» → сцена 300px/zoom 1.2/1100px');
console.log('OK: drag — grab от визуала (без мёртвой зоны), zoom-delta 1:1, self-heal store на pointerup, жёсткие капы v2 «хедер ≥ 4 и полка ≤ vh−12» (при невлезании — приоритет низу), dblclick-рескейв по свободной точке карточки, кнопки гардятся');
console.log('OK: открытая полка резервирует низ drag\'ом — cardBottom ≤ vh−146 (панель ≥140px + 6px), закрытие снимает резерв до vh−12, store молчит до pointerup (fix v5)');
console.log('OK: панель настроек — portal в body при uiScale 1.5 (zoom на корне не масштабирует системный слой), data-panel-open на корне, drawer z(30) < panel z(40)');
console.log(`OK: бокс сцены стабилен (${stageWidth}) на словах ${JSON.stringify(words)}`);
// Кодовый блок до первого слова: остановка на нём ещё не прочитала ни одного слова.
replaceDocument('# Начало\n\n~~~\nпример\n~~~\n\nслово');
await tick(60);
click(byTestId('settings-toggle'));
await tick(40);
const halt = byTestId('set-static-halt');
if (!halt.checked) click(halt);
key('Escape');
await tick(40);
key('Home');
await tick(60);
key('ArrowRight');
await tick(40);
if (byTestId('chrome').dataset.state !== 'awaitStatic') fail('не остановились на первом блоке кода');
if (byTestId('progress-bar').style.width !== '0%') fail('первый блок кода засчитан как прочитанное слово');
key('ArrowRight');
await tick(40);
if (byTestId('progress-bar').style.width !== '100%') fail('единственное слово не завершило прогресс');
console.log('OK: прогресс на начальном блоке кода 0%, на единственном слове 100%');
if (errors.length) fail('фоновые ошибки: ' + errors.join('; '));
