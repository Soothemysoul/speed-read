// jsdom-регресс двух режимов чтения RSVP-редактора (собранный бандл
// plugin-orca/editor/dist/editor.js): сегмент «Как есть / Адаптировано».
// Прогон: npm --prefix plugin-orca run build && node plugin-orca/editor/adapt.dom.regress.mjs
//
// Кадр без сети — весь диалог с демоном идёт через мок frame-API `orca.plugin`
// (request/on), ровно контракт editor/adapt-bridge.ts:
//  1. error-сценарий первым (пока нет кэша адаптированного текста): клик
//     «Адаптировано» → request('adapt-text') → {state:'error','no_daemon'} →
//     тост «демон не запущен…», режим отжат, кнопка активна (retry);
//  2. retry → started {jobId} → кнопка disabled + «ИИ адаптирует…», клик по
//     disabled НЕ шлёт запрос;
//  3. adapt-progress: свой jobId двигает счётчик N/M, чужой — молчит;
//  4. adapt-ready → request('adapt-result') → program пересобрана из
//     адаптированного текста (заголовок сменился, сеанс пересоздан);
//  5. «Как есть» — мгновенный возврат; обратно — мгновенно из памяти панели,
//     БЕЗ новых worker-запросов.
import { createRequire } from 'node:module';

const here = new URL('.', import.meta.url);
const require = createRequire(new URL('../../package.json', here));
const { JSDOM } = require('jsdom');

const BUNDLE = new URL('./dist/editor.js', here);

