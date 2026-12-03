import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type {
  Root, Content, PhrasingContent, Definition, Image, ImageReference, Link, LinkReference,
} from 'mdast';
import { toHast } from 'mdast-util-to-hast';
import { toHtml } from 'hast-util-to-html';
import { defaultSchema, sanitize } from 'hast-util-sanitize';
import type { ReadingProgram, Reference, Section, Block, Word, BoundaryMode } from './types';
import { tokenizeRaw, mergeSymbolWords, mergeReferenceFrames } from './tokenize';

const parser = unified().use(remarkParse).use(remarkGfm);

export interface BuildOptions {
  boundary?: BoundaryMode; // default 'all'
}

function isBreakLevel(level: number, mode: BoundaryMode): boolean {
  if (mode === 'all') return true;
  if (mode === 'off') return false;
  return mode === 'h1' ? level === 1 : level <= 2;
}

/**
 * markdown-узел → SANITIZED HTML (spec §3 «rehype → sanitized HTML-string»). — C-1
 *
 * html внутри `.md` — НЕдовierenny: `sr README.md` чужого клонированного репозитория
 * есть основной сценарий инструмента. Здесь стоял allowDangerousHtml-проброс
 * raw-узлов со ссылкой на «R6 ledger: trusted local docs»; такого ruling в ledger
 * нет, а сценарий `<img src=x onerror=…>` → fetch('/api/recent') +
 * /api/doc?path=<любой .md/.txt на диске> читает файлы в origin 127.0.0.1:<port>.
 * Порядок: toHast(allowDangerousHtml) → sanitize (схема по умолчанию = GitHub)
 * → toHtml БЕЗ allowDangerousHtml, т.е. raw-узлы доходят до санитайзера и
 * режутся ИМ ИМ, а не пробрасываются.
 *
 * spec §6 «no silent loss»: если после sanitize от блока осталась пустая строка,
 * блок отдаёт ЗНАЧЕНИЕ узла экранированным <pre> — текст читается, разметка нет
 * (тесты закрепляют оба поведения).
 */
