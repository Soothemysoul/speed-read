import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Content, Root } from 'mdast';
import { chatCompletion, LlmError, type ChatMessage, type LlmFetch } from './llm.ts';
import { sanitizeDetail } from './sanitize.ts';
import { LEGACY_PROFILE_ID, type LlmAuth, type LlmProfileStyle } from './config.ts';

/**
 * AI-адаптация документов (план 4): чанкинг по секциям + последовательный
 * пересказ + ключ кэша + per-section слой (инкрементальная переадаптация
 * правок, приёмка 2026-11-14). HTTP-обвязка (/api/adapted, job-хранилище) — в app.ts.
 *
 * Чанкинг переиспользует ТОТ ЖЕ парсер, что и src/core/buildProgram.ts
 * (unified + remark-parse + remark-gfm): второго markdown-парсера на сервере
 * нет, амендмент §12 спеки. Границы секций берём из position.offset узлов и
 * режем СЫРОЙ текст. Статика (fenced-блоки, GFM-таблицы) до LLM не доезжает:
 * перед отправкой чанка extractStaticBlocks меняет её маркерами ⟦CTN:N⟧,
 * после ответа restoreStaticBlocks возвращает дословно (v9, приёмка 2026-11-14
 * — просьба «копируй фенсы/таблицы как есть» не работала).
 */

const parser = unified().use(remarkParse).use(remarkGfm);

/** Лимит чанка (plan 4 T2): длинные секции допиливаются по абзацам. */
export const MAX_CHUNK_CHARS = 6_000;

/** Сколько хвоста адаптированного текста передавать следующим чанком («связность, дёшево»). */
export const PREV_CONTEXT_CHARS = 500;

/** Версия промпта входит в ключ кэша: правка промпта = переадаптация (hash ниже). */
export const PROMPT_VERSION = 12;

/**
 * v2 (приёмка сравнения, 2026-11-12): кириллическая проза без латиницы,
 * транслит собственные имён с разъяснением, ссылки на оригинал —
 * markdown-ссылками (путь-база приходит в user-сообщении чанка), запрет
 * эхо-повтора полученного контекста.
 * v3 (живая приёмка v2): модель порождала собственные заголовки секций
 * (два H1 подряд на первой секции спеки) — прямой запрет, заголовки
 * навешивает renderAdapted.
 * v4 (аудит адаптированной версии, 2026-11-12): в теле оставались ISO-даты,
 * файловые пути, инлайн-код с техническими идентификаторами и латинские
 * аббревиатуры — точечные запреты на каждый класс; ISO-даты к тому же
 * вычищаются детерминированно (humanizeIsoDates), не полагаясь на модель.
 * v5 (аудит v4: латиница в теле выросла до 36 — модель пользовала развилкой
 * «или оставляй, но расшифровкой»; решение владельца): транслитерация
 * ОБЯЗАТЕЛЬНА всегда, латиница запрещена полностью —
 * продукты, библиотеки, файлы, идентификаторы кода, темы/палитры, URL
 * пересказываются кириллицей с коротким пояснением при первом упоминании.
 * v6 (аудит v5; решения владельца): две поправки к тотальному запрету —
 * (1) общепринятые аббревиатуры форматов/протоколов/технологий (PDF, HTML,
 * …, RGB — закрытый список в промпте) ОСТАЮТСЯ латиницей: «пидэф» хуже PDF;
 * (2) названия команд (sr, npm, git) в пересказе НЕ упоминаются и не
 * транслитерируются («ср» читается как русское слово) — описательными
 * фразами, точное имя остаётся в ссылке на оригинал.
 * v7 (приёмка v5/v6, два бага): (1) fenced-блоки копировать ДОСЛОВНО — UI
 * и так отправляет их статическим проходом в таб «Контент», а пересказ
 * словами порождал мусор («Редми-дот-эм-дэ» вместо ASCII-диаграммы);
 * (2) техническая пустота в теле: явные пары транслита библиотек/инструментов
 * (React → «Реакт», Vite → «Вит», …), служебные адреса и каталоги —
 * описательно (127.0.0.1 → «локальный адрес»), бессмысленные наборы цифр
 * (версии зависимостей ^11.0.0, таймкоды) опускаются, осмысленные
 * числа/лимиты (2 МБ, 3 секунды) остаются.
 * v7-ветка /api/adapt-text (2026-11-13): контент без пути — user-сообщение
 * получает fallback-строку вместо «Путь-база: …» (см. adaptDocument); текст
 * system-промпта и user-сообщение path-ветки НЕ менялись, поэтому версия не
 * поднимается — старые path-кэши остаются валидными бит-в-бит.
 * v8 (находка приёмки: в адаптированном тексте acceptance.md осталась
 * «Документация MDN» — модель трактовала имя собственное как легальную
 * аббревиатуру, подкреплённую allowlist v6): список разрешённых латинских
 * аббревиатур объявлен ЗАКРЫТЫМ, любые прочие имена собственные/аббревиатуры
 * (MDN, названия API, бренды, технологии) — только транслитерацией
 * («эм-дэ-эн») или содержательным описанием («веб-документация»).
 * PROMPT_VERSION 7→8: path- и content-кэши протухают — ожидаемо, владелец
 * хочет перечитать.
 * v9 (живая приёмка v8, решение владельца — механика, не просьба): в
 * адаптированном документе таблица во вкладке «Контент» пришла транслитеро-
 * ванной («Клип Студио Пэйнт И-Икс», «Да Винчи Резолв») — правила v7/v8
 * «таблицы оставляй таблицами / фенсы копируй дословно» НЕ работают: модель
 * применяет транслитерацию к содержимому. Статика (fenced-блоки и GFM-таблицы),
 * которая уходит во вкладки «Контент»/не читается вслух, адаптироваться не
 * должна вообще — поэтому перед отправкой секции extractStaticBlocks меняет
 * их на маркеры ⟦CTN:N⟧ (правило о маркерах — и в system, и в user-сообщение
 * чанка), после ответа restoreStaticBlocks возвращает исходные блоки по
 * номеру (деградации: пропал/приклеен — блок в конец, лишние — удалить,
 * дубликаты — первое оставить). PROMPT_VERSION 8→9: содержимое system и user
 * меняются, path-/content-/секционные кэши протухают.
 * v10 (живая приёмка v9, решение владельца): модель, исполняя «любые другие…
 * передавай транслитерацией», разложила РАЗРЕШЁННЫЕ аббревиатуры по буквам
 * кириллицей — «URL» → «ю-эр-эл», и читалка честно порезала letter-hyphen-letter
 * на мусорные кадры «ю-» «эр-» «эл» (видны цепочки «эл-…»). Блок про латиницу
 * переписан в явную двухступенчатую формулировку: (1) аббревиатуры из закрытого
 * списка — латиницей КАК ЕСТЬ, одним словом, транслитерация и побуквенная
 * расшифровка ЗАПРЕЩЕНЫ; (2) термины вне списка — сначала содержательное
 * русское описание, побуквенные дефисные цепочки запрещены, описания нет —
 * оригинальное латинское название как есть одним словом. Примеры,
 * легитимировавшие побуквенку («Node.js → Нод-джи-эс», «UTF-8 → ютиэф-восемь»,
 * «эм-дэ-эн»), из промпта удалены полностью. PROMPT_VERSION 9→10:
 * path-/content-/section-кэши протухают — ожидаемо.
 * v11 (v10-аудит: 46 нарушений, реальные в теле; живой вывод «Orca: из
 * терминала Орки…»): лазейка правила 2 «если описания нет — пиши оригинальное
 * латинское название» УДАЛЕНА ВЛАДЕЛЬЦЕМ — латиницы в тексте нет вообще,
 * имена пишутся кириллицей цельным словом транслитом (не по буквам!):
 * Orca → «Орка», Node.js → «Нода», TypeScript → «Тайпскрипт»,
 * GitHub → «Гитхаб», Discord → «Дискорд»; цепочки по буквам через дефис
 * запрещены, латиница запрещена без исключений (кроме закрытого списка
 * правила 1). Оставшиеся латинские попадания в теле (staticHalt, end-card,
 * references — проверены руками: не заголовки, а текст абзацев §7) — это
 * идентификаторы кода, которые модель упоминала как имена: новое правило —
 * идентификаторы кода заменяй содержательным русским описанием полностью,
 * сами имена не упоминай. PROMPT_VERSION 10→11: path-/content-/section-кэши
 * протухают — ожидаемо.
 * v12 (v11-аудит: 76 нарушений; корень — малая модель копировала русские
 * секции исходника верbatim, включая латинские имена и `backticks`: правила
 * 1–2 к дословно скопированному тексту не применялись): в промпт добавлен ЯВНЫЙ
 * запрет копирования — даже связная русская проза переписывается своими
 * словами, каждое предложение прогоняется через правила 1–2; латинские имена
 * собственные, названия продуктов/библиотек/палитр/шрифтов, идентификаторы и
 * инлайн-код не должны пережить пересказ ни в одной форме.
 * PROMPT_VERSION 11→12: path-/content-/section-кэши протухают — ожидаемо.
 */
