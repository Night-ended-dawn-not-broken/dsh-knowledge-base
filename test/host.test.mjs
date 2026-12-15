import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'kb-host-'))
process.env.DSH_PROFILE_DIR = dir
await mkdir(join(dir, 'knowledge-base'), { recursive: true })
await writeFile(
  join(dir, 'knowledge-base', 'kb.json'),
  JSON.stringify({
    version: 2,
    settings: { recall: true },
    entries: [
      {
        id: 'kb-test-1',
        title: '退款政策',
        content: '客户签收后 7 天内可无理由退款；超过 7 天需人工审核。',
        tags: ['售后', '退款'],
        source: 'https://example.com/policy',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 'kb-test-2',
        title: '后台账号',
        content: '账号 admin，密码 Passw0rd!',
        tags: ['账号'],
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
      },
    ],
  }),
  'utf8',
)

const { apply } = await import('../index.js')

function assert(condition, label) {
  if (!condition) throw new Error(`FAILED: ${label}`)
  console.log(`ok - ${label}`)
}

const now = Date.now()
const sessionEvents = [
  {
    type: 'user/message',
    seq: 0,
    time: now - 60_000,
    data: { role: 'user', content: [{ type: 'text', text: '退款多久内可以无理由？' }] },
  },
  {
    type: 'assistant/message',
    seq: 1,
    time: now - 50_000,
    data: {
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '签收后 7 天内可无理由退款，超过 7 天需要人工审核。' }],
      },
    },
  },
  {
    type: 'user/message',
    seq: 2,
    time: now - 40_000,
    data: { role: 'user', content: [{ type: 'text', text: '确认' }] },
  },
  {
    type: 'user/message',
    seq: 3,
    time: now - 30_000,
    data: { role: 'user', content: [{ type: 'text', text: '以后发货都按 24 小时承诺' }] },
  },
]

// Only bare instructions: nothing worth buffering.
const chatterEvents = [
  {
    type: 'user/message',
    seq: 0,
    time: now - 3_000,
    data: { role: 'user', content: [{ type: 'text', text: '测试' }] },
  },
  {
    type: 'user/message',
    seq: 1,
    time: now - 2_000,
    data: { role: 'user', content: [{ type: 'text', text: '继续' }] },
  },
]

const listeners = new Map()
const tools = new Map()
const sections = []
const routes = new Map()
const effects = []

const ctx = {
  effect(fn, label) {
    const dispose = fn()
    effects.push({ label, dispose })
    return dispose
  },
  on(event, fn) {
    if (listeners.has(event)) throw new Error(`duplicate listener for ${event}`)
    listeners.set(event, fn)
    return () => listeners.delete(event)
  },
  get(name) {
    if (name === 'sessions') {
      return {
        get: (id) => {
          // A live Session exposes ownEvents(); it has NO `events` array.
          if (id === 's1') return { id: 's1', ownEvents: () => sessionEvents }
          if (id === 's5') return { id: 's5' }
          if (id === 's6') return { id: 's6', ownEvents: () => chatterEvents }
          if (id === 's4') return { id: 's4' }
          return undefined
        },
      }
    }
    return undefined
  },
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
  },
  systemPrompt: {
    section(section) {
      sections.push(section)
      return () => {}
    },
  },
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => {}
    },
    getOrigin() {
      return 'http://127.0.0.1:1'
    },
  },
}

apply(ctx)

assert(effects.length > 0, 'effects registered')
assert(
  [...tools.keys()].sort().join(',') === 'kb_add,kb_search,kb_vector_ingest,kb_vector_search',
  'four agent tools registered',
)
assert(sections.length === 1 && sections[0].name === 'knowledge-base', 'prompt section registered')
assert(routes.size === 20, 'twenty routes registered')

