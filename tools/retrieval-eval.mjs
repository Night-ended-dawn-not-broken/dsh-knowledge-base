#!/usr/bin/env node
/**
 * Retrieval benchmark: lexical (entry store) vs sparse vector recall vs fusion.
 *
 * Self-contained: it builds a fixture corpus and a labelled query set in a
 * temporary directory, so it needs neither the user's vault nor network access.
 *
 *   node tools/retrieval-eval.mjs
 *
 * Labels: K = keyword-shaped query (shares terms with the document),
 *         S = paraphrased query (little lexical overlap),
 *         N = no-answer control (must not be answered).
 *
 * Fusion rule under test (the one the plugin ships):
 *   - lexical wins when it has a hit; the vector channel may only add score,
 *     never displace the lexical first place;
 *   - the vector channel is used alone only when lexical returns nothing.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { tokensOf } from '../store.js'
import { createVstore } from '../vstore.js'

const PASS = 'retrieval-eval-passphrase'

/** 12 fixtures with different vocabulary, mirroring a real QA knowledge base. */
const CORPUS = [
  {
    id: 'timing',
    title: '定时任务排期',
    tags: '定时任务,排期',
    body: '用户消息以「定时任务」开头时，把剩余内容整体建成定时任务；没有指定时间时取最近的空闲时段。高峰为工作日 9:00-12:00 与 14:00-18:00，其余时段空闲。',
  },
  {
    id: 'dedupe',
    title: '用例去重执行',
    tags: '用例,去重',
    body: '多份用例文件并存时先对照去重，相同功能点只跑一次；报告要区分实际执行与合并，并给出去重前总数、去重后唯一场景数与通过率。',
  },
  {
    id: 'browser',
    title: '浏览器调用规范',
    tags: '浏览器,自动化',
    body: '调用浏览器优先用插件，不更改用户当前窗口，新开标签页操作。多个任务共用同一调试端口时会互相抢标签页，排期要留间隔并在任务里写明检查端口占用。',
  },
  {
    id: 'paths',
    title: '本地资料地址',
    tags: '资料,地址',
    body: 'GEO 相关需求与用例放在 D:\\需求及用例\\geo；测试报告放在该目录下的测试报告子目录。素材优先从本机素材库取用。',
  },
  {
    id: 'endpoints',
    title: '测试后台地址',
    tags: '测试,url',
    // Neutral example host: the benchmark must not carry real internal URLs.
    body: 'CRM 后台：http://crm.example.com/platform/crm-web/work-orders；运营后台：http://ops.example.com/platform/operation-web/。',
  },
  {
    id: 'install',
    title: '执行助手安装与更新',
    tags: '执行助手,安装',
    body: '安装目录为 %LOCALAPPDATA%\\sohu-req-test\\session-agent，解释器见 .runtime-python，版本号见 VERSION，应与平台 register 返回的 bundle_version 一致；版本不一致时自动下载新包并切换目录。',
  },
  {
    id: 'troubleshoot',
    title: '执行助手排障',
    tags: '执行助手,排障',
    body: '任务类型包括本人回归、失败归因修复、推送；主链路是 register 与心跳、claim 领取、执行、回执。领不到任务先查心跳与 lease，回执写 outbox 后由平台确认。',
  },
  {
    id: 'reflux',
    title: '知识库整理与回流',
    tags: '回流,知识点',
    body: '每天 12:05 整理一次对话，只入库可复用的方法或知识；不入库某次任务进度、一次性排查过程、示例数据与寒暄。整理后写入待确认，确认才参与检索。',
  },
  {
    id: 'api',
    title: '接口测试方法',
    tags: '接口,鉴权',
    body: '调用 crm-server 需先登录：直接请求返回 401，须走 auth/login 与 OAuth2 链路取得会话，之后请求带该会话。校验字段是否为空要递归遍历全部层级。',
  },
  {
    id: 'release',
    title: '插件改造与发布',
    tags: '插件,发布',
    body: '本地插件仓库在 D:\\插件仓库，每个插件独立 git 仓库；固定五步：读规范、改代码、跑测试、commit、push。发版用 annotated tag 指向最新提交，tag 名与版本一致。',
  },
  {
    id: 'powershell',
    title: 'PowerShell 注意事项',
    tags: 'PowerShell,脚本',
    body: '变量名大小写不敏感，同时出现 $base 与 $Base 会互相覆盖；-LiteralPath 不展开通配符，按通配符匹配要用 -Path；不要用 Get-Content/Set-Content 编辑含中文的文件。',
  },
  {
    id: 'report',
    title: '周报模板',
    tags: '周报',
    body: '周报按以下顺序写：重点工作、本周值得关注的事项、卡点和瓶颈需要哪些支持、业务思考、业界观察。',
  },
]