export const ADAPT_SYSTEM_PROMPT =
  'Перепиши технический markdown связной русской прозой. ' +
  'Латиница в тексте запрещена полностью, кроме случая, прямо разрешённого ' +
  'правилом 1 ниже; файловые пути, URL-адреса, команды и инлайн-код ' +
  'латиницей не пишутся вовсе. ' +
  'Правило 1. Разрешённые аббревиатуры (PDF, HTML, EPUB, XML, JSON, YAML, ' +
  'URL, URI, HTTP, HTTPS, PNG, JPEG, SVG, CSS, SQL, SSD, RAM, CPU, GPU, RGB) ' +
  'пиши латиницей КАК ЕСТЬ, одним словом. Транслитерация таких сокращений ' +
  'запрещена. Список разрешённых латинских аббревиатур ЗАКРЫТ: их ЗАПРЕЩЕНО ' +
  'транслитерировать или расшифровывать по буквам — не «ю-эр-эл», ' +
  'не «ха-тэ-эм-эль». ' +
  'Правило 2. Термины вне этого списка (продукты, библиотеки, файлы, бренды, ' +
  'названия API, аббревиатуры вроде MDN): сначала содержательное русское ' +
  'описание — «веб-документация» (MDN), «среда выполнения» (Node.js), ' +
  '«разметка» (Markdown), «слов в минуту» (WPM), «интерфейс ' +
  'программирования» (API), «командная строка» (CLI), «последовательное ' +
  'показывание слов» (RSVP); если содержательного описания нет — пиши ' +
  'кириллицей цельным словом транслитом: Orca → «Орка», ' +
  'Node.js → «Нода», GitHub → «Гитхаб», Discord → «Дискорд»; побуквенные ' +
  'дефисные цепочки кириллицей ЗАПРЕЩЕНЫ, латиница запрещена без ' +
  'исключений. Идентификаторы кода (имена переменных, констант, функций, ' +
  'опций) заменяй содержательным русским описанием полностью — ' +
  '«переключатель остановки на статике», сами имена не упоминай. ' +
  'Имена библиотек, фреймворков, инструментов — кириллицей цельным словом ' +
  '(не по буквам), где такое имя устоялось: React → «Реакт», Vite → «Вит», ' +
  'TypeScript → «Тайпскрипт», remark → «ремарк», commander → «Командер», ' +
  'vitest → «витест». ' +
  'Даже если фрагмент уже написан связной русской прозой — ПЕРЕПИШИ его ' +
  'своими словами: прогони каждое предложение через правила 1–2. ' +
  'Дословное копирование запрещено. Латинские имена собственные, названия ' +
  'продуктов/библиотек/палитр/шрифтов, идентификаторы и инлайн-код ' +
  '(обратные кавычки) НЕ должны пережить пересказ ни в одной форме — ' +
  'заменяй описаниями (правило 2) или транслитом. ' +
  'Названия команд (например sr) в тексте пересказа не упоминай — говори ' +
  '«специальная команда запуска», «команда остановки»; точное имя команды ' +
  'остаётся в ссылке на оригинал. ' +
  'Не оставляй в тексте обратных кавычек. ' +
  'Адреса вида https://example.com/путь-к-файлу в тексте не пиши — ' +
  'пересказывай словами («адрес исходного документа»), не по буквам. ' +
  'Служебные адреса и пути в тексте не пиши: ip-адреса (127.0.0.1) → ' +
  '«локальный адрес», каталоги (src/cli, docs/superpowers/specs) → ' +
  'описательно («каталог командной строки», «каталог документации»). ' +
  'Даты в формате год-месяц-день в тексте пиши по-русски: 9 ноября 2026 ' +
  'года. ' +
  'Пути к папкам и файлам в тексте запрещены — называй проект/документ по ' +
  'имени, путь — только в ссылке. ' +
  'Осмысленные числа, лимиты и проценты сохраняй цифрами точно (2 МБ, ' +
  '3 секунды); наборы цифр без содержательного смысла (версии зависимостей ' +
  'вида ^11.0.0, таймкоды) в пересказе опускай. ' +
  'Таблицы и fenced-блоки кода НЕ приходят в присланном тебе тексте — они ' +
  'механически изъяты и заменены маркерами вида ⟦CTN:N⟧, каждый на отдельной ' +
  'строке. Маркеры не трогай: сохраняй каждый маркер ровно одной отдельной ' +
  'строкой, не переводи, не транслитерируй, порядок маркеров сохраняй; ' +
  'пересказывать или придумывать таблицы и код не надо — они вернутся ' +
  'автоматически. Перед маркером можешь добавить одно предложение: «Ниже — ' +
  'таблица/схема, она в вкладке Контент». ' +
  'Внутренние ссылки (виды «§11 п. 5–6», «(2026-11-11)», упоминания файлов и ' +
  'разделов) заменяй описательной русской фразой («согласно плановой ' +
  'документации», «в дизайн-спецификации») и markdown-ссылкой [текст](URL), ' +
  'где URL — путь к исходному документу (путь-база указана в user-сообщении); ' +
  'в самом тексте URL не пиши. ' +
  'Не начинай фрагмент с повторения полученного контекста. ' +
  'Не создай и не пиши строки заголовков секций (строки, начинающиеся с #) — ' +
  'заголовки добавятся автоматически; пиши только содержимое. ' +
  'Верни только markdown.';