export function staticHtml(node: Content): string {
  const root: Root = { type: 'root', children: [node] };
  const clean = sanitize(toHast(root, { allowDangerousHtml: true }), defaultSchema);
  const html = toHtml(clean);
  if (html.trim() !== '') return html;
  const text = textOf(node);
  return text.trim() === '' ? html : `<pre>${escapeHtml(text)}</pre>`;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * C-1b (final review): allowlist схем для references. Ссылка `[x](javascript:…)`
 * до фильтра попадала в «Источники» как `<a href>`, и клик по ней выполнил бы
 * скрипт в origin сервера; `data:` — то же самое. Относительные url (без схемы)
 * разрешены: `docs/x.md`, `u1`, `#sec`.
 */
const ALLOWED_URL_SCHEMES: readonly string[] = ['http:', 'https:', 'mailto:'];

function urlAllowed(url: string): boolean {
  const m = /^([A-Za-z][A-Za-z0-9+.\-]*):/.exec(url.trim());
  return m === null || ALLOWED_URL_SCHEMES.includes(`${m[1].toLowerCase()}:`);
}

interface RefCtx {
  refs: Reference[];
  ids: Map<string, number>;
  /** B1 (final review): определения `[id]: url "title"` собраны ДО обхода, ключ — identifier */
  defs: Map<string, Definition>;
  /** секция, в которой идёт разбор (для Reference.sectionIdx, план 3.5 T2) */
  current: Section | null;
  /** параллельно refs: секция-владелица первого появления url */
  owners: (Section | null)[];
}

/** любой читаемый узел со значениями/детьми */
type Readable = Content | PhrasingContent;

function refId(ctx: RefCtx, url: string, title: string, kind: Reference['kind']): number {
  let n = ctx.ids.get(url);
  if (n === undefined) {
    n = ctx.refs.length + 1;
    // sectionIdx — сырой индекс секции-владелицы; финальная нумерация
    // (после фильтра пустых преамбул) проставляется в buildReadingProgram.
    // дедуп по url — ПЕРВОЕ вхождение выигрывает: kind/title/sectionIdx
    // повторной встречи НЕ объединяются (один url как link и как image —
    // редкость; иконку в табе «Ссылки» задаёт первое появление).
    ctx.refs.push({ url, title, kind, sectionIdx: 0 });
    ctx.owners.push(ctx.current);
    ctx.ids.set(url, n);
  }
  return n;
}

function pushWords(words: Word[], text: string): void {
  // tokenizeRaw, НЕ tokenizeWords: склейка чисто-символьных токенов — на
  // уровне БЛОКА (flushSink), т.к. pushWords вызывается по одной инлайн-ноде
  // («ref» и «!» — разные вызовы, а кадр обязан содержать букву — решение №4)
  const w = tokenizeRaw(text);
  if (w.length) words.push(...w);
}

/**
 * B1: цель ссылки — inline ([a](url)) или reference ([a][id], [id], [id][]).
 * null — у ссылки в reference-стиле нет определения (текст анкора остаётся, метки нет).
 * defTitle — title из определения; для inline не применяется (title = текст анкора —
 * поведение закреплено тестами Task-7).
 */
function linkTarget(n: Link | LinkReference, ctx: RefCtx): { url: string; defTitle: string | null } | null {
  if (n.type === 'link') return { url: n.url, defTitle: null };
  const def = ctx.defs.get(n.identifier);
  return def ? { url: def.url, defTitle: def.title ?? null } : null;
}

/** B1: url картинки — inline или из определения; null — если определения нет */
function imageTarget(n: Image | ImageReference, ctx: RefCtx): string | null {
  if (n.type === 'image') return n.url;
  return ctx.defs.get(n.identifier)?.url ?? null;
}

function walkPhrasing(nodes: (Content | PhrasingContent)[], out: Word[], ctx: RefCtx): void {
  for (const n of nodes) {
    switch (n.type) {
      case 'text': pushWords(out, n.value); break;
      case 'inlineCode': pushWords(out, n.value); break;
      case 'break': pushWords(out, ' '); break;
      case 'emphasis': case 'strong': case 'delete':
        walkPhrasing(n.children as (Content | PhrasingContent)[], out, ctx); break;
      case 'link': case 'linkReference': {
        const target = linkTarget(n, ctx);
        // B1: нет определения — сохраняем ТЕКСТ анкора, reference нет.
        // C-1b: запрещённая схема (javascript:, data:) — то же: анкор читается,
        // url НЕ регистрируется.
        // план 3.5 T2 (решение №6): меток [n] в потоке НЕТ — анкор остаётся
        // словом, ссылка живёт только в program.references.
        if (!target || !urlAllowed(target.url)) {
          walkPhrasing(n.children as (Content | PhrasingContent)[], out, ctx);
          break;
        }
        const before = out.length;
        const children = n.children as (Content | PhrasingContent)[];
        const only = children.length === 1 ? children[0] : null;
        if (only && (only.type === 'image' || only.type === 'imageReference')) {
          // ruling I-1: ссылка-обёртка картинки — ОДНА reference (url ссылки), src картинки не регистрируется
          const alt = (only as Image | ImageReference).alt ?? '';
          // ruling (b): title = alt || текст анкора || url — пустой alt не даёт пустой title
          refId(ctx, target.url, alt || textOf(n) || target.url, 'link');
          if (alt) pushWords(out, alt);
          break;
        }
        const single = children.length === 1 && children[0].type === 'text'
          ? (children[0] as { value: string }).value : null;
        walkPhrasing(children, out, ctx);
        const anchor = children.map(textOf).join('');
        if (single !== null && single === target.url) {
          // autolink: голый URL в поток не попадает (его нечего читать вслух),
          // ссылка — в references. Пустой анкор — то же: in-flow ничего.
          out.splice(before, out.length - before);
          refId(ctx, target.url, target.url, 'link');
        } else {
          refId(ctx, target.url, target.defTitle || anchor || target.url, 'link');
        }
        break;
      }
      case 'image': case 'imageReference': {
        const url = imageTarget(n, ctx);
        const alt = n.alt ?? '';
        if (url === null || !urlAllowed(url)) { // B1/C-1b: alt в поток, reference нет
          if (alt) pushWords(out, alt);
          break;
        }
        if (alt) pushWords(out, alt);
        const defTitle = n.type === 'imageReference' ? ctx.defs.get(n.identifier)?.title ?? null : null;
        refId(ctx, url, defTitle || alt || url, 'image');
        break;
      }
      default: {
        // ruling I-2 (уточнён final review B2): walkPhrasing принимает ТОЛЬКО phrasing-детей
        // paragraph|listItem|blockquote; сами контейнеры и их block-детей (list, code, table, html,
        // вложенный blockquote) разбирает ЕДИНЫЙ блок-обход walkBlocks — здесь рекурсия не нужна
        // (иначе контейнер обработался бы дважды).
        break;
      }
    }
  }
}

function paragraphToWords(nodes: (Content | PhrasingContent)[], ctx: RefCtx): Word[] {
  const out: Word[] = [];
  walkPhrasing(nodes, out, ctx);
  return out;
}

/**
 * @internal Точка входа для юнит-теста защитной ветки B1: remark парсит
 * `[a][id]` в linkReference ТОЛЬКО когда определение существует, поэтому
 * «ссылка без определения» достижима лишь на синтетическом дереве.
 */
export function __test_walkPhrasing(
  nodes: (Content | PhrasingContent)[], defs: Map<string, Definition> = new Map(),
): { words: Word[]; refs: Reference[] } {
  const ctx: RefCtx = { refs: [], ids: new Map(), defs, current: null, owners: [] };
  const words: Word[] = [];
  walkPhrasing(nodes, words, ctx);
  return { words, refs: ctx.refs };
}

function textOf(node: Readable): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  if ('children' in node) return (node.children as Readable[]).map(textOf).join('');
  return '';
}