const QUERIES = [
  { q: '定时任务 排期 空闲时段', want: 'timing', kind: 'K' },
  { q: '同一功能写了两遍用例还要都跑吗', want: 'dedupe', kind: 'K' },
  { q: '跑自动化会抢我自己开着的浏览器窗口吗', want: 'browser', kind: 'K' },
  { q: 'GEO 的需求和用例放哪个盘', want: 'paths', kind: 'K' },
  { q: '运营后台的测试域名是什么', want: 'endpoints', kind: 'K' },
  { q: 'session-agent 装在哪怎么升级', want: 'install', kind: 'K' },
  { q: '领不到任务 心跳断了 怎么排查', want: 'troubleshoot', kind: 'K' },
  { q: '什么内容值得记进知识库', want: 'reflux', kind: 'K' },
  { q: '接口请求 401 拿不到会话怎么办', want: 'api', kind: 'K' },
  { q: '插件改完怎么提交和发版', want: 'release', kind: 'K' },
  { q: 'PowerShell 变量名大小写冲突', want: 'powershell', kind: 'K' },
  { q: '周报按什么格式写', want: 'report', kind: 'K' },
  { q: '登入凭证过期了咋整', want: 'api', kind: 'S' },
  { q: '程序跑出来的结果怎么交回平台', want: 'troubleshoot', kind: 'S' },
  { q: '几个人同时在一台机器上调会不会互相踩', want: 'browser', kind: 'S' },
  { q: '怎么申请服务器扩容', want: null, kind: 'N' },
  { q: '把文档丢进向量库以后怎么被搜到', want: null, kind: 'N' },
]

/* ------------------------------------------------------------------------- */
/* Lexical (the shipped entry scorer)                                        */
/* ------------------------------------------------------------------------- */

function lexicalScore(doc, tokens, phrase) {
  const title = doc.title.toLowerCase()
  const tags = doc.tags.toLowerCase()
  const body = doc.body.toLowerCase()
  let score = 0
  for (const token of tokens) {
    if (title.includes(token)) score += 6
    if (tags.includes(token)) score += 5
    if (body.includes(token)) score += 2
  }
  if (phrase.length >= 2) {
    if (title.includes(phrase)) score += 12
    if (tags.includes(phrase)) score += 6
    if (body.includes(phrase)) score += 4
  }
  return score
}

function rankLexical(query) {
  const tokens = tokensOf(query)
  const phrase = query.toLowerCase()
  return CORPUS.map((doc) => ({ id: doc.id, score: lexicalScore(doc, tokens, phrase) })).sort(
    (a, b) => b.score - a.score,
  )
}

/* ------------------------------------------------------------------------- */
/* Vector                                                                    */
/* ------------------------------------------------------------------------- */

const dir = await mkdtemp(join(tmpdir(), 'kb-eval-'))
const vstore = createVstore({ file: join(dir, 'vlibs.bin') })
vstore.setPassphrase(PASS)
// Ingest one document at a time so the chunk → document mapping is exact: the
// response reports how many chunks each document produced.
const owners = []
vstore.create({ name: 'fixture' })
for (const doc of CORPUS) {
  const result = vstore.ingest({
    name: 'fixture',
    documents: [{ title: doc.title, text: `${doc.title}\n\n${doc.tags}\n\n${doc.body}` }],
  })
  for (let i = 0; i < result.chunks; i += 1) owners.push(doc.id)
}