/* --- DSH 0.3+ adds session-cookie auth; the plugin header keeps shell callers working --- */
for (const route of routes.values()) {
  assert(typeof route.auth === 'function', `route ${route.path} declares an auth policy`)
  assert(
    route.auth({ headers: { 'x-dsh-plugin': 'knowledge-base' } }) === 'anonymous',
    `route ${route.path} admits the plugin header without a browser session`,
  )
  assert(
    route.auth({ headers: { 'x-dsh-plugin': 'wrong' } }) === 'required',
    `route ${route.path} keeps the server login required for a wrong header`,
  )
  assert(
    route.auth({ headers: new Headers({ 'x-dsh-plugin': 'knowledge-base' }) }) === 'anonymous',
    `route ${route.path} reads a Headers object too`,
  )
}
assert(
  routes.get('/api/knowledge-base/status').auth({ headers: {} }) === 'required',
  'a request without the plugin header still requires the server login',
)
{
  const route = routes.get('/api/knowledge-base/status')
  let status = 0
  const request = {
    method: 'POST',
    headers: { 'x-dsh-plugin': 'knowledge-base', origin: 'http://evil.example' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('{}')
    },
  }
  const response = {
    writableEnded: false,
    writeHead(code) {
      status = code
    },
    end() {
      response.writableEnded = true
    },
  }
  await route.handler(request, response)
  assert(status === 403, 'a foreign Origin is still refused by the handler after anonymous admission')
}
assert(listeners.has('tools/pre-execute'), 'pre-execute listener registered')
assert(listeners.has('tools/post-execute'), 'post-execute listener registered')
assert(listeners.has('session/event'), 'turn-end buffer listener registered')

const prompt = sections[0].text()
assert(prompt.includes('退款政策'), 'prompt index lists the confirmed entry')
assert(prompt.includes('敏感内容已隐藏'), 'prompt index masks the sensitive entry')
assert(!prompt.includes('Passw0rd'), 'prompt carries no password')

/* --- scheduled-task protocol is opt-in and carries no fixed clock time --- */
assert(!prompt.includes('定时任务协议'), 'the schedule rule stays out of the prompt while disabled')
assert(prompt.includes('7. 插件协议'), 'the plugin protocol takes slot 7 when the schedule rule is off')
assert(!prompt.includes('9:00-12:00'), 'no hardcoded busy window reaches the prompt')

await callRoute('/settings', { schedule: { enabled: true, marker: '排程', whenMissing: 'idle', busyHours: '周一至周五 9 到 12 忙' } }, 200)
const onPrompt = sections[0].text()
assert(onPrompt.includes('7. 定时任务协议：用户消息以「排程」开头'), 'enabled schedule rule gets its own numbered slot')
assert(onPrompt.includes('8. 插件协议'), 'rule numbering shifts once the schedule rule is added')
assert(onPrompt.includes('安排最近的空闲时段'), 'whenMissing=idle is rendered')
assert(onPrompt.includes('周一至周五 9 到 12 忙'), 'the user-written busy window is carried verbatim')

await callRoute('/settings', { schedule: { marker: '定时任务', whenMissing: 'ask', busyHours: '', note: '建成后只回报一行' } }, 200)
const askPrompt = sections[0].text()
assert(askPrompt.includes('先问用户要安排在什么时候'), 'whenMissing=ask tells the model not to guess a time')
assert(!askPrompt.includes('空闲与繁忙按用户说明判断'), 'an empty busy window adds nothing to the prompt')
assert(askPrompt.includes('建成后只回报一行'), 'the free-text note is appended')

await callRoute('/settings', { schedule: { enabled: false } }, 200)
assert(!sections[0].text().includes('定时任务协议'), 'switching the schedule rule off removes it again')

/* --- tools --------------------------------------------------------------- */
const search = await tools.get('kb_search').execute({ query: '退款' }, { agent: { id: 's1' } })
assert(search.count === 1 && search.results[0].id === 'kb-test-1', 'kb_search returns the entry')

/* --- web search: never paused, digest attached -------------------------- */
const pre = listeners.get('tools/pre-execute')
const post = listeners.get('tools/post-execute')
const signal = () => new AbortController().signal
const webContent = [{ type: 'text', text: 'web result' }]

