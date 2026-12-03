// Run one SDK-shaped idle delivery in its own plugin process.
import plugin from '../../index.ts';

if (!process.env.SPEEDREAD_HOME || process.env.SPEEDREAD_HOME !== process.env.SR_FIXTURE_HOME) {
  throw new Error('an isolated fixture home is required');
}

const sessionID = 'ses_test';
const messageID = 'msg_user';
const session = { id: sessionID, location: { directory: '/work/slot-2' } };
const hooks = {};
const input = { sessionID, messageID, metadata: { existing: true } };
const messages = [{ type: 'user', id: messageID }, { type: 'assistant', id: 'msg_reply', content: [{ type: 'text', text: 'Final text.' }] }];
let finish;
const idle = new Promise(resolve => { finish = resolve; });
const cleanup = await plugin.setup({
  location: { directory: session.location.directory, project: { canonical: '/repos/demo' } },
  options: { minWords: 0 },
  session: {
    get: async () => session,
    context: async () => messages,
    hook: async (name, fn) => { hooks[name] = fn; return { dispose: async () => {} }; },
  },
  event: {
    subscribe: async () => (async function* () {
      await hooks.prompt(input);
      const context = { sessionID, messages: [{ role: 'user', metadata: input.metadata }], system: [] };
      await hooks.context(context);
      console.log(context.system[0].text);
      yield { data: { sessionID } };
      finish();
    })(),
  },
});
await idle;
await cleanup();
