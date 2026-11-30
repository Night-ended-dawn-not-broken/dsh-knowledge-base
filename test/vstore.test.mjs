import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chunkText, createVstore, findTerm, hash32, idfOf, termCounts } from '../vstore.js'

const dir = await mkdtemp(join(tmpdir(), 'kb-vstore-'))
const file = join(dir, 'vlibs.bin')
const PASSPHRASE = 'vstore-test-passphrase'

function assert(condition, label) {
  if (!condition) throw new Error(`FAILED: ${label}`)
  console.log(`ok - ${label}`)
}

async function rejects(fn, pattern, label) {
  try {
    await fn()
  } catch (error) {
    assert(pattern.test(String(error?.message ?? error)), label)
    return
  }
  throw new Error(`FAILED (no throw): ${label}`)
}

/* ----- tokenising ------------------------------------------------------- */

const terms = termCounts('接口 401 登录')
assert(terms.has('接口'), '2-gram extracted')
assert(terms.has('接口4') === false, 'cross-script 3-gram with digit is not forced')
assert(terms.has('401'), 'latin/number word kept')
const bigramCount = termCounts('回归修复回执').size
assert(bigramCount === 5 + 4, 'CJK run yields 2-grams plus 3-grams')
assert(idfOf(10, 1) > idfOf(10, 9), 'rarer terms get larger idf')
assert(idfOf(0, 0) === 0, 'empty corpus yields zero idf')

/* ----- chunking --------------------------------------------------------- */

const long = '段落很长'.repeat(400)
const chunks = chunkText(long)
assert(chunks.length > 1, 'long paragraph is split')
assert(chunks[0].length <= 600, 'chunk length bounded')
const paragraphs = chunkText('# 标题\n\n第一段内容比较短。\n\n第二段内容也比较短。')
assert(paragraphs.length === 1, 'short blocks under one heading merge into one chunk')
assert(paragraphs[0].includes('标题'), 'heading kept as the chunk prefix')
assert(chunkText('   ').length === 0, 'blank document yields no chunk')

// Markdown structure: each section keeps its own heading, tables stay whole.
const sections = chunkText(
  ['## 用户身份', '', 'GET /users/me 返回 Token 绑定的用户。', '', '## 投放列表', '', 'GET /delivery/article 支持渠道筛选。'].join('\n'),
)
assert(sections.length === 2, 'each heading starts its own chunk')
assert(sections[0].startsWith('## 用户身份') && sections[1].startsWith('## 投放列表'), 'chunks carry their own heading')

// Deep headings stay inside the top-level section: prefixing every chunk with a
// generic "请求路径" would tie unrelated sections.
const nested = chunkText(
  ['## 快速诊断', '', '### 请求路径', '', '`/crm-server/quick`', '', '## 通用上传', '', '### 请求路径', '', '`/crm-server/upload`'].join('\n'),
)
assert(nested.length === 2, 'deep headings do not split top-level sections')
assert(nested[0].startsWith('## 快速诊断') && nested[1].startsWith('## 通用上传'), 'chunks are prefixed with the top-level heading')
assert(nested[0].includes('### 请求路径') && nested[0].includes('/crm-server/quick'), 'deep heading stays inside the chunk text')
assert(!nested[0].includes('/crm-server/upload'), 'neighbouring sections stay separate')

const rows = Array.from({ length: 40 }, (_, i) => `| 字段${i} | string | 说明${i} |`)
const tableDoc = ['### 参数表', '', '| 字段 | 类型 | 说明 |', '| --- | --- | --- |', ...rows].join('\n')
const tableChunks = chunkText(tableDoc)
assert(tableChunks.length === 1, 'a 40-row table stays in one chunk')
assert(tableChunks[0].startsWith('### 参数表'), 'table chunk keeps its heading')
assert(tableChunks[0].includes('字段39'), 'the last table row is present')

const bigRows = Array.from({ length: 400 }, (_, i) => `| 字段${i} | string | 说明${i} |`)
const bigTable = ['### 大表', '', '| 字段 | 类型 | 说明 |', '| --- | --- | --- |', ...bigRows].join('\n')
const bigChunks = chunkText(bigTable)
assert(bigChunks.length > 1, 'an oversized table is split')
assert(bigChunks.every((chunk) => chunk.includes('| 字段 | 类型 | 说明 |')), 'every table piece repeats the header')

assert(chunkText('裸文本一段\n\n裸文本二段').every((chunk) => !chunk.startsWith('#')), 'plain text adds no heading prefix')

/* ----- signed dictionary search ----------------------------------------- */

const sorted = new Int32Array([-2000000000, -5, 0, 7, 2000000000])
assert(findTerm(sorted, -5) === 1, 'binary search finds a negative hash')
assert(findTerm(sorted, 7) === 3, 'binary search finds a positive hash')
assert(findTerm(sorted, 6) < 0, 'missing hash returns a negative insert point')
assert(hash32('同一文本') === hash32('同一文本'), 'hash is stable')
assert((hash32('x') | 0) === hash32('x') - 2 ** 32 || hash32('x') < 2 ** 31, 'signed conversion is lossless')

/* ----- empty store ------------------------------------------------------ */

const vs = createVstore({ file })
assert(vs.status().encrypted === false && vs.status().locked === false, 'fresh store is plaintext and open')
assert(vs.list().length === 0, 'starts with no library')
assert(vs.search('任意检索').length === 0, 'empty search returns nothing')

/* ----- library management ---------------------------------------------- */