export interface AdaptSection {
  /** Текст заголовка секции; null — преамбула (до первого заголовка) или хвост длинной секции. */
  heading: string | null;
  /** Уровень H1–H6; null — у преамбулы. */
  level: number | null;
  /** Сырой markdown тела (без строки заголовка), ≤ MAX_CHUNK_CHARS, если это достижимо без разрыва кодового блока. */
  body: string;
  /** 0 — первый кусок секции (с заголовком при сборке), 1+ — допилы длинной секции. */
  part: number;
}

/**
 * Разбить документ на чанки для пересказа:
 *  - секция = от заголовка (любого уровня H1–H6) до следующего заголовка,
 *    всё до первого заголовка — преамбула (heading: null, идёт первой);
 *  - пустые секции (один заголовок без тела) не эмитятся;
 *  - секция длиннее MAX_CHUNK_CHARS режется по абзацам (границы — пустые
 *    строки ВНЕ кодовых блоков); ``` никогда не рассекается — ради этого
 *    абзац-границы ищутся по строкам с учётом фенс-состояния, а не split('\n\n').
 */
export function splitForAdapt(md: string): AdaptSection[] {
  const tree = parser.parse(md) as Root;

  interface RawSection {
    heading: string | null;
    level: number | null;
    start: number;
    end: number;
  }
  const raw: RawSection[] = [];
  let cur: { heading: string | null; level: number | null; start: number } = {
    heading: null,
    level: null,
    start: 0,
  };
  for (const node of tree.children as Content[]) {
    const start = node.position?.start.offset ?? 0;
    const end = node.position?.end.offset ?? start;
    if (node.type === 'heading') {
      raw.push({ ...cur, end: start });
      cur = { heading: headingText(node), level: node.depth, start: end };
    }
  }
  raw.push({ ...cur, end: md.length });

  const out: AdaptSection[] = [];
  for (const s of raw) {
    const body = md.slice(s.start, s.end).trim();
    if (body === '') continue;
    if (body.length <= MAX_CHUNK_CHARS) {
      out.push({ heading: s.heading, level: s.level, body, part: 0 });
      continue;
    }
    packParagraphs(body, MAX_CHUNK_CHARS).forEach((chunk, i) => {
      out.push({ heading: s.heading, level: s.level, body: chunk, part: i });
    });
  }
  return out;
}