interface Sink { blocks: Block[]; buf: Word[] }

function flushSink(s: Sink): void {
  // решение №4 (склейка символов): область склейки — весь блок, а не один
  // pushWords-вызов (текстовые ноды дробятся инлайн-разметкой: «ref» + «!»),
  // поэтому чисто-символьные кадры склеиваем на выходе блока. Поверх —
  // паттерн-склейка ссылок и инвариант «кадр с буквой» (приёмка 3.5,
  // 2026-11-11): тоже блок-уровневая, порядок mergeSymbolWords → mergeReferenceFrames.
  // Находка ревью 3.5 №1 (BLOCKER): склейка может НЕ оставить слов (абзац из
  // «—»/«…»/«→») — пустой words-блок эмитить нельзя: вызывающий цикл лезет в
  // words[0] (×1.3/×2.5), получался TypeError → рендер-краш Reader и CLI.
  if (s.buf.length) {
    const words = mergeReferenceFrames(mergeSymbolWords(s.buf));
    if (words.length > 0) s.blocks.push({ kind: 'words', words });
    s.buf = [];
  }
}

/**
 * B2 (final review) / ruling T7 round-2 (a) + I-2: ЕДИНЫЙ рекурсивный обход блоков.
 * paragraph → накапливает слова; code|table|html → flush + свой static-блок;
 * blockquote|list|listItem → РЕКУРСИВНО те же дети на уровне блоков (иначе list/code/table
 * внутри цитаты и blockquote внутри пункта молча терялись — spec §6);
 * heading|thematicBreak|definition — в чтение не входят.
 */