const lib = vs.create({ name: 'GEO 接口文档', summary: '运营后台与 CRM 接口说明' })
assert(lib.enabled === false, 'new library starts disabled')
await rejects(() => vs.create({ name: 'GEO 接口文档' }), /同名/, 'duplicate name rejected')
await rejects(() => vs.create({ name: '  ' }), /名称不能为空/, 'blank name rejected')
const renamed = vs.update({ id: lib.id, name: 'GEO 接口手册', summary: '改过的简介' })
assert(renamed.name === 'GEO 接口手册' && renamed.summary === '改过的简介', 'rename and summary saved')

/* ----- plaintext persistence, then sealing ----------------------------- */

const plainReader = createVstore({ file })
assert(plainReader.status().encrypted === false, 'plaintext container reopens without a passphrase')
assert(plainReader.list().length === 1 && plainReader.list()[0].name === 'GEO 接口手册', 'metadata persists before sealing')

vs.setPassphrase(PASSPHRASE)
assert(vs.status().encrypted === true, 'setPassphrase seals the container')
const raw = await readFile(file)
assert(raw.subarray(0, 4).toString('ascii') === 'KBVL', 'container magic written')
assert(!raw.includes(Buffer.from('接口', 'utf8')), 'payload is encrypted at rest')

/* ----- ingest + recall -------------------------------------------------- */

const docs = [
  {
    text: [
      '# 用户接口',
      '',
      'GET /users/me 返回 Token 绑定的用户信息，需要 Authorization: Bearer 头，参数无。',
      '',
      '# 投放列表',
      '',
      'GET /delivery/article 支持渠道筛选，先选渠道再选平台账号，参数 deliveryChannel。',
    ].join('\n'),
  },
  { text: '# 审核列表\n\nGET /article-reviews 支持按品牌、审核人、状态筛选，多个条件同时满足。' },
]
const first = vs.ingest({ id: lib.id, documents: docs })
assert(first.chunks > 0, 'documents produce chunks')
assert(first.nz > 0, 'chunks carry non-zero terms')
assert(first.terms > 0, 'dictionary built')
assert(vs.status().enabled === 1, 'ingest enables the library')

const again = vs.ingest({ id: lib.id, documents: docs })
assert(again.chunks === 0, 'identical documents are all deduplicated')
assert(again.dropped === again.total && again.total > 0, 'dedupe counted')

const hits = vs.search('怎么查 token 绑定的用户')
assert(hits.length > 0, 'semantic recall hits')
assert(hits.every((hit) => hit.libName === 'GEO 接口手册'), 'hits name their library')
assert(hits[0].score > 0 && typeof hits[0].snippet === 'string', 'hit carries score and snippet')
assert(vs.search('毫不相关的词汇组合').length === 0, 'unrelated query returns nothing')

/* ----- switch semantics ------------------------------------------------- */

const toggledOff = vs.toggle({ id: lib.id, enabled: false })
assert(toggledOff.enabled === false && toggledOff.loaded === false, 'disabling unloads the library')
assert(vs.search('投放列表', { limit: 3 }).length === 0, 'disabled library is excluded from recall')
assert(vs.status().loadedLibs === 0, 'no library resident while disabled')
const toggledOn = vs.toggle({ id: lib.id, enabled: true })
assert(toggledOn.enabled === true && toggledOn.loaded === true, 'enabling reloads the library')
assert(vs.search('投放列表', { limit: 3 }).length > 0, 'enabled library is searched')

/* ----- persistence and locking ----------------------------------------- */

const reopened = createVstore({ file })
assert(reopened.status().locked === true, 'sealed file reopens locked')
await rejects(() => reopened.unlock('wrong-passphrase-here'), /口令不正确/, 'wrong passphrase rejected')
reopened.unlock(PASSPHRASE)
const listed = reopened.list()
assert(listed.length === 1 && listed[0].chunks === first.chunks, 'chunks survive a reopen')
assert(listed[0].enabled === true, 'enabled flag survives a reopen')
assert(reopened.search('渠道 平台 账号', { limit: 3 }).length > 0, 'recall works after reopen')

reopened.toggle({ id: lib.id, enabled: false })
const afterToggle = createVstore({ file })
afterToggle.unlock(PASSPHRASE)
assert(afterToggle.list()[0].chunks === first.chunks, 'vectors survive a disable round-trip')
assert(afterToggle.search('审核列表', { limit: 2 }).length === 0, 'disabled flag survives a reopen')

reopened.lock()
await rejects(() => reopened.list(), /已锁定/, 'locked store rejects reads')

/* ----- capacity limits -------------------------------------------------- */

const small = createVstore({ file: join(dir, 'small.bin'), limits: { perLib: 2, total: 3 } })
small.setPassphrase(PASSPHRASE)
const paragraph = (char) => char.repeat(300)
await rejects(
  () =>
    small.ingest({
      name: '小库',
      documents: [
        { text: `${paragraph('甲')}\n\n${paragraph('乙')}\n\n${paragraph('丙')}` },
      ],
    }),
  /单库上限 2 块/,
  'per-library cap enforced',
)
small.ingest({ name: '甲库', documents: [{ text: paragraph('丁') }] })
await rejects(
  () =>
    small.ingest({
      name: '乙库',
      documents: [{ text: `${paragraph('戊')}\n\n${paragraph('己')}\n\n${paragraph('庚')}` }],
    }),
  /上限/,
  'total cap enforced',
)

/* ----- removal ---------------------------------------------------------- */

const second = small.create({ name: '待删除库' })
small.remove({ id: second.id })
assert(small.list().every((entry) => entry.id !== second.id), 'library removed')

await rm(dir, { recursive: true, force: true })
console.log('\nvstore: all assertions passed')