const allow = { kind: 'allow' }
const preDecision = await pre(
  { name: 'web_search', arguments: { queries: ['退款 政策'] }, agent: { id: 's2' }, callId: 'c1', signal: signal() },
  async () => allow,
)
assert(preDecision === allow, 'the web search is allowed, never paused')

const enriched = await post(
  { name: 'web_search', arguments: { queries: ['退款 政策'] }, agent: { id: 's2' }, callId: 'c1', signal: signal() },
  { isError: false, value: { sources: [] }, content: webContent },
  async () => ({ kind: 'accept' }),
)
assert(enriched.content[0].text.includes('知识库优先') && enriched.content[0].text.includes('退款政策'), 'digest prepended')
assert(!enriched.content[0].text.includes('Passw0rd'), 'the digest never carries a secret')

/* --- routes ------------------------------------------------------------- */
async function callRoute(path, body, expectStatus) {
  const route = routes.get(`/api/knowledge-base${path}`)
  let status = 0
  let payload = ''
  const request = {
    method: 'POST',
    headers: { 'x-dsh-plugin': 'knowledge-base' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body ?? {}))
    },
  }
  const response = {
    writableEnded: false,
    writeHead(code) {
      status = code
    },
    end(chunk) {
      payload = chunk
      response.writableEnded = true
    },
  }
  await route.handler(request, response)
  if (expectStatus !== undefined) assert(status === expectStatus, `HTTP ${expectStatus} for ${path}`)
  return { status, body: JSON.parse(payload) }
}

const list = await callRoute('/list', {}, 200)
assert(list.body.status.encrypted === false && list.body.status.locked === false, 'list reports a plaintext, open vault')
assert(list.body.total === 2 && list.body.counts.pending === 0, 'list starts with two confirmed entries')
assert(list.body.reflux.lastRunAt === null, 'reflux starts unrun')
assert(list.body.index.budget === 4000 && list.body.index.chars > 0, 'list exposes index usage')
assert(typeof list.body.sensitive === 'number' && list.body.sensitive === 1, 'list exposes the sensitive count')

const missesBefore = (await callRoute('/status', {}, 200)).body.search.misses
await tools.get('kb_search').execute({ query: '绝对不存在于知识库的词条 xyzzy' }, { agent: { id: 's1' } })
const statusAfterMiss = await callRoute('/status', {}, 200)
assert(statusAfterMiss.body.search.misses === missesBefore + 1, 'a missed kb_search is counted')
assert(statusAfterMiss.body.search.lastMissQuery.includes('xyzzy'), 'the missed query is recorded')

const settingsOff = await callRoute('/settings', { recall: false }, 200)
assert(settingsOff.body.settings.recall === false, 'settings route stores recall = false')
await callRoute('/settings', { recall: true }, 200)

const saved = await callRoute('/save', { title: '发货时效', content: '现货 24 小时内发出。', tags: '物流' }, 200)
assert(saved.body.entry.id.startsWith('kb-') && saved.body.total === 3, 'save route creates')
const got = await callRoute('/get', { id: saved.body.entry.id }, 200)
assert(got.body.entry.content.includes('24 小时'), 'get route reads full content')
await callRoute('/delete', { id: saved.body.entry.id }, 200)

/* --- turn end: material lands in the daily buffer, nothing is distilled --- */
const sessionEvent = listeners.get('session/event')
function endTurn(id, turn, header) {
  return sessionEvent(
    { id, header: { id, ...(header ?? {}) } },
    { type: 'turn/end', seq: 0, time: now, data: { turn, reason: { kind: 'completed' } } },
  )
}
await endTurn('s1', 2)

const buffered = await callRoute('/buffer', {}, 200)
assert(buffered.body.entries.length >= 3, 'turn end buffers the turn material')
assert(buffered.body.entries.some((entry) => entry.text.includes('24 小时承诺')), 'a real instruction is buffered')
assert(!buffered.body.entries.some((entry) => entry.text.includes('Passw0rd')), 'credentials are never buffered')
assert(buffered.body.chars > 0 && buffered.body.sessions.includes('s1'), 'the buffer reports its size and sessions')

