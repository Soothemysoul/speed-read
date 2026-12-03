// Генератор страницы сравнения оригинал↔адаптированный (артефакт приёмки; dist/web в gitignore).
//   npx vite-node scripts/compare-page.ts <file.md>
// Пишет dist/web/compare.html + compare-data.js + compare-assets.css.
// Требует живой демон с готовой адаптированной версией: sr <file> --adapt (дождаться «✓»).
// Выравнивание — по секциям: заголовок (#…) начало секции; секции пары по нормализованному
// тексту заголовка (LLM заголовки сохраняет), внутри — параллельные колонки блоков.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { toHast } from 'mdast-util-to-hast';
import { toHtml } from 'hast-util-to-html';

const file = process.argv[2];
if (!file) throw new Error('usage: compare-page.ts <file.md>');
const abs = join(process.cwd(), file);

const home = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'speed-read') : join(homedir(), '.local', 'state', 'speed-read');
const md = readFileSync(abs, 'utf8');
const s = JSON.parse(readFileSync(join(home, 'server.json'), 'utf8'));
const r = await fetch(`http://127.0.0.1:${s.port}/api/adapted?path=` + encodeURIComponent(abs));
const j: any = await r.json();
if (r.status !== 200 || !j.content) { console.error('адаптированной версии нет:', r.status, JSON.stringify(j).slice(0, 140)); process.exit(1); }
const adapted: string = j.content;

const parser = unified().use(remarkParse).use(remarkGfm);
const render = (t: string): string => toHtml(toHast(parser.parse(t), { allowDangerousHtml: false }), { allowDangerous: false });

type Sec = { h: string; hKey: string; blocks: string[] };
function sections(t: string): Sec[] {
  const out: Sec[] = [];
  let cur: Sec = { h: '', hKey: '', blocks: [] };
  for (const b of t.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean)) {
    const m = b.match(/^(#{1,6})\s+(.*)$/s);
    if (m) { if (cur.blocks.length || cur.h) out.push(cur); cur = { h: m[2].trim(), hKey: normH(m[2]), blocks: [] }; }
    else cur.blocks.push(b);
  }
  if (cur.blocks.length || cur.h) out.push(cur);
  return out;
}
const normH = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const os_ = sections(md), as_ = sections(adapted);
// биндинг секций: точный hKey, потом нечёткий (префикс 12 симв)
const usedA = new Array(as_.length).fill(false);
type Pair = { o: number | null; a: number | null };
const pairs: Pair[] = [];
for (let i = 0; i < os_.length; i++) {
  let k = as_.findIndex((x, idx) => !usedA[idx] && x.hKey === os_[i].hKey);
  if (k === -1) k = as_.findIndex((x, idx) => !usedA[idx] && x.hKey && os_[i].hKey && (x.hKey.startsWith(os_[i].hKey.slice(0, 12)) || os_[i].hKey.startsWith(x.hKey.slice(0, 12))));
  if (k >= 0) usedA[k] = true;
  pairs.push({ o: i, a: k >= 0 ? k : null });
}
for (let a = 0; a < as_.length; a++) if (!usedA[a]) pairs.push({ o: null, a });
pairs.sort((x, y) => (x.o ?? os_.length) - (y.o ?? os_.length));

const data = {
  file: abs, generated: new Date().toISOString(),
  counts: { orig: os_.length, adapt: as_.length, matched: pairs.filter((p) => p.o !== null && p.a !== null).length },
  pairs: pairs.map((p) => ({
    oh: p.o !== null ? os_[p.o].h : as_[p.a!].h,
    lost: p.a === null, added: p.o === null,
    L: p.o !== null ? os_[p.o].blocks.map(render) : [],
    R: p.a !== null ? as_[p.a].blocks.map(render) : [],
  })),
};
const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>сравнение — ${abs.split(/[\\/]/).pop()}</title>
<link rel="stylesheet" href="compare-assets.css"></head><body>
<div id="bar"><b id="fn"></b><span id="stat"></span></div>
<main id="root"></main>
<script src="compare-data.js"></script><script src="compare-page.js"></script></body></html>`;
writeFileSync(join(process.cwd(), 'dist', 'web', 'compare.html'), html);
writeFileSync(join(process.cwd(), 'dist', 'web', 'compare-data.js'), 'window.COMPARE=' + JSON.stringify(data) + ';');
writeFileSync(join(process.cwd(), 'dist', 'web', 'compare-page.js'), `const d=window.COMPARE;
document.getElementById('fn').textContent=d.file;
document.getElementById('stat').textContent='секции: оригинал '+d.counts.orig+' · адаптир. '+d.counts.adapt+' · сведено '+d.counts.matched;
const root=document.getElementById('root');
for(const p of d.pairs){
  const sec=document.createElement('section');sec.className='sec'+(p.lost?' lost':'')+(p.added?' added':'');
  const head=document.createElement('h2');head.textContent=(p.oh||'(без заголовка)')+(p.lost?' — нет в адаптированном!':p.added?' — добавлено ИИ':'');sec.appendChild(head);
  const g=document.createElement('div');g.className='grid';
  const l=document.createElement('div'),r=document.createElement('div');
  p.L.forEach(h=>{const x=document.createElement('div');x.className='blk';x.innerHTML=h;l.appendChild(x)});
  p.R.forEach(h=>{const x=document.createElement('div');x.className='blk';x.innerHTML=h;r.appendChild(x)});
  g.append(l,r);sec.appendChild(g);root.appendChild(sec);
}`);
writeFileSync(join(process.cwd(), 'dist', 'web', 'compare-assets.css'), `:root{color-scheme:dark}body{margin:0;font:14px/1.55 system-ui;background:#0b0d10;color:#c9d3de}
#bar{position:sticky;top:0;display:flex;gap:18px;align-items:baseline;padding:10px 16px;background:#12161b;border-bottom:1px solid #232a33;z-index:5;font-size:12px}
main{padding:14px}.sec{margin-bottom:26px}h2{font-size:13px;color:#8a97a5;border-bottom:1px dashed #232a33;padding-bottom:4px}
.sec.lost h2{color:#e05555}.sec.added h2{color:#e8a33d}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.grid>div{min-width:0}
.blk{border:1px solid #1d242c;border-radius:8px;padding:8px 12px;margin:0 0 8px;background:#101418;overflow-wrap:break-word}
.blk td,.blk th{border:1px solid #2a333d;padding:2px 8px;font-size:12.5px}.blk pre{margin:4px 0;font-size:12px;overflow-x:auto}
.blk :first-child{margin-top:0}.blk :last-child{margin-bottom:0}`);
console.log(`compare готов: http://127.0.0.1:${s.port}/compare.html`, data.counts);