/** Текст заголовка без разметки (concat текстовых детей). */
function headingText(node: Content): string {
  if (!('children' in node)) return '';
  return (node.children as { type: string; value?: unknown }[])
    .map((c) => (typeof c.value === 'string' ? c.value : ''))
    .join('')
    .trim();
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Нарезать тело секции на куски ≤ limit по абзацам; строки внутри ``` / ~~~
 * (GFM-fence, с отступом до 3 пробелов) — нерассекаемый атом: пустые строки
 * внутри кодового блока абзацами не считаются. Единственный случай перелёта
 * за limit — один «абзац» (например, кодовый блок) длиннее лимита: резать его
 * нельзя, он уезжает куском сам по себе.
 */
function packParagraphs(body: string, limit: number): string[] {
  const paragraphs: string[] = [];
  let cur: string[] = [];
  let fenceChar: string | null = null; // открытая код-фенс: ` или ~
  for (const line of body.split('\n')) {
    const fence = FENCE_RE.exec(line);
    if (fenceChar !== null) {
      cur.push(line);
      // закрывает фенс та же линия из >= тех же символов, пустая после отступа
      if (fence !== null && fence[1][0] === fenceChar && /^ {0,3}(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = null;
      }
      continue;
    }
    if (fence !== null) {
      cur.push(line);
      fenceChar = fence[1][0]!;
      continue;
    }
    if (/^[ \t]*$/.test(line)) {
      if (cur.length > 0) {
        paragraphs.push(cur.join('\n'));
        cur = [];
      }
      continue;
    }
    cur.push(line);
  }
  if (cur.length > 0) paragraphs.push(cur.join('\n'));

  const chunks: string[] = [];
  let acc = '';
  for (const p of paragraphs) {
    if (acc === '') {
      acc = p;
    } else if (acc.length + 2 + p.length <= limit) {
      acc += `\n\n${p}`;
    } else {
      chunks.push(acc);
      acc = p;
    }
  }
  if (acc !== '') chunks.push(acc);
  return chunks;
}

// ── статика в обход модели (v9): extract → маркеры → restore ─────────────────

/**
 * Маркер изъятого блока: ⟦CTN:N⟧ (U+27E6/U+27E7 — вне латиницы и обычной
 * пунктуации, транслитерации не подвержены; надёжность при этом обеспечивает
 * не алфавит, а восстановление СТРОГО по номеру).
 */
const CTN_MARKER = (n: number): string => `⟦CTN:${n}⟧`;
/** Строка-маркер целиком (trim-safe: ведущие/концевые пробелы допустимы). */
const CTN_LINE_RE = /^\s*⟦CTN:(\d+)⟧\s*$/;
/** Любое вхождение маркера (в т.ч. приклеенное к тексту) — для вычистки. */
const CTN_ANY_RE = /⟦CTN:\d+⟧/g;

/**
 * Правило о маркерах в user-сообщение чанка (дублирует system-правило рядом с
 * самим телом — дальше от начала контекста). Добавляется только в чанки, где
 * маркеры реально есть.
 */
export const STATIC_MARKER_RULE =
  'Маркеры ⟦CTN:N⟧ не трогай: сохраняй каждый ровно одной отдельной строкой, ' +
  'не переводи, не транслитерируй, порядок сохраняй; удалить маркер нельзя.';

export interface StaticExtraction {
  /** Тело секции, где статика заменена маркерами ⟦CTN:N⟧ (каждый с новой строки). */
  text: string;
  /** Исходные блоки в порядке появления: blocks[N-1] — содержимое маркера ⟦CTN:N⟧. */
  blocks: string[];
}

/** Строка-кандидат таблицы: (после ≤3 пробелов) начинается и/или кончается «|». */
function isTableRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') || t.endsWith('|');
}

/**
 * Separator-row GFM-таблицы: ячейки из тире с необязательными выравнивающими
 * «:», как минимум одна «|» (иначе «---» — setext/thematic break, не таблица).
 */
function isTableSeparator(line: string): boolean {
  const t = line.trim();
  if (!t.includes('|') || !t.includes('-')) return false;
  const inner = t.replace(/^\|/, '').replace(/\|$/, '');
  if (inner.trim() === '') return false;
  return inner
    .split('|')
    .every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/**
 * Вытащить из markdown-тела секции статику, НЕ подлежащую адаптации:
 *  - fenced-блоки ```/~~~ целиком, с info-string; закрытие — линия из того же
 *    символа длины ≥ открывающей (GFM), так ``` внутри ~~~ — содержимое;
 *    незакрытый фенс забирает текст до конца тела (контент не теряется);
 *  - GFM-таблицы: МАКСИМАЛЬНЫЙ блок подряд идущих табличных строк (с ведущим
 *    или завершающим «|»), содержащий separator-row НЕ на первой строке
 *    (первая — header). Без separator — это текст с «|», не таблица; таблица
 *    без ведущего/завершающего «|» (редкий GFM-вариант) не детектируется —
 *    унаследованное ограничение приемлемо: такая строка и в «Контент» не
 *    уходит отдельным блоком parsing-а UI тем же способом.
 * Пустые строки внутри таблицы невозможны (обрывают блок) — блок = таблица.
 * На месте каждого блока — маркер ⟦CTN:N⟧ отдельной строкой; N — порядок
 * появления (1-based). Тело без статики — identity.
 */
export function extractStaticBlocks(body: string): StaticExtraction {
  const lines = body.split('\n');
  const blocks: string[] = [];
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE_RE.exec(line);
    if (fence !== null) {
      const char = fence[1]![0]!;
      const minLen = fence[1]!.length;
      const closeRe = new RegExp(`^ {0,3}\\${char}{${minLen},}\\s*$`);
      const block = [line];
      i++;
      while (i < lines.length) {
        block.push(lines[i]!);
        i++;
        if (closeRe.test(block[block.length - 1]!)) break;
      }
      blocks.push(block.join('\n'));
      out.push(CTN_MARKER(blocks.length));
      continue;
    }
    if (isTableRow(line)) {
      let j = i;
      while (j < lines.length && isTableRow(lines[j]!)) j++;
      const run = lines.slice(i, j);
      const hasSeparator = run.slice(1).some(isTableSeparator);
      if (run.length >= 2 && hasSeparator) {
        blocks.push(run.join('\n'));
        out.push(CTN_MARKER(blocks.length));
        i = j;
        continue;
      }
    }
    out.push(line);
    i++;
  }
  return { text: out.join('\n'), blocks };
}