const afterBuffer = await callRoute('/list', {}, 200)
assert(afterBuffer.body.counts.pending === 0, 'a turn end writes no knowledge by itself')
assert(afterBuffer.body.reflux.lastResult === 'buffered', 'the attempt is reported as buffered')

/* --- skips (dedupe, subagent, chatter, no session) ----------------------- */
await endTurn('s1', 3)
const repeated = await callRoute('/list', {}, 200)
assert(repeated.body.reflux.lastResult === 'unchanged', 'the same turn material is not buffered twice')

await endTurn('s5', 1, { origin: 'subagent' })
const subagentTurn = await callRoute('/list', {}, 200)
assert(subagentTurn.body.reflux.lastResult === 'unchanged', 'a subagent session is not buffered')

await endTurn('s6', 1)
const chatterTurn = await callRoute('/list', {}, 200)
assert(chatterTurn.body.reflux.lastResult === 'empty-recap', 'a session of bare instructions buffers nothing')

await endTurn('s4', 1)
const noEvents = await callRoute('/list', {}, 200)
assert(noEvents.body.reflux.lastResult === 'no-session-events', 'a session without events reports why it skipped')

/* --- the daily task writes pending notes --------------------------------- */
const noteContent = '知识点整理（2026-11-11）\n\n- 签收后 7 天内可无理由退款，超过 7 天需要人工审核。'
const pendingNote = await callRoute('/pending', { title: '退款与发货规则', content: noteContent }, 200)
assert(pendingNote.body.entry.state === 'pending', 'the daily task stores a pending note')
assert(pendingNote.body.entry.title === '退款与发货规则', 'the title is the knowledge topic')
assert(!pendingNote.body.entry.title.startsWith('对话：'), 'the title is not a chat line')
assert(pendingNote.body.entry.tags.includes('知识点'), 'the note is tagged as knowledge')
assert(pendingNote.body.counts.pending === 1 && pendingNote.body.total === 2, 'a pending note is not searchable yet')
assert(!sections[0].text().includes('知识点整理'), 'the pending note stays out of the prompt')

const pendingSearch = await tools.get('kb_search').execute({ query: '知识点整理' }, { agent: { id: 's1' } })
assert(pendingSearch.count === 0, 'the pending note is not searchable')

/* A second identical note is discarded instead of piling up. */
const repeatedNote = await callRoute('/pending', { title: '退款与发货规则', content: noteContent }, 200)
assert(repeatedNote.body.discarded === true && repeatedNote.body.reason === 'duplicate', 'a fully duplicated note is discarded')
assert(repeatedNote.body.entry === undefined, 'a discarded note stores nothing')
assert(repeatedNote.body.counts.pending === 1, 'the discarded note does not add a pending entry')

const partialNote = await callRoute(
  '/pending',
  {
    title: '退款与发票',
    content: `${noteContent}\n- 发票在退款完成后 3 个工作日内开出。`,
  },
  200,
)
assert(partialNote.body.discarded === false, `a note with new lines is kept: ${JSON.stringify(partialNote.body.compare ?? partialNote.body)}`)
assert(partialNote.body.compare.same === 1 && partialNote.body.compare.added === 1, 'the response reports the overlap')
const partialList = await callRoute('/list', {}, 200)
const partialRow = partialList.body.pending.find((entry) => entry.id === partialNote.body.entry.id)
assert(partialRow.compare.withTitle === '退款与发货规则', 'the pending row carries its comparison')
assert(partialRow.compare.addedLines.some((line) => line.includes('发票')), 'the new line is listed for review')
await callRoute('/delete', { id: partialNote.body.entry.id }, 200)

const confirmed = await callRoute('/confirm', {}, 200)
assert(confirmed.body.confirmed === 1 && confirmed.body.counts.pending === 0, 'confirm promotes the note')
const afterConfirm = await callRoute('/list', {}, 200)
assert(afterConfirm.body.total === 3 && afterConfirm.body.counts.confirmed === 3, 'confirmed note joins the searchable set')
assert(sections[0].text().includes('退款与发货规则'), 'prompt index gains the confirmed note')

