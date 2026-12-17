import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import plugin from '../index.ts';

it.each(['disabled', 'on-demand'])('honors %s in hooks, capture, and pending deliveries', async markerName => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sr-plugin-switch-'));
  const spool = path.join(home, 'inbox-auto');
  const marker = path.join(home, markerName);
  const pending = path.join(spool, 'pending.md');
  await fs.mkdir(spool);
  await fs.writeFile(pending, '# Pending');
  await fs.writeFile(marker, '');
  vi.stubEnv('SPEEDREAD_HOME', home);
  const hooks: Record<string, (input: unknown) => void> = {};
  const sessionID = 'ses_test';
  const messageID = 'msg_first';
  const session = { id: sessionID, location: { directory: '/work/demo' } };
  const get = vi.fn(async () => session);
  let disableInContext = true;
  const context = async () => {
    if (disableInContext) await fs.writeFile(marker, '');
    return [{ type: 'user', id: messageID }, { type: 'assistant', id: 'msg_reply', content: [{ type: 'text', text: 'Final text.' }] }];
  };
  let done!: () => void;
  let fail!: (e: unknown) => void;
  const finished = new Promise<void>((resolve, reject) => { done = resolve; fail = reject; });
  const instructions = () => {
    const input = { sessionID, messageID, metadata: {} };
    hooks.prompt!(input);
    const ctx = { sessionID, messages: [{ role: 'user', metadata: input.metadata }], system: [] };
    hooks.context!(ctx);
    return ctx.system;
  };
  const event = { data: { sessionID } };
  const ctx = {
    location: { directory: session.location.directory, project: { canonical: '/repos/demo' } },
    options: { minWords: 0 },
    session: { get, context, hook: async (name: string, fn: (input: unknown) => void) => {
      hooks[name] = fn;
      return { dispose() {} };
    } },
    event: { subscribe: async () => (async function* () {
      try {
        expect(instructions()).toEqual([]);
        yield event;
        expect(get).not.toHaveBeenCalled();
        expect(await fs.readdir(spool)).toEqual(['pending.md']);
        await fs.unlink(marker);
        expect(instructions()).toHaveLength(1);
        yield event; // disable while waiting for session.context()
        expect((await fs.readdir(spool)).filter(f => f.endsWith('.md'))).toEqual(['pending.md']);
        await fs.unlink(marker);
        disableInContext = false;
        yield event;
        expect((await fs.readdir(spool)).filter(f => f.endsWith('.md'))).toHaveLength(2);
        done();
      } catch (e) { fail(e); }
    })() },
  };
  try {
    const cleanup = await plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0]);
    try { await finished; } finally { await cleanup?.(); }
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(home, { force: true, recursive: true });
  }
});