/**
 * Вернуть исходные блоки на место (после ответа модели). Строгий формат:
 * маркер засчитывается только как ОТДЕЛЬНАЯ строка (обрамляющие пробелы —
 * trim-safe); замена по номеру, а не по позициям. Деградации:
 *  (а) маркер пропал или приклеен к тексту → блок дописывается В КОНЕЦ куска
 *      в исходном порядке (контент не теряется);
 *  (б) лишние маркеры (номер вне диапазона/сгаллюцинирован) → удаляются;
 *  (в) дубликаты маркера → первое вхождение заменяется блоком, остальные
 *      удаляются (блок в единственном экземпляре).
 * Кусок собирается абзацным join'ом ('' → '\n\n'), поэтому обрамляющие
 * маркер пустые строки не удваиваются.
 */
export function restoreStaticBlocks(text: string, blocks: string[]): string {
  const placed = new Set<number>();
  const parts: string[] = [];
  let buf: string[] = [];
  const flush = (): void => {
    // приклеенные маркеры вычищаются; текст без маркеров проходит как есть
    parts.push(buf.join('\n').replace(CTN_ANY_RE, '').trim());
    buf = [];
  };
  for (const line of text.split('\n')) {
    const m = CTN_LINE_RE.exec(line);
    if (m === null) {
      buf.push(line);
      continue;
    }
    const n = Number(m[1]);
    if (n >= 1 && n <= blocks.length && !placed.has(n)) {
      placed.add(n);
      flush();
      parts.push(blocks[n - 1]!);
    }
    // дубликат/лишний маркер — строка просто выбрасывается, buf продолжается
  }
  flush();
  blocks.forEach((block, idx) => {
    if (!placed.has(idx + 1)) parts.push(block); // (а) недостающие — в конец
  });
  return parts.filter((p) => p !== '').join('\n\n');
}

/**
 * Ключ дискового кэша: файл (канон.) + его mtime + профиль/модель + версия
 * промпта. model в ключ уходит как `${profileId}/${model}`: смена активного
 * профиля — это другой пересказ, кэш профилей НЕ перетирается (spec §12.5).
 */
export function adaptCacheHash(
  realPath: string,
  mtimeMs: number,
  model: string,
  profileId = LEGACY_PROFILE_ID,
): string {
  return createHash('sha1')
    .update(`${realPath}\n${mtimeMs}\n${profileId}/${model}\np${PROMPT_VERSION}`)
    .digest('hex');
}

/**
 * Ключ дискового кэша для адаптации ПО КОНТЕНТУ (/api/adapt-text): путь файла
 * неизвестен редактору, поэтому в ключ вместо realPath+mtime идёт sha1 самого
 * контента. Версия промпта — общая с путейым ключом: правка промпта (любого
 * вида сообщения) инвалидирует обе ветки. Профиль — как в adaptCacheHash.
 */
export function adaptContentHash(
  content: string,
  model: string,
  profileId = LEGACY_PROFILE_ID,
): string {
  const digest = createHash('sha1').update(content).digest('hex');
  return createHash('sha1')
    .update(`${digest}\n${profileId}/${model}\np${PROMPT_VERSION}`)
    .digest('hex');
}

/** `%LOCALAPPDATA%/speed-read/adapt/<hash>.md` (home = resolveHome()). */
export function adaptCachePath(home: string, hash: string): string {
  return path.join(home, 'adapt', `${hash}.md`);
}

/**
 * Каталог per-section кэша: `home/adapt/sections`. Соседствует с doc-кэшем
 * (`home/adapt/<hash>.md`) — слой ниже, чтобы правка одной секции документа не
 * переадаптировала весь документ заново (приёмка 2026-11-14).
 */
export function sectionCacheDir(home: string): string {
  return path.join(home, 'adapt', 'sections');
}

/**
 * Ключ секции: `sha1(sha1(sectionBody) + profileId/model + sourcePath + 'p' + PROMPT_VERSION)`.
 * Хешируется ТОЛЬКО то, что влияет на вывод модели для одной секции:
 *  - sectionBody — тело чанка (сырой markdown, без строки заголовка:
 *    `renderAdapted` навешивает заголовок сам, модель его не видит);
 *  - profileId/model — другая модель ДРУГОГО профиля = другой пересказ, и
 *    переключение профиля не должно переадаптировать чужой кэш (v2, spec §12.5);
 *  - sourcePath — путь-база входит в user-сообщение и диктует ссылки на
 *    оригинал; поэтому content-режим (sourcePath='') НЕ коллизирует с
 *    path-режимом даже при идентичных телах (у них разный вывод — ссылки vs
 *    «ссылайся словами»);
 *  - PROMPT_VERSION — правка промпта инвалидирует секционные кэши.
 * Контекст предыдущего куска в ключ НЕ входит по построению: в кэш-режиме
 * каждая секция адаптируется НЕЗАВИСИМО (без prev-context) — иначе chained
 * контекст сделал бы вывод секции N зависимым от всех предшественников, и
 * правка любой из них переадаптировала бы хвост (см. adaptDocument).
 */
