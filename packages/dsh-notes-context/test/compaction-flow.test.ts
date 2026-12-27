/**
 * Real DSH 0.4 compaction transactions through NotesCompactionEngine.
 *
 * The token meter and model-capacity lookup are stubs (no provider is available
 * in unit tests), but the Session, SessionStore, BasicCompactionEngine and the
 * whole region transaction are the real 0.4.0-rc.1 packages. This is the
 * integration coverage for retainTail: true keeping raw messages after the
 * checkpoint and retainTail: false producing the quoted-dialogue checkpoint.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { Config, NotesCompactionEngine, latestNotebook, writeNotebook } from '../lib/index.js'

const sessionDataStub = { getState: () => undefined, getStates: () => ({}) }

function appendOne(session, ...input) {
  while (input.length > 0 && input[input.length - 1] === undefined) input.pop()
  return session.append([input])[0]
}

function appendMessage(session, role, text) {
  const surface = { surfaceOp: 'append' }
  if (role === 'user') {
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    return appendOne(session, 'user/message', message, surface)
  }
  const message = createAssistantMessage({
    content: [{ type: 'text', text }],
    source: { provider: 'p', model: 'm' },
  })
  return appendOne(session, 'assistant/message', { turn: 1, step: 1, message, stream: [] }, surface)
}

function setup(configOverrides = {}) {
  const ctx = new Context()
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
  const store = new SessionStore(ctx)
  const meter = {
    measure(session) {
      const nodes = session.surface.nodes.map((seq) => {
        // Fixed per-node price keeps tail selection deterministic regardless of
        // the fake text length; estimateMessage prices the checkpoint/frame.
        const tokens = 8000
        return { seq, tokens, heuristicTokens: tokens }
      })
      const surfaceTokens = nodes.reduce((sum, node) => sum + node.tokens, 0)
      return {
        logRevision: session.seq,
        baseline: { kind: 'estimated', tokens: surfaceTokens },
        surfaceDeltaTokens: 0,
        totalTokens: surfaceTokens,
        surfaceTokens,
        nodes,
      }
    },
    estimateMessage(message) {
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
      return Math.ceil(text.length / 4) + 8
    },
  }
  ctx.provide('tokenMeter', meter)
  const llmCalls = []
  ctx.provide('llm', {
    resolveModelInfo: async (provider, model) => {
      llmCalls.push({ provider, model })
      return { context: { contextWindow: 1_000_000 }, defaultMaxTokens: 0 }
    },
    fileRequestText: () => '[file]',
  })
  const sessionId = SessionId('e2e-compaction')
  const log = checkSessionLog(sessionId, buildSessionHeader(sessionId), [], 0, 'create')
  const data = new ArraySessionData(log, sessionDataStub)
  const session = store.prepare(data, { mode: 'create' })
  store.enter(session)
  store.announce(session)
  // The test StoreData stub does not wire the persisted request-header state
  // service; the engine only needs these read surfaces for the transaction.
  session.requestHeader = () => ({ config: { provider: 'p', model: 'm' } })
  session.requestContext = () => ({ provider: 'p', model: 'm', contextWindow: 1_000_000 })
  const rawConfig = Config['~standard'].validate({
    thresholdRatio: 0.05,
    headroomTokens: 100_000,
    maxTokens: 100_000,
    ...configOverrides,
  }).value
  const engine = new NotesCompactionEngine(ctx, rawConfig)
  return { ctx, session, engine, llmCalls, meter }
}

async function seedSession(session) {
  for (let index = 0; index < 4; index += 1) {
    // Message text is large enough that its heuristic price matches the fake
    // meter's per-node scale; otherwise projectionCap rightly shrinks to zero.
    appendMessage(session, 'user', 'user ' + index + ' ' + 'x'.repeat(20_000))
    appendMessage(session, 'assistant', 'assistant ' + index + ' ' + 'y'.repeat(20_000))
  }
  appendOne(session, 'request/header', { header: { config: { provider: 'p', model: 'm' } }, reason: 'initial' })
  appendOne(session, 'request/context', { provider: 'p', model: 'm', contextWindow: 1_000_000 })
  appendOne(session, 'turn/start', { turn: 1 })
  await writeNotebook(session, 'E2E-NOTEBOOK', { maxNotebookBytes: 16384 })
}

test('real 0.4 compaction transaction keeps the raw tail by default on a notebook', async () => {
  const { session, engine, llmCalls } = setup()
  await seedSession(session)
  assert.equal((await latestNotebook(session))?.text, 'E2E-NOTEBOOK')

  const result = await engine.compactIfNeeded({ session }, 'pressure', new AbortController().signal)
  assert.ok(result, 'should compact')
  assert.equal(llmCalls.length, 1, 'only model-capacity lookup; static summary makes no LLM call')
  assert.equal(engine.config.retainTail, true)
  assert.equal(engine.config.retainTokens, 20000)

  const events = new Map((await session.readEvents()).map((event) => [event.seq, event]))
  const messages = session.surface.nodes.map((seq) => events.get(seq)?.type)
  // 1 checkpoint plus a retained raw tail of 4 user/assistant messages.
  assert.equal(messages.length, 5, JSON.stringify(messages))
  const checkpoint = session.deriveEventMessage(events.get(session.surface.nodes[0]))
  const text = checkpoint.content.map((block) => block.text ?? '').join('')
  assert.match(text, /E2E-NOTEBOOK/)
  assert.match(text, /<context-window-rollover>/)
  assert.equal(text.includes('<recent-messages>'), false)
  assert.equal(events.get(session.surface.nodes[1])?.type, 'user/message', 'raw tail begins after checkpoint')
})

test('retainTail false opts into quoted dialogue and removes the raw tail', async () => {
  const { session, engine, llmCalls } = setup({ retainTail: false })
  await seedSession(session)
  const result = await engine.compactIfNeeded({ session }, 'pressure', new AbortController().signal)
  assert.ok(result)
  assert.equal(llmCalls.length, 1, 'static summary still makes no LLM call')
  assert.equal(session.surface.nodes.length, 1, 'checkpoint replaces all answered history')
  const events = new Map((await session.readEvents()).map((event) => [event.seq, event]))
  const checkpoint = session.deriveEventMessage(events.get(session.surface.nodes[0]))
  const text = checkpoint.content.map((block) => block.text ?? '').join('')
  assert.match(text, /<recent-messages>/)
  assert.equal(text.includes('retained recent tail'), false, 'template wording is layout-neutral')
})