const MD = `# Оригинал

## 1. Раз
исходноеСлово его
`;
const ADAPTED_MD = `# Адаптировано

## 2. Два
пересказанноеСлово его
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
for (const k of ['HTMLElement', 'HTMLDivElement', 'KeyboardEvent', 'Event', 'MessageChannel',
  'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'MutationObserver',
  'Node', 'Element', 'CustomEvent', 'localStorage']) {
  if (k in w) define(k, w[k]);
}
if (!globalThis.matchMedia) {
  define('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
}

// ── мок worker-моста (orca.plugin) ───────────────────────────────────────────
const requests = []; // {name, input} — все request'ы панели к worker'у
const handlers = new Map(); // event -> handler, которого слушает панель
let startReply = () => ({ state: 'started', jobId: 'j1', done: 0, total: 3 });
let resultReply = { state: 'ready', content: ADAPTED_MD };

let replaceDocument;
globalThis.orca = {
  document: {
    session: async () => ({ value: MD, onReplace: (handler) => { replaceDocument = handler; }, applyEdit: () => {} }),
  },
  on: () => () => {},
  plugin: {
    async request(name, input) {
      requests.push({ name, input });
      if (name === 'adapt-text') return startReply();
      if (name === 'adapt-result') return resultReply;
      throw new Error(`unknown request: ${name}`);
    },
    on(event, handler) {
      handlers.set(event, handler);
      return { dispose: () => handlers.delete(event) };
    },
  },
};
const emit = (event, payload) => handlers.get(event)?.(payload);

const errors = [];
w.addEventListener('error', (ev) => errors.push(String(ev.error ?? ev.message)));
process.on('unhandledRejection', (err) => errors.push(`unhandledRejection: ${err}`));

// в Орка-кадре process нет — убираем на время импорта (регресс blank-screen)
const nodeProcess = globalThis.process;
delete globalThis.process;
try {
  await import(BUNDLE.href);
  await new Promise((r) => setTimeout(r, 250));
} finally {
  globalThis.process = nodeProcess;
}

const d = w.document;
const $ = (sel) => d.querySelector(sel);
const byTestId = (id) => $(`[data-testid="${id}"]`);
const fail = (msg) => {
  console.error('FAIL:', msg, '\nrequests:', JSON.stringify(requests.map((r) => r.name)), '\nerrors:', errors);
  process.exit(1);
};
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const click = (el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));

if (errors.length) fail('ошибки при загрузке бандла: ' + errors.join('; '));

// ВАЖНО: смена режима пересоздаёт Session (key) — DOM-ссылки протухают,
// кнопки перечитываем по testid перед КАЖДЫМ кликом/проверкой.
const btn = (id) => byTestId(id);
if (!btn('mode-original') || !btn('mode-adapted')) fail('нет сегмента режимов (mode-original/mode-adapted)');
if (btn('mode-original').dataset.active !== 'true') fail('по умолчанию неактивен «Как есть»');
if (btn('mode-adapted').dataset.active === 'true') fail('«Адаптировано» активен до адаптации');
const title = () => byTestId('chrome-file')?.textContent?.trim();
if (title() !== 'Оригинал') fail(`оригинальный заголовок не «Оригинал»: ${title()}`);
// паритет 2026-11-13: полка «Контент/Ссылки» (реюз Drawers.tsx) живёт в обоих
// режимах; смена режима пересоздаёт сеанс (key) — перечитываем по testid
if (!byTestId('section-tabs')) fail('нет полки section-tabs в режиме «Как есть»');

// ── 1. no_daemon: тост-строка, режим отжат, retry разрешён ───────────────────
// ── 1. no_daemon: тост-объяснение, кнопка отжата, retry разблокирован ────────
// приёмка 2026-11-14 C: приоткрываем полку ДО смены режима — на перемонтах
// Session (key содержит mode/run) открытый таб обязан сохраниться.
// fix-приёмка 2026-11-15 v5 (fixed sheet, без клампы vh−140): panel top =
// rect(.tabs).bottom + 6 ВСЕГДА — на низкой карточке панель короче, но табы
// не накрыты. Моким rect полоски табов у нижнего края вьюпорта (jsdom без
// layout): старая клампа дала бы innerHeight−140, ловим рецидив здесь.
const tabsEl = byTestId('section-tabs');
if (!tabsEl) fail('нет полки section-tabs (drawer-top пин)');
const tabsBottom = w.innerHeight - 20;
tabsEl.getBoundingClientRect = () =>
  ({ height: 0, top: tabsBottom, bottom: tabsBottom, left: 0, right: 0, width: 0 });
click(byTestId('tab-sections'));
await tick(60);
if (!byTestId('drawer-sections')) fail('клик «Главы» не открыл drawer (before adapt)');
// fix-приёмка 2026-11-15 v4 (fixed sheet): drawer — portal-узел document.body,
// fixed от низа полоски табов (инлайн top) до низа вьюпорта; ВНЕ DOM карточки —
// layout сцены от него не зависит вовсе, page-scroll запрещён (overflow:hidden).
if (!d.querySelector('body > .drawer[data-testid="drawer-sections"]')) {
  fail('drawer «Главы» не висит на body (body > .drawer) — fixed sheet v4 поехал');
} else {
  const topPx = parseFloat(d.querySelector('body > .drawer').style.top);
  if (topPx !== tabsBottom + 6) {
    fail(`drawer top = "${d.querySelector('body > .drawer').style.top}", ожидали rect(.tabs).bottom+6 = ${tabsBottom + 6}px — рецидив vh−140 клампы (панель накрывает табы)`);
  }
  if (topPx < tabsBottom) fail('drawer top ВЫШЕ низа табов — полоска «Контент/Главы/Ссылки» накрыта панелью');
}

startReply = () => ({ state: 'error', error: 'no_daemon' });
click(btn('mode-adapted'));
await tick(60);
const started = requests.filter((r) => r.name === 'adapt-text');
if (started.length !== 1) fail(`клик не послал request("adapt-text"): ${started.length}`);
if (started[0].input.content !== MD) fail('adapt-text ушёл не с текстом документа');
const toast = byTestId('adapt-error');
if (!toast || !/демон не запущен/.test(toast.textContent ?? '')) fail(`нет тоста про демон: ${toast?.textContent}`);
if (btn('mode-adapted').dataset.active === 'true') fail('при ошибке режим уехал на «Адаптировано»');
if (btn('mode-adapted').disabled) fail('после ошибки кнопка осталась disabled (retry невозможен)');
if (title() !== 'Оригинал') fail('при ошибке текст сменился');

// ── 2. retry → started: спиннер-текст, disabled; клик по disabled молчит ─────
startReply = () => ({ state: 'started', jobId: 'j1', done: 0, total: 3 });
click(btn('mode-adapted'));
await tick(60);
if (requests.filter((r) => r.name === 'adapt-text').length !== 2) fail('retry не послал повторный adapt-text');
if (!/ИИ адаптирует/.test(btn('mode-adapted').textContent ?? '')) fail(`нет спиннер-текста: «${btn('mode-adapted').textContent}»`);
if (!btn('mode-adapted').disabled) fail('кнопка не disabled во время адаптации');
if (btn('mode-adapted').dataset.active === 'true') fail('режим переключился до готовности текста');
click(btn('mode-adapted')); // disabled — нового запроса быть не должно
await tick(60);
if (requests.filter((r) => r.name === 'adapt-text').length !== 2) fail('клик по disabled кнопке послал запрос');

// ── 3. progress: свой jobId двигает счётчик, чужой — молчит ──────────────────
emit('adapt-progress', { jobId: 'other', done: 2, total: 3 });
await tick(30);
if (/2\/3/.test(btn('mode-adapted').textContent ?? '')) fail('прогресс чужого jobа не проигнорирован');
emit('adapt-progress', { jobId: 'j1', done: 2, total: 3 });
await tick(30);
if (!/2\/3/.test(btn('mode-adapted').textContent ?? '')) fail(`прогресс не дошёл до кнопки: «${btn('mode-adapted').textContent}»`);
if (byTestId('adapt-error')) fail('тост не исчез при retry');

// ── 4. ready → adapt-result → program из адаптированного текста ───────────────
emit('adapt-ready', { jobId: 'j1' });
await tick(120);
if (!requests.some((r) => r.name === 'adapt-result')) fail('после adapt-ready не запрошен adapt-result');
if (btn('mode-adapted').dataset.active !== 'true') fail('режим не переключился на «Адаптировано»');
if (title() !== 'Адаптировано') fail(`program не пересобрана из адаптированного текста: ${title()}`);
if (btn('mode-original').dataset.active === 'true') fail('«Как есть» остался активным вместе с «Адаптировано»');
if (!byTestId('section-tabs')) fail('полка section-tabs пропала после пересоздания сеанса');
// приёмка C (2026-11-14): смена режима пересоздаёт Session (key) — открытый таб живёт
// (v4 2026-11-15: drawer — portal-узел body, селектор подчёркивает это явно)
if (!d.querySelector('body > .drawer[data-testid="drawer-sections"]')) fail('смена режима на «Адаптировано» закрыла открытый drawer «Главы»');

// ── 5. «Как есть» — мгновенный возврат; обратно — из памяти, без worker ──────
click(btn('mode-original'));
await tick(60);
if (title() !== 'Оригинал') fail(`возврат на оригинал не сработал: ${title()}`);
if (btn('mode-original').dataset.active !== 'true') fail('«Как есть» не стал активным');
if (!d.querySelector('body > .drawer[data-testid="drawer-sections"]')) fail('возврат «Как есть» закрыл открытый drawer «Главы»');
const callsBefore = requests.length;
click(btn('mode-adapted'));
await tick(60);
if (requests.length !== callsBefore) fail('повторный клик «Адаптировано» дёрнул worker вместо кэша панели');
if (title() !== 'Адаптировано') fail('кэш адаптированного текста не применён');

// Правка исходника пока adapt-result в полёте: поздний ответ старой задачи
// не должен переключать режим или сбрасывать прогресс новой задачи.
const staleFailures = [];
for (const outcome of ['ready', 'reject']) {
  replaceDocument(`# До правки ${outcome}\n\nтекст`);
  await tick(40);
  startReply = () => ({ state: 'started', jobId: 'old', done: 0, total: 3 });
  click(btn('mode-adapted'));
  await tick(40);
  let settleResult;
  resultReply = new Promise((resolve, reject) => {
    settleResult = () => outcome === 'ready'
      ? resolve({ state: 'ready', content: ADAPTED_MD })
      : reject(new Error('worker disconnected'));
  });
  const resultCount = requests.filter((r) => r.name === 'adapt-result').length;
  emit('adapt-ready', { jobId: 'old' });
  await tick(40);
  if (requests.filter((r) => r.name === 'adapt-result').length !== resultCount + 1) fail('старый запрос не отправлен');
  replaceDocument(`# После правки ${outcome}\n\nновый текст`);
  await tick(40);
  startReply = () => ({ state: 'started', jobId: 'new', done: 0, total: 3 });
  click(btn('mode-adapted'));
  await tick(40);
  settleResult();
  await tick(40);
  emit('adapt-progress', { jobId: 'new', done: 2, total: 3 });
  await tick(40);
  if (title() !== `После правки ${outcome}` || byTestId('adapt-error') ||
      !/2\/3/.test(btn('mode-adapted').textContent)) staleFailures.push(outcome);
}
if (staleFailures.length) fail('поздний adapt-result перезаписал новую задачу: ' + staleFailures.join(', '));

if (errors.length) fail('фоновые ошибки: ' + errors.join('; '));
console.log('OK: сегмент «Как есть/Адаптировано»: no_daemon-тост+retry, started/progress (фильтр jobId), ready→program-replace, мгновенный возврат и кэш, поздние ready/reject после правки; полка — в обоих режимах, открытый drawer «Главы» переживает смену режима (приёмка C)');