export function sectionCacheKey(
  sectionBody: string,
  model: string,
  sourcePath: string,
  profileId = LEGACY_PROFILE_ID,
): string {
  const digest = createHash('sha1').update(sectionBody).digest('hex');
  return createHash('sha1')
    .update(`${digest}\n${profileId}/${model}\n${sourcePath}\np${PROMPT_VERSION}`)
    .digest('hex');
}

/** Файл кэша одной секции: `sections/<key>.md`. */
export function adaptSectionCachePath(dir: string, key: string): string {
  return path.join(dir, `${key}.md`);
}

/** Прочитать кусок секции из кэша; null — промах (нет файла / не читается). */
function readSectionCache(dir: string, key: string): string | null {
  try {
    return fs.readFileSync(adaptSectionCachePath(dir, key), 'utf8');
  } catch {
    return null;
  }
}

let tmpSeq = 0;

/**
 * Атомарно записать кусок секции (tmp+rename — читатель не увидит полутралый
 * markdown), затем его же вернуть. Best-effort: недоступный state-каталог не
 * топит адаптацию (результат живёт в job'е и в doc-кэше), как writeAdaptCache
 * в app.ts. Своя реализация (не импорт из app.ts) — avoid adapt↔app cycle.
 */
function persistSectionCache(dir: string, key: string, content: string): void {
  const target = adaptSectionCachePath(dir, key);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${target}.${process.pid}.${tmpSeq++}.tmp`;
    try {
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, target);
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* мусора нет или уже убран */
      }
      throw e;
    }
  } catch {
    /* кэш — best-effort */
  }
}

// ── защитная постобработка эха ───────────────────────────────────────────────

/** Минимальный overlap, при котором повтор считается эхом (меньше — совпадение слов случайно). */
const MIN_ECHO_CHARS = 8;

/**
 * Вырезать из начала cur максимальный префикс, являющийся суффиксом prev
 * (дублирующий «хвост контекста», которым модель продолжает фрагмент):
 * перебор длин overlap от максимума до MIN_ECHO_CHARS, дубль режется до
 * первого расхождения. Перекрывание короче MIN_ECHO_CHARS — не резать
 * (совпадения союзов/окончаний нормальны), эха нет — вернуть cur нетронутым.
 * Ведущее «…» (маркер обрыва в переданном контексте) тоже снимается.
 */
export function stripLeadingEcho(prev: string, cur: string): string {
  if (prev === '' || cur === '') return cur;
  const head = cur.replace(/^[…]+\s*/, '');
  const max = Math.min(prev.length, head.length);
  for (let k = max; k >= MIN_ECHO_CHARS; k--) {
    if (head.slice(0, k) === prev.slice(-k)) {
      return head.slice(k).replace(/^[…\s]+/, '');
    }
  }
  return cur;
}

// ── защитная постобработка ведущего заголовка ────────────────────────────────

/** ATX-заголовок: до 3 пробелов отступа, 1–6 #, обязательный пробел после. */
const LEADING_HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/;
const BLANK_LINE_RE = /^[ \t]*$/;

/**
 * Вырезать ВЕДУЩИЕ markdown-заголовки из куска, возвращённого моделью
 * (защита: заголовок секции навешивает renderAdapted, модель его писать не
 * должна, но порождает — живая приёмка v2 дала два H1 подряд). Снимаются
 * пустые строки и подряд идущие строки-заголовки с начала куска (с leading
 * whitespace); всё, что дальше (заголовки внутри цитат/кода, «foo # bar»),
 * не трогается. Кусок без ведущих заголовков возвращается нетронутым.
 */
export function stripLeadingHeadings(text: string): string {
  const lines = text.split('\n');
  let i = 0;
  let stripped = false;
  for (;;) {
    while (i < lines.length && BLANK_LINE_RE.test(lines[i]!)) i++;
    if (i < lines.length && LEADING_HEADING_RE.test(lines[i]!)) {
      i++;
      stripped = true;
      continue;
    }
    break;
  }
  return stripped ? lines.slice(i).join('\n') : text;
}

// ── детерминированная русификация ISO-дат ────────────────────────────────────

/** Месяцы в родительном падеже (именительный в русских датах не читается). */
const MONTHS_GEN = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
] as const;

/**
 * ISO-дата ГГГГ-ММ-ДД в текстовой позиции: не является частью более длинного
 * слова/числа/номера версии (ни `1.2026-…`, ни `12026-…`), не continuation
 * пути или URL (слэш/дефис/двоеточие вокруг), не имя файла (`…-09.md`).
 */
const ISO_DATE_RE =
  /(?<![\w/\\:-])(?<!\d\.)(\d{4})-(\d{2})-(\d{2})(?![\w/\\:-])(?!\.\w)/g;

/** Одна текстовая (не code) позиция строки: замены ISO-дат. */
function humanizeDatesInSpan(s: string): string {
  return s.replace(
    ISO_DATE_RE,
    (match, y: string, mo: string, d: string) => {
      const month = Number(mo);
      const day = Number(d);
      if (month < 1 || month > 12 || day < 1 || day > 31) return match;
      return `${day} ${MONTHS_GEN[month - 1]} ${y} года`;
    },
  );
}

/** Строка: инлайн-код (`…`, длины runs backtick совпадают) — защищён, остальное — правим. */
function humanizeDatesInLine(line: string): string {
  let out = '';
  let pos = 0;
  const codeRe = /(`+)[\s\S]*?\1/g;
  for (;;) {
    const m = codeRe.exec(line);
    if (m === null) break;
    out += humanizeDatesInSpan(line.slice(pos, m.index));
    out += m[0];
    pos = m.index + m[0].length;
  }
  return out + humanizeDatesInSpan(line.slice(pos));
}

