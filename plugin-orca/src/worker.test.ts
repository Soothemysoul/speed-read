// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { createAdaptBridge, type AdaptPoster } from './adapt'

const CONTEXT = {
  branch: 'main',
  displayName: 'speed-read',
  terminals: [
    { id: 't1', title: 'Shell' },
    { id: 't2', title: 'Agent' }
  ]
}

test('`speed-read.last` types `sr --last` into the first terminal', async () => {
  const host = mockHost({
    results: { 'workspace.readContext': CONTEXT, 'terminal.sendText': { accepted: true } }
  })
  const worker = await mountWorker(main, { host })
  const result = await worker.command('speed-read.last')
  assert.match(String(result), /sr --last/)
  assert.deepEqual(host.callsOf('terminal.sendText'), [
    { terminalId: 't1', text: 'sr --last', enter: true }
  ])
  await worker.deactivate()
})

test('`speed-read.last-adapted` appends --adapt', async () => {
  const host = mockHost({
    results: { 'workspace.readContext': CONTEXT, 'terminal.sendText': { accepted: true } }
  })
  const worker = await mountWorker(main, { host })
  await worker.command('speed-read.last-adapted')
  assert.deepEqual(host.callsOf('terminal.sendText'), [
    { terminalId: 't1', text: 'sr --last --adapt', enter: true }
  ])
  await worker.deactivate()
})

test('no terminals: the command answers with a notice, nothing is typed', async () => {
  const host = mockHost({
    results: {
      'workspace.readContext': { branch: 'main', displayName: 'speed-read', terminals: [] }
    }
  })
  const worker = await mountWorker(main, { host })
  const result = String(await worker.command('speed-read.last'))
  assert.match(result, /нет терминалов/i)
  assert.deepEqual(host.callsOf('terminal.sendText'), [])
  await worker.deactivate()
})

test('no focused workspace: the command answers with a notice', async () => {
  const host = mockHost({ results: { 'workspace.readContext': null } })
  const worker = await mountWorker(main, { host })
  const result = String(await worker.command('speed-read.last'))
  assert.match(result, /нет активного workspace/i)
  assert.deepEqual(host.callsOf('terminal.sendText'), [])
  await worker.deactivate()
})

// ── worker-мост двухрежимного чтения (src/adapt.ts) ──────────────────────────

/** Мост с инъекцией fs/fetch/timer: без диска и сети. dispose() глушит
 *  фоновый poll-цикл (abort сигнала) — иначе поллинг переживает тест. */
type BridgeHarness = {
  bridge: ReturnType<typeof createAdaptBridge>
  posts: { event: string; payload: unknown }[]
  fetchCalls: string[]
  controller: AbortController
  ctx: { post: AdaptPoster; signal: AbortSignal }
  dispose(): void
}