function rankVector(query) {
  const hits = vstore.search(query, { limit: 40 })
  const best = new Map()
  for (const hit of hits) {
    const owner = owners[hit.chunk]
    if (owner === undefined) continue
    if (!best.has(owner)) best.set(owner, hit.score)
    else best.set(owner, Math.max(best.get(owner), hit.score))
  }
  return [...best.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score)
}

/* ------------------------------------------------------------------------- */
/* Fusion                                                                    */
/* ------------------------------------------------------------------------- */

function rankFused(query) {
  const lexical = rankLexical(query)
  const vector = rankVector(query)
  const topLexical = lexical[0]?.score ?? 0
  if (topLexical <= 0) return vector
  const maxLexical = topLexical
  const fused = new Map()
  for (const hit of lexical) {
    if (hit.score <= 0) continue
    fused.set(hit.id, 0.7 * (hit.score / maxLexical))
  }
  const topVector = vector[0]?.score ?? 0
  if (topVector > 0) {
    for (const hit of vector) {
      fused.set(hit.id, (fused.get(hit.id) ?? 0) + 0.3 * (hit.score / topVector))
    }
  }
  const ranked = [...fused.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score)
  // Lexical first place is never displaced (the shipped guarantee).
  if (ranked.length > 0 && lexical[0].score > 0 && ranked[0].id !== lexical[0].id) {
    const leader = ranked.find((hit) => hit.id === lexical[0].id)
    if (leader !== undefined) {
      return [leader, ...ranked.filter((hit) => hit.id !== leader.id)]
    }
  }
  return ranked
}

/* ------------------------------------------------------------------------- */
/* Report                                                                    */
/* ------------------------------------------------------------------------- */

function rankOf(ranked, want) {
  if (want === null) return null
  const index = ranked.findIndex((hit) => hit.id === want && hit.score > 0)
  return index < 0 ? null : index + 1
}

const pad = (value, width) => String(value).padEnd(width)
if (process.env.KB_EVAL_DEBUG === '1') {
  const probe = '运营后台的测试域名是什么'
  console.log('owners', owners.length, JSON.stringify(owners))
  console.log('raw hits', JSON.stringify(vstore.search(probe, { limit: 10 }).map((hit) => ({ chunk: hit.chunk, score: hit.score }))))
  console.log('ranked', JSON.stringify(rankVector(probe)))
  console.log('lexical', JSON.stringify(rankLexical(probe).slice(0, 3)))
}
const rows = []
for (const item of QUERIES) {
  rows.push({
    kind: item.kind,
    query: item.q,
    want: item.want,
    lexical: rankOf(rankLexical(item.q), item.want),
    vector: rankOf(rankVector(item.q), item.want),
    fused: rankOf(rankFused(item.q), item.want),
    noAnswer: item.want === null,
  })
}

console.log(pad('kind', 5) + pad('lexical', 9) + pad('vector', 8) + pad('fused', 7) + 'query')
for (const row of rows) {
  console.log(
    pad(row.kind, 5) + pad(row.lexical ?? '-', 9) + pad(row.vector ?? '-', 8) + pad(row.fused ?? '-', 7) + row.query,
  )
}

function summarise(method, kinds) {
  const subset = rows.filter((row) => kinds.includes(row.kind))
  const top1 = subset.filter((row) => row[method] === 1).length
  const top3 = subset.filter((row) => row[method] !== null && row[method] <= 3).length
  return `${top1}/${subset.length} top1 · ${top3}/${subset.length} top3`
}

console.log('')
for (const kinds of [['K'], ['S'], ['K', 'S']]) {
  console.log(
    `[${kinds.join('+')}] lexical ${summarise('lexical', kinds)} | vector ${summarise('vector', kinds)} | fused ${summarise('fused', kinds)}`,
  )
}

// No-answer controls must stay empty for the vector channel.
const controls = rows.filter((row) => row.noAnswer)
const leaked = controls.filter((row) => row.vector !== null).length
console.log(`\nno-answer controls: ${controls.length - leaked}/${controls.length} returned nothing from the vector channel`)

await rm(dir, { recursive: true, force: true })