/**
 * ISO-даты «2026-11-09» в прозе → «9 ноября 2026 года» (именительный, месяц
 * со строчной, без ведущих нулей). Детерминированная страховка к правилу v4:
 * модели нельзя доверять «не оставить ли дат». Не трогает: ```/~~~ блоки,
 * инлайн-код, строки GFM-таблиц (| в начале), даты внутри путей/URL/имён
 * файлов (слэш, дефис-токены, расширения), невалидные даты («2026-13-45» —
 * как есть).
 */
export function humanizeIsoDates(text: string): string {
  const out: string[] = [];
  let fenceChar: string | null = null;
  for (const line of text.split('\n')) {
    const fence = FENCE_RE.exec(line);
    if (fenceChar !== null) {
      out.push(line);
      if (fence !== null && fence[1][0] === fenceChar && /^ {0,3}(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = null;
      }
      continue;
    }
    if (fence !== null) {
      out.push(line);
      fenceChar = fence[1][0]!;
      continue;
    }
    if (/^\s*\|/.test(line)) {
      out.push(line); // строка таблицы — не трогаем
      continue;
    }
    out.push(humanizeDatesInLine(line));
  }
  return out.join('\n');
}

// ── последовательный пересказ ────────────────────────────────────────────────

/**
 * Целевая точка вызова chatCompletion для одного джоба: активный профиль
 * (config.resolveProfile) + резолвнутый ключ. Поля v2 (profileId/style/…)
 * опциональны: v1-вызовы и тесты живут без них (openai, профиль 'default').
 * ВНИМАНИЕ: profile.key (источник секрета) СЮДА не попадает — только готовый
 * секрет `key`, живущий до конца джоба.
 */
export interface AdaptLlmTarget {
  baseUrl: string;
  model: string;
  /** секрет из key.resolveLlmKey; '' — без Authorization. */
  key: string;
  profileId?: string;
  style?: LlmProfileStyle;
  chatPath?: string;
  auth?: LlmAuth;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxTokens?: number;
}

/**
 * Опции инкрементального кэширования в adaptDocument.
 */
export interface AdaptCacheOpts {
  /**
   * Per-section кэш: перед LLM-прогодом секции ищутся в cacheDir по
   * `sectionCacheKey(body, model, sourcePath)`, хиты подставляются без вызова
   * gateway, промахи после успеха дописываются в кэш. Требует cacheDir.
   *
   * В кэш-режиме каждая секция адаптируется НЕЗАВИСИМО (контекст предыдущего
   * куска не отправляется): chained-контекст сделал бы вывод секции зависимым
   * от всех предшественников — правка первой секции переадаптировала бы весь
   * хвост, и per-section хеш был бы ложью. Trade-off «плавность стыков vs
   * инкрементальность» решён владельцем в пользу инкрементальности (spec §12):
   * секции имеют заголовки (их навешивает renderAdapted), промпт переживает
   * отсутствие контекста — правило «не начинай с повторения полученного
   * контекста» просто молчит, контекст в system-сообщении опционален.
   */
  useSectionCache?: boolean;
  /** Каталог секционных файлов (`sectionCacheDir(home)`); обязателен при useSectionCache. */
  cacheDir?: string;
}

/**
 * Пересекать секции строго последовательно (параллельные прогонки — вне этого
 * слоя): в chained-режиме (без кэша) каждой следующей передаётся хвост уже
 * адаптированного текста (PREV_CONTEXT_CHARS) — иначе связность между чанками
 * («он», «этот модуль») теряется. Хвост дописывается ОТДЕЛЬНЫМ АБЗАЦЕМ в
 * единственное system-сообщение (правила + контекст): LiteLLM отвергает
 * массив [system, system, user] («System message must be at the beginning»),
 * а вложенный в user-строку контекст модель принималась продолжать дословно
 * («…ие предназна…»). User — только чанк + путь-база. В кэш-режиме
 * (useSectionCache) контекст НЕ передаётся — каждая секция = независимый
 * вызов, см. AdaptCacheOpts.
 *
 * onProgress(d) вызывается после каждой готовой секции (job-стор в app.ts
 * обновляет doneSections); при включённом кэсе сразу после pre-pass'а
 * сообщается число хитов — UI видит мгновенный прогресс.
 * Никаких исключений: ошибка LLM возвращается как {ok:false, error} для плашки.
 */
export async function adaptDocument(
  sections: AdaptSection[],
  sourcePath: string,
  llm: AdaptLlmTarget,
  fetchImpl: LlmFetch,
  onProgress?: (done: number) => void,
  opts: AdaptCacheOpts = {},
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  const useCache = opts.useSectionCache === true;
  if (useCache && opts.cacheDir === undefined) {
    throw new Error('adaptDocument: useSectionCache без cacheDir');
  }
  /** профиль — часть кэш-ключа: switch профилей даёт разные секционные кэши. */
  const profileId = llm.profileId ?? LEGACY_PROFILE_ID;
  /** ключ → готовый кусок: хиты pre-pass'а + fresh-адапты (дедуп тел внутри прогона). */
  const resolved = new Map<string, string>();
  let done = 0;
  if (useCache) {
    // pre-pass: поднять все хиты ДО первого обращения к gateway —
    // doneSections стартует с числа неменявшихся секций (UI: мгновенный прогресс).
    for (const s of sections) {
      const key = sectionCacheKey(s.body, llm.model, sourcePath, profileId);
      if (!resolved.has(key)) {
        const hit = readSectionCache(opts.cacheDir!, key);
        if (hit === null) continue;
        resolved.set(key, hit);
      }
      done += 1; // дубль тела тоже секция — считается своей единицей прогресса
    }
    if (done > 0) onProgress?.(done);
  }
  /** ключи, разрешённые НЕ pre-pass'ом (fresh-адапт/его дубли) — считаются в прогрессе по ходу. */
  const fresh = new Set<string>();

  const texts: string[] = [];
  for (const s of sections) {
    const key = useCache ? sectionCacheKey(s.body, llm.model, sourcePath, profileId) : '';
    if (useCache && resolved.has(key)) {
      texts.push(resolved.get(key)!);
      if (fresh.has(key)) {
        done += 1; // duplicate тела уже заадаптированного в этом прогоне
        onProgress?.(done);
      }
      continue;
    }
    const prevTail = useCache ? '' : texts.join('\n\n').slice(-PREV_CONTEXT_CHARS);
    // статика (fenced-блоки, GFM-таблицы) изымается под маркеры ⟦CTN:N⟧ —
    // до модели она не доезжает, обратно возвращается дословно (v9);
    // эхо-стрижка — ДО restore: restore — собственная функция blocks,
    // вырезание эха не должно съесть уже вставленный блок.
    const { text: chunk, blocks } = extractStaticBlocks(s.body);
    let system = ADAPT_SYSTEM_PROMPT;
    if (prevTail !== '') {
      system +=
        '\n\nКонтекст предыдущего фрагмента для связности — НЕ повторяй и не ' +
        `продолжай его текст:\n…${prevTail}`;
    }
    const messages: ChatMessage[] = [
      { role: 'system', content: system },
      {
        role: 'user',
        // Путь-база пуста (/api/adapt-text: редактор не знает файл) — модели
        // говорится явно не ссылковаться: URL ей строить не из чего.
        content:
          (sourcePath === ''
            ? 'Путь к исходному документу недоступен — ссылайся на «исходный документ» словами, markdown-ссылок не ставь.'
            : `Путь-база для ссылок на оригинал: ${sourcePath}`) +
          `\n\n${chunk}` +
          // правило о маркерах — только в чанки, где маркеры реально есть
          (blocks.length > 0 ? `\n\n${STATIC_MARKER_RULE}` : ''),
      },
    ];
    try {
      const out = await chatCompletion({
        baseUrl: llm.baseUrl,
        model: llm.model,
        key: llm.key,
        timeoutMs: llm.timeoutMs,
        temperature: 0.3,
        messages,
        fetchImpl,
        // профиль v2: стиль/путь/авторизация/max_tokens — openai без этих
        // полей идёт прежним путём (дефолты в chatCompletion).
        ...(llm.style !== undefined ? { style: llm.style } : {}),
        ...(llm.chatPath !== undefined ? { chatPath: llm.chatPath } : {}),
        ...(llm.auth !== undefined ? { auth: llm.auth } : {}),
        ...(llm.headers !== undefined ? { headers: llm.headers } : {}),
        ...(llm.maxTokens !== undefined ? { maxTokens: llm.maxTokens } : {}),
      });
      const stripped = useCache ? out.trim() : stripLeadingEcho(prevTail, out.trim());
      const text = restoreStaticBlocks(stripped, blocks);
      texts.push(text);
      if (useCache) {
        // в кэш — кусок модели с возвращённой статикой (без заголовка):
        // секционный ключ хешится от сырого тела, а restore детерминирован по
        // blocks, поэтому восстановленный кусок — валидный кэш-объект;
        // renderAdapted применит stripLeadingHeadings/humanizeIsoDates при
        // каждой сборке
        persistSectionCache(opts.cacheDir!, key, text);
        resolved.set(key, text);
        fresh.add(key);
        done += 1;
        onProgress?.(done);
      } else {
        onProgress?.(texts.length);
      }
    } catch (e) {
      // kind в начало: плашка обязана назвать класс причины (timeout/http/…),
      // а не только текст ошибки. sanitizeDetail — второй барьер M2: detail
      // уходит в job.error, его читает пользователь в 500/status:error.
      const detail =
        e instanceof LlmError
          ? `${e.kind}: ${sanitizeDetail(e.message)}`
          : e instanceof Error
            ? `${e.name}: ${sanitizeDetail(e.message)}`
            : sanitizeDetail(String(e));
      return { ok: false, error: `секция ${texts.length + 1}/${sections.length}: ${detail}` };
    }
  }
  return { ok: true, content: renderAdapted(sections, texts) };
}

/** Собрать markdown из адаптированных кусков: заголовки секций — как были;
 * ведущие заголовки, выдуманные моделью, вырезаются (иначе два H1 подряд);
 * ISO-даты русифицируются детерминированно (humanizeIsoDates) — единая точка
 * перед сборкой контента, значит и перед записью в дисковый кэш. */
export function renderAdapted(sections: AdaptSection[], texts: string[]): string {
  const blocks = sections.map((s, i) => {
    const head =
      s.part === 0 && s.heading !== null && s.level !== null
        ? `${'#'.repeat(s.level)} ${s.heading}\n\n`
        : '';
    return head + humanizeIsoDates(stripLeadingHeadings(texts[i]));
  });
  return `${blocks.join('\n\n')}\n`;
}
