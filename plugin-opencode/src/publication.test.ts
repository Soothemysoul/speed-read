import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { turnSourceId } from './core.ts';

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/idle.mjs', import.meta.url));

it('two plugin processes share retries, survive a lost POST response and respect legacy markers', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sr-capture-'));
  const spool = path.join(home, 'inbox-auto');
  const sourceId = turnSourceId('ses_test', 'msg_user');
  const posts: Record<string, unknown>[] = [];
  let healthVersion = '2';
  let receipt: 'missing' | 'drop' | 'valid' = 'missing';
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true, pid: process.pid, version: healthVersion }));
      return;
    }
    if (req.method === 'GET') {
      res.end(JSON.stringify({ items: [{ kind: 'answer', project: 'demo', adapt: false, sourceId: 'another-turn' }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    posts.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (receipt === 'drop') res.destroy();
    else res.end(JSON.stringify({ item: { id: 'one-id', sourceId: receipt === 'valid' ? sourceId : undefined } }));
  });
  const run = () => exec(process.execPath, [fixture], { timeout: 15_000, env: { ...process.env, SPEEDREAD_HOME: home, SR_FIXTURE_HOME: home } });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('test port missing');
    const setState = (version: string) => fs.writeFile(path.join(home, 'server.json'), JSON.stringify({ port: addr.port, version, pid: process.pid }));
    const md = path.join(spool, sourceId.replace(':', '-') + '.md');
    const attempts = async () => JSON.parse(await fs.readFile(md + '.meta.json', 'utf8')).attempts;
    await setState('2');
    const { stdout } = await run();
    expect(stdout).toContain('--source-id ' + sourceId);
    expect(posts).toHaveLength(0);
    expect(await attempts()).toBe(0);
    await setState('3');
    await run(); // live port still serves the older protocol
    expect(posts).toHaveLength(0);
    expect(await attempts()).toBe(0);
    healthVersion = '3';
    await run(); // receipt lacks sourceId
    expect(posts).toHaveLength(1);
    expect(await fs.readdir(spool)).not.toContain(path.basename(md) + '.pushed');
    receipt = 'drop';
    await run();
    expect(posts).toHaveLength(2);
    receipt = 'valid';
    await Promise.all([run(), run()]);
    expect(posts).toHaveLength(3);
    expect(posts[0]).toMatchObject({ sourceId, project: 'demo', adapt: true });
    expect(posts[2]).toEqual(posts[0]);
    await run();
    expect(posts).toHaveLength(3);
    expect((await fs.readdir(spool)).filter(f => f.endsWith('.md'))).toHaveLength(1);

    // Prior releases used an ISO date and session/assistant IDs in the spool.
    for (const name of await fs.readdir(spool)) await fs.unlink(path.join(spool, name));
    const old = path.join(spool, '2026-01-05-ses_test-msg_reply.md');
    await fs.writeFile(old, '# Legacy');
    await fs.writeFile(old + '.pushed', '{"id":"old"}');
    await run();
    expect(posts).toHaveLength(3);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(home, { force: true, recursive: true });
  }
}, 60_000);