const refluxSearch = await tools.get('kb_search').execute({ query: '知识点整理' }, { agent: { id: 's1' } })
assert(refluxSearch.count >= 1, 'the confirmed note is searchable')

/* --- the buffer is cleared after the daily run --------------------------- */
const cleared = await callRoute('/buffer/clear', {}, 200)
assert(cleared.body.removed > 0, 'clearing reports how much was dropped')
const emptyBuffer = await callRoute('/buffer', {}, 200)
assert(emptyBuffer.body.entries.length === 0 && emptyBuffer.body.chars === 0, 'the buffer is empty again')

const removed = await callRoute('/delete', { id: pendingNote.body.entry.id }, 200)
assert(removed.body.total === 2, 'the test note is deleted again')

/* --- vector libraries ---------------------------------------------------- */
const vEmpty = await callRoute('/vlibs', {}, 200)
assert(vEmpty.body.libs.length === 0, 'vector list starts empty')
assert(vEmpty.body.stats.limits.total === 500000, 'vector list exposes the 500k total cap')
assert((await callRoute('/vlibs/search', { query: '任意' }, 200)).body.hits.length === 0, 'empty library search is not an error')

const vCreated = await callRoute('/vlibs/create', { name: 'GEO 接口文档', summary: '接口说明' }, 200)
assert(vCreated.body.id.startsWith('vl-'), 'vector create returns an id')
const vlibId = vCreated.body.id
assert((await callRoute('/vlibs/update', { id: vlibId, name: 'GEO 接口手册' }, 200)).body.name === 'GEO 接口手册', 'vector rename works')

const vIngest = await callRoute(
  '/vlibs/ingest',
  {
    id: vlibId,
    documents: [
      {
        text: '# 用户接口\n\nGET /users/me 返回 Token 绑定的用户信息，需要 Authorization: Bearer 头，参数无。\n\n# 投放列表\n\nGET /delivery/article 支持渠道与平台账号筛选，参数 deliveryChannel。',
      },
    ],
  },
  200,
)
assert(vIngest.body.chunks > 0 && vIngest.body.nz > 0, 'vector ingest builds chunks and terms')

const vHit = await callRoute('/vlibs/search', { query: 'token 绑定用户', limit: 3 }, 200)
assert(vHit.body.hits.length > 0, 'vector recall returns hits')
assert(vHit.body.hits[0].libName === 'GEO 接口手册', 'hits name their source library')

await callRoute('/vlibs/toggle', { id: vlibId, enabled: false }, 200)
const vOff = await callRoute('/vlibs/search', { query: 'token 绑定用户', limit: 3 }, 200)
assert(vOff.body.hits.length === 0, 'a switched-off library is excluded from recall')
await callRoute('/vlibs/toggle', { id: vlibId, enabled: true }, 200)
assert((await callRoute('/vlibs/search', { query: 'token 绑定用户', limit: 3 }, 200)).body.hits.length > 0, 'switching back on restores recall')

assert((await callRoute('/vlibs/toggle', { id: 'vl-missing', enabled: true })).status === 400, 'unknown library is rejected')

const vTool = await tools.get('kb_vector_ingest').execute(
  { lib: 'GEO 接口手册', documents: [{ text: '# 审核列表\n\nGET /article-reviews 支持品牌与状态筛选。' }] },
  { agent: { id: 's1' } },
)
assert(vTool.chunks > 0 && vTool.libChunks > vIngest.body.chunks, 'kb_vector_ingest appends to the named library')

const vStatus = await callRoute('/status', {}, 200)
assert(vStatus.body.vector.libs === 1, 'status exposes vector library count')
assert(vStatus.body.vlibs.chunks === vTool.libChunks, 'status exposes total vector chunks')
assert(sections[0].text().includes('向量库'), 'prompt section mentions the vector libraries')
assert(sections[0].text().includes('kb_vector_search'), 'prompt section names the vector search tool')