function makeBridge(opts: {
  serverJson?: string | null
  /** ответы fetch'у по порядку вызовов; последний ответ повторяется. */
  replies: Array<{ status: number; body: unknown }>
}): BridgeHarness {
  const posts: { event: string; payload: unknown }[] = []
  const fetchCalls: string[] = []
  let call = 0
  const controller = new AbortController()
  const bridge = createAdaptBridge({
    stateDir: () => '/fake/home',
    readStateFile: (file) => (file.endsWith('server.json') ? (opts.serverJson ?? null) : null),
    fetchImpl: (async (url: unknown) => {
      const reply = opts.replies[Math.min(call, opts.replies.length - 1)]
      call += 1
      fetchCalls.push(String(url))
      return {
        status: reply.status,
        ok: reply.status >= 200 && reply.status < 300,
        json: async () => reply.body
      }
    }) as unknown as typeof globalThis.fetch,
    // макротаска на цикл (setTimeout, а не resolved promise): микротаск-луп
    // заголоднил бы таймеры теста; сигнал уважаем — как живой defaultSleep.
    sleepImpl: (ms, signal) =>
      new Promise<'slept' | 'aborted'>((resolve) => {
        const onAbort = (): void => {
          clearTimeout(timer)
          resolve('aborted')
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve('slept')
        }, Math.max(ms, 1))
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    pollMs: 1,
    timeoutMs: 60_000
  })
  const ctx = {
    post: ((event: 'adapt-progress' | 'adapt-ready' | 'adapt-error', payload: unknown) => {
      posts.push({ event, payload })
    }) as unknown as AdaptPoster,
    signal: controller.signal
  }
  return {
    bridge,
    posts,
    fetchCalls,
    controller,
    ctx,
    dispose: () => controller.abort()
  }
}

/** Ждёт, пока фоновый poll-цикл дойдёт до указанного события. */
async function settle(h: BridgeHarness, event: string): Promise<void> {
  for (let i = 0; i < 50 && !h.posts.some((p) => p.event === event); i += 1) {
    await new Promise((r) => setTimeout(r, 1))
  }
}

test('adapt: server.json отсутствует → no_daemon, fetch не трогается', async () => {
  const h = makeBridge({ serverJson: null, replies: [] })
  const out = await h.bridge.request('DOC', h.ctx)
  assert.deepEqual(out, { state: 'error', error: 'no_daemon' })
  assert.equal(h.fetchCalls.length, 0)
})

test('adapt: 503 no_llm_config прокидывается как ошибка', async () => {
  const h = makeBridge({
    serverJson: '{"port":54321,"pid":1,"version":"1"}',
    replies: [{ status: 503, body: { error: 'no_llm_config' } }]
  })
  const out = await h.bridge.request('DOC', h.ctx)
  assert.deepEqual(out, { state: 'error', error: 'no_llm_config' })
})

test('adapt: 200 кэш-хит сразу ready, поллинга нет', async () => {
  const h = makeBridge({
    serverJson: '{"port":54321,"pid":1,"version":"1"}',
    replies: [{ status: 200, body: { content: 'АДАПТ' } }]
  })
  const out = await h.bridge.request('DOC', h.ctx)
  assert.deepEqual(out, { state: 'ready', content: 'АДАПТ' })
  assert.equal(h.fetchCalls.length, 1)
  // второй запрос того же контента — из памяти worker'а, fetch молчит
  const again = await h.bridge.request('DOC', h.ctx)
  assert.deepEqual(again, { state: 'ready', content: 'АДАПТ' })
  assert.equal(h.fetchCalls.length, 1)
})

test('adapt: happy 202→adapting→ready — started, потом события progress/ready, кэш без fetch', async () => {
  const h = makeBridge({
    serverJson: '{"port":54321,"pid":1,"version":"1"}',
    replies: [
      { status: 202, body: { jobId: 'j1', done: 0, total: 2 } },
      { status: 200, body: { status: 'adapting', done: 1, total: 2 } },
      { status: 200, body: { status: 'ready', content: 'АДАПТ-текст' } }
    ]
  })
  const out = await h.bridge.request('DOC', h.ctx)
  assert.deepEqual(out, { state: 'started', jobId: 'j1', done: 0, total: 2 })
  await settle(h, 'adapt-ready')
  assert.deepEqual(h.posts.map((p) => p.event), ['adapt-progress', 'adapt-ready'])
  assert.deepEqual(h.posts[0].payload, { jobId: 'j1', done: 1, total: 2 })
  assert.deepEqual(h.posts[1].payload, { jobId: 'j1' })
  // результат в кэше worker'а: adapt-result отдаёт его БЕЗ нового fetch
  const before = h.fetchCalls.length
  const got = await h.bridge.request('DOC', h.ctx)
  assert.deepEqual(got, { state: 'ready', content: 'АДАПТ-текст' })
  assert.equal(h.fetchCalls.length, before)
})

test('adapt: job error → adapt-error с detail; повторный request перезапускает', async () => {
  const h = makeBridge({
    serverJson: '{"port":54321,"pid":1,"version":"1"}',
    replies: [
      { status: 202, body: { jobId: 'j1', done: 0, total: 2 } },
      { status: 200, body: { status: 'error', detail: 'gateway 500' } },
      { status: 202, body: { jobId: 'j2', done: 0, total: 2 } }
    ]
  })
  await h.bridge.request('DOC', h.ctx)
  await settle(h, 'adapt-error')
  assert.deepEqual(h.posts, [{ event: 'adapt-error', payload: { jobId: 'j1', detail: 'gateway 500' } }])
  const again = await h.bridge.request('DOC', h.ctx)
  assert.deepEqual(again, { state: 'started', jobId: 'j2', done: 0, total: 2 })
  h.dispose() // второй poll-цикл навсегда остался бы на «202»-ответе
})

test('adapt: один поллинг на контент — повторный started НЕ POSTит второй job', async () => {
  const h = makeBridge({
    serverJson: '{"port":54321,"pid":1,"version":"1"}',
    replies: [
      { status: 202, body: { jobId: 'j1', done: 0, total: 5 } },
      { status: 200, body: { status: 'adapting', done: 1, total: 5 } },
      { status: 200, body: { status: 'adapting', done: 2, total: 5 } }
    ]
  })
  const first = await h.bridge.request('DOC', h.ctx)
  assert.equal(first.state, 'started')
  await settle(h, 'adapt-progress')
  const dup = await h.bridge.request('DOC', h.ctx)
  assert.deepEqual(dup, { state: 'started', jobId: 'j1', done: 1, total: 5 })
  assert.equal(h.fetchCalls.filter((u) => u.endsWith('/api/adapt-text')).length, 1)
  h.dispose()
})

test('adapt: closed panel (abort) прекращает поллинг', async () => {
  const h = makeBridge({
    serverJson: '{"port":54321,"pid":1,"version":"1"}',
    replies: [
      { status: 202, body: { jobId: 'j1', done: 0, total: 5 } },
      { status: 200, body: { status: 'adapting', done: 1, total: 5 } }
    ]
  })
  h.bridge.request('DOC', h.ctx).catch(() => undefined)
  await settle(h, 'adapt-progress')
  h.controller.abort()
  await new Promise((r) => setTimeout(r, 10))
  const before = h.fetchCalls.length
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.fetchCalls.length, before)
})

test('worker activate: панель plugin.request("adapt-text") доходит до моста (no_daemon через env)', async () => {
  // живой activate: мост с дефолтными deps, home — временный каталог без server.json
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-adapt-'))
  const prev = process.env.SPEEDREAD_HOME
  process.env.SPEEDREAD_HOME = dir
  try {
    const worker = await mountWorker(main, { host: mockHost({}) })
    const out = (await worker.request('adapt-text', { content: 'DOC' })) as { state: string; error?: string }
    assert.deepEqual(out, { state: 'error', error: 'no_daemon' })
    await worker.deactivate()
  } finally {
    if (prev === undefined) delete process.env.SPEEDREAD_HOME
    else process.env.SPEEDREAD_HOME = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
