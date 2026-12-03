// Аудит качества адаптации: находит в ТЕЛЕ пересказа то, что нельзя читать вслух.
//   npx vite-node scripts/adapt-audit.ts <file.md>            — аудит адаптированной версии файла
//   npx vite-node scripts/adapt-audit.ts --text <path.md>     — аудит произвольного markdown
// Правила: проверяются только текстовые узлы markdown (не code fences, не inline code как «код»,
// НЕ таблицы — там пути/роуты разрешены). URL внутри markdown-ссылок не читается — не нарушение.
// v7: фенсированные блоки пересказываются ДОСЛОВНО (уходят в таб «Контент»), поэтому их
// содержимое (латиница, пути, ISO-даты в коде/схемах) нарушением НЕ является — walk пропускает
// узлы code/table целиком (SKIP_TYPES), точечно вне allowlist-аббревиатур латинские имена
// (Vite, React, …) в прозе поднимаются как нарушение в теле.
// v10-аудит (2026-11-16, разбор 46 нарушений): (1) заголовки НЕ источник — walk() на heading
// short-circuit'ит (возвращает текст заголовка как контекст, в детей не спускается, check()
// не вызывает); «vitest/staticHalt/end-card/references» найдены в ТЕЛЕ §7 — модель пересказывала
// абзацами термины из заголовков (латиница в кавычках как термин — нарушение, верно);
// (2) false positive по markdown-ссылкам отсутствует: check() вызывается только на text-узлах,
// URL живёт в n.url и в текст не попадает — отдельный strip не нужен; текст ссылки (читается
// вслух) проверяется правильно. С v11 в промпте: латиница запрещена без исключений, имена —
// кириллицей цельным словом (Orca → «Орка»), идентификаторы кода — только описанием.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

const arg = process.argv[2];
let text: string;
if (arg === '--text') text = readFileSync(process.argv[3], 'utf8');
else {
  const file = join(process.cwd(), arg);
  const home = process.env.LOCALAPPDATA ?? '';
  const s = JSON.parse(readFileSync(join(home, 'speed-read', 'server.json'), 'utf8'));
  const r = await fetch(`http://127.0.0.1:${s.port}/api/adapted?path=` + encodeURIComponent(file));
  const j: any = await r.json();
  if (r.status !== 200) { console.error('адаптированной версии нет:', r.status, JSON.stringify(j).slice(0, 120)); process.exit(2); }
  text = j.content;
}

const tree = unified().use(remarkParse).use(remarkGfm).parse(text);
const issues: { kind: string; where: string; snippet: string }[] = [];
const SKIP_TYPES = new Set(['code', 'table', 'definition', 'linkReference']);

type Node = { type: string; value?: string; url?: string; children?: Node[]; depth?: number };
function walk(n: Node, heading: string) {
  if (SKIP_TYPES.has(n.type)) return n.type === 'heading' ? (n.children?.map((c) => (c as Node).value ?? '').join('') || heading) : heading;
  if (n.type === 'heading') {
    // текст заголовков не читается пословно (живёт в хедере) — контекст, но не нарушение; в детей не идём
    return (n.children ?? []).map((c) => (c as Node).value ?? '').join('') || heading;
  }
  if (n.type === 'text' && n.value) check(n.value, heading);
  else if (n.type === 'inlineCode' && n.value) issues.push({ kind: 'инлайн-код', where: heading, snippet: n.value.slice(0, 60) });
  for (const c of n.children ?? []) heading = walk(c, heading) ?? heading;
  return heading;
}
// Латиница, разрешённая в ТЕЛЕ пересказа по промпту v7: тот же закрытый
// список аббревиатур + имена команд из правил промпта (валидатор не должен
// их поднимать; в тексте пересказа команд по v6/v7-правилу быть не должно,
// но аудит tolerent — помечаем только то, что реально нельзя читать вслух).
// Точечные имена библиотек/инструментов (Vite, React, TypeScript, vitest…)
// в allowlist НЕ входят: по v7 они транслитерируются, латиница в теле — нарушение.
const LATIN_ALLOW = new Set([
  'pdf', 'html', 'epub', 'xml', 'json', 'yaml', 'url', 'uri', 'http', 'https',
  'png', 'jpeg', 'svg', 'css', 'sql', 'ssd', 'ram', 'cpu', 'gpu', 'rgb',
  'sr', 'npm', 'git', 'js', 'ts', 'md',
]);
function check(s: string, where: string) {
  const push = (kind: string, m: RegExpMatchArray) => issues.push({ kind, where, snippet: (m[0] || '').slice(0, 60) });
  for (const m of s.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) push('iso-дата', m);
  for (const m of s.matchAll(/[A-Za-z]:[\\/][^\s,;)]+/g)) push('путь', m);
  for (const m of s.matchAll(/(?<![\w"])(?:\/[\w.-]+){2,}(?![\w"])/g)) if (!/^(https?|\/)\/?$/.test(m[0])) push('похоже на url/путь', m);
  for (const m of s.matchAll(/\b[A-Za-z][A-Za-z.+#-]{2,}\b/g)) if (!LATIN_ALLOW.has(m[0].toLowerCase())) push('латиница', m);
}
walk(tree as Node, '(до первого заголовка)');

const latins = issues.filter((i) => i.kind === 'латиница');
const dict: Record<string, string> = {};
for (const i of latins) dict[i.snippet] = (dict[i.snippet] || 0) + 1;

console.log(`проверок-нарушений: ${issues.length}`);
for (const kind of ['iso-дата', 'путь', 'похоже на url/путь', 'инлайн-код', 'латиница']) {
  const arr = issues.filter((i) => i.kind === kind);
  console.log(`\n${kind}: ${arr.length}`);
  const seen = new Map<string, string>();
  for (const i of arr.slice(0, 40)) if (!seen.has(i.snippet)) seen.set(i.snippet, i.where);
  for (const [snip, where] of seen) console.log(`  «${snip}» — в: ${where}`);
}
console.log('\nитог латиницы (топ):', Object.entries(dict).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([w, c]) => `${w}×${c}`).join(', '));