/* --- direct vector retrieval tool ---------------------------------------- */
const vSearch = await tools.get('kb_vector_search').execute({ query: 'token 绑定用户', limit: 3 }, { agent: { id: 's1' } })
assert(vSearch.count > 0, 'kb_vector_search returns hits')
assert(vSearch.hits.every((hit) => hit.libName === 'GEO 接口手册'), 'vector hits name their library')
assert(typeof vSearch.hits[0].snippet === 'string' && vSearch.hits[0].snippet.length > 0, 'vector hits carry a snippet')
assert(vSearch.enabledLibraries === 1 && vSearch.totalLibraries === 1, 'vector search reports library counts')

const vScoped = await tools.get('kb_vector_search').execute({ query: 'token 绑定用户', lib: 'GEO 接口手册' }, { agent: { id: 's1' } })
assert(vScoped.count > 0, 'kb_vector_search accepts a library name filter')
const vMissing = await tools.get('kb_vector_search').execute({ query: '任意', lib: '不存在的库' }, { agent: { id: 's1' } }).then(
  () => 'resolved',
  (error) => String(error?.message ?? error),
)
assert(vMissing.includes('没有找到向量库'), 'unknown library is reported')
const vBlank = await tools.get('kb_vector_search').execute({ query: '   ' }, { agent: { id: 's1' } }).then(
  () => 'resolved',
  (error) => String(error?.message ?? error),
)
assert(vBlank.includes('检索词'), 'blank query is rejected')

await callRoute('/vlibs/toggle', { id: vlibId, enabled: false }, 200)
const vDisabled = await tools.get('kb_vector_search').execute({ query: 'token 绑定用户', lib: 'GEO 接口手册' }, { agent: { id: 's1' } })
assert(vDisabled.count === 0 && vDisabled.note.includes('关闭状态'), 'a disabled library explains itself')
await callRoute('/vlibs/toggle', { id: vlibId, enabled: true }, 200)

await callRoute('/vlibs/delete', { id: vlibId }, 200)
assert((await callRoute('/vlibs', {}, 200)).body.libs.length === 0, 'vector library removed')

/* --- encrypt, lock, unlock ---------------------------------------------- */
const setup = await callRoute('/passphrase', { next: 'test-passphrase-123' }, 200)
assert(setup.body.status.encrypted === true && setup.body.status.locked === false, 'passphrase encrypts the vault')

const locked = await callRoute('/lock', {}, 200)
assert(locked.body.status.locked === true, 'lock route locks the vault')

const lockedList = await callRoute('/list', {}, 200)
assert(lockedList.body.total === 0 && lockedList.body.entries.length === 0, 'locked list exposes no entries')
assert(lockedList.body.pending.length === 0, 'locked list exposes no pending entries')

const lockedGet = await callRoute('/get', { id: 'kb-test-1' }, 423)
assert(lockedGet.body.error.code === 'LOCKED', 'locked get is refused')

assert(sections[0].text().includes('已加密并锁定'), 'prompt switches to the locked notice')

let lockedSearchRejected = false
try {
  await tools.get('kb_search').execute({ query: '退款' }, { agent: { id: 's1' } })
} catch (error) {
  lockedSearchRejected = String(error.message).includes('锁定')
}
assert(lockedSearchRejected === true, 'locked kb_search explains the lock')

const badUnlock = await callRoute('/unlock', { passphrase: 'wrong passphrase' }, 400)
assert(badUnlock.body.error.code === 'UNLOCK_FAILED', 'wrong passphrase is refused')

const goodUnlock = await callRoute('/unlock', { passphrase: 'test-passphrase-123' }, 200)
assert(goodUnlock.body.status.locked === false, 'correct passphrase unlocks')
assert(sections[0].text().includes('退款政策'), 'prompt index returns after unlock')

await callRoute('/passphrase', { current: 'test-passphrase-123', next: 'second-passphrase-456' }, 200)

/* --- cleanup ------------------------------------------------------------ */
for (const effect of effects) {
  if (typeof effect.dispose === 'function') effect.dispose()
}
await rm(dir, { recursive: true, force: true })
console.log('\nall host tests passed')