function walkBlocks(nodes: Content[], sink: Sink, ctx: RefCtx): void {
  for (const n of nodes) {
    switch (n.type) {
      case 'paragraph':
        sink.buf.push(...paragraphToWords(n.children as (Content | PhrasingContent)[], ctx));
        break;
      case 'code': case 'table': case 'html':
        flushSink(sink);
        sink.blocks.push({ kind: 'static', html: staticHtml(n) });
        break;
      case 'blockquote': case 'list': case 'listItem':
        walkBlocks((n as { children: Content[] }).children, sink, ctx);
        break;
      default:
        break; // heading, thematicBreak, definition — не читаются
    }
  }
}

/**
 * Блоки одного верхнеуровневого узла; накопитель свой на узел ⇒ каждый абзац даёт
 * свой words-блок (множители ×1.3/×2.5 навешивает вызывающий цикл), а весь список или
 * вся цитата — один words-блок, разрываемый static-вставками.
 */
function blocksOf(node: Content, ctx: RefCtx): Block[] {
  const sink: Sink = { blocks: [], buf: [] };
  walkBlocks([node], sink, ctx);
  flushSink(sink);
  return sink.blocks;
}

/** B1: собираем link/image определения (в т.ч. вложенные в цитаты/списки) в map по identifier. */
function collectDefinitions(nodes: Content[], map: Map<string, Definition>): void {
  for (const n of nodes) {
    if (n.type === 'definition') {
      if (!map.has(n.identifier)) map.set(n.identifier, n); // CommonMark: первое определение выигрывает
    } else if ('children' in n) {
      collectDefinitions(n.children as Content[], map);
    }
  }
}

export function buildReadingProgram(md: string, opts: BuildOptions = {}): ReadingProgram {
  const boundary = opts.boundary ?? 'all';
  const tree = parser.parse(md) as Root;
  const defs = new Map<string, Definition>();
  collectDefinitions(tree.children as Content[], defs); // B1: до обхода — ссылки резолвятся в walkPhrasing
  const ctx: RefCtx = { refs: [], ids: new Map(), defs, current: null, owners: [] };
  const sections: Section[] = [];
  let current: Section = { heading: null, level: 0, break: false, blocks: [] };
  sections.push(current);
  ctx.current = current;

  for (const node of tree.children) {
    if (node.type === 'heading') {
      const level = node.depth;
      const heading = textOf(node);
      current = { heading, level, break: isBreakLevel(level, boundary), blocks: [] };
      sections.push(current);
      ctx.current = current;
      continue;
    }
    // paragraph|list|blockquote → слова, table|code|html → static (один обход walkBlocks)
    for (const b of blocksOf(node, ctx)) {
      if (b.kind === 'words') {
        b.words[0].pauseAfter *= 1.3;
        const lastWord = b.words[b.words.length - 1];
        lastWord.pauseAfter = Math.max(lastWord.pauseAfter, 2.5);
      }
      current.blocks.push(b);
    }
  }

  const firstH1 = sections.find((s) => s.level === 1)?.heading ?? 'Документ';
  const wordCount = sections.reduce(
    (n, s) => n + s.blocks.reduce((m, b) => m + (b.kind === 'words' ? b.words.length : 0), 0), 0);

  // план 3.5 T2 (решение №6): финальная секция «Источники» упразднён —
  // ссылки живут только в program.references (UI-таб «Ссылки»).
  const finalSections = sections.filter((s) => s.blocks.length > 0 || s.heading !== null);
  // sectionIdx — в терминах ФИНАЛЬНОГО массива секций (пустая преамбула могла
  // отфильтроваться); reference-владелица вне финала (преамбула без слов,
  // autolink/пустой анкор) → 0.
  const references = ctx.refs.map((r, i) => {
    const idx = ctx.owners[i] ? finalSections.indexOf(ctx.owners[i]!) : 0;
    return { ...r, sectionIdx: Math.max(0, idx) };
  });

  return {
    sections: finalSections,
    references,
    meta: { title: firstH1, wordCount },
  };
}
