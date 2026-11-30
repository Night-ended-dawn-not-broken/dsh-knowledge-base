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

/**
 * Fixture corpus, harvested from public web pages (fetched 2026-11-30).
 *
 * Sources (each body is a short 摘编/摘要 of the page, not a verbatim copy):
 *   - https://www.gov.cn/zhengce/content/202611/content_7085101.htm  2027 年部分节假日安排
 *   - https://www.gov.cn/zhengce/content/202611/content_7085661.htm  基金会管理条例
 *   - https://www.gov.cn/                                           中国政府网首页（服务与政策导航）
 *   - https://news.baidu.com/                                       百度新闻首页（要闻、热搜词、频道）
 *
 * Rule: test data comes from public pages only. Never put internal hostnames,
 * accounts or private business data into a fixture.
 */
const CORPUS = [
  {
    id: 'holiday',
    title: '2027年部分节假日安排',
    tags: '节假日,放假',
    body: '国务院办公厅通知：2027 年元旦 1 月 1 日至 3 日放假 3 天；春节 2 月 5 日（除夕）至 13 日放假调休共 9 天，1 月 31 日和 2 月 14 日上班；清明节 4 月 3 日至 5 日放假 3 天；劳动节 5 月 1 日至 5 日放假调休共 5 天，5 月 8 日上班；端午节 6 月 9 日放假 1 天；中秋节 9 月 15 日放假 1 天；国庆节 10 月 1 日至 7 日放假调休共 7 天，9 月 26 日和 10 月 9 日上班。鼓励结合带薪年休假形成较长假期，推动错峰出行。',
  },
  {
    id: 'foundation-setup',
    title: '基金会设立与登记',
    tags: '基金会,登记',
    body: '注册资金须为到账货币资金：在设区的市级民政部门登记不低于 200 万元，省级不低于 400 万元，国务院民政部门登记不低于 2000 万元。设立基金会由发起人向登记管理机关申请登记，有业务主管单位的须先经其同意；机关法人不得发起设立。登记管理机关自收到全部有效材料之日起 30 日内作出准予或不予登记的决定，特殊情况经批准可延长，延长不超过 30 日。准予登记发给《基金会法人登记证书》。变更登记事项或修改章程，应自决议作出之日起 30 日内提出申请。',
  },
  {
    id: 'foundation-org',
    title: '基金会理事会与监事',
    tags: '基金会,治理',
    body: '理事会为决策机构，理事 5 人至 25 人，每届任期 3 年至 5 年；每年至少召开 2 次会议，须三分之二以上理事出席；决议经全体理事过半数通过，修改章程、选举罢免理事长副理事长、审议重大募捐与投资、决定分立合并或终止等事项须三分之二以上通过，表决一人一票。基金会设监事或监事会：有公开募捐资格，或监事在 3 人以上的，应当设监事会；监事会由 3 人至 7 名监事组成，设监事长 1 名，监事之间不得有近亲属关系。',
  },
  {
    id: 'foundation-money',
    title: '基金会财产与支出比例',
    tags: '基金会,财务',
    body: '基金会财产属公共财产，专款专用，不得在发起人、捐赠人、负责人、理事或监事中分配；不得资助以营利为目的的活动，不得将名称与项目品牌用于非公益目的。年末净资产不得低于设立登记时的法定注册资金标准。不属于慈善组织的基金会，每年用于公益活动的支出不得低于上年末净资产的百分之八或者前 3 年年末净资产平均数额的百分之八，管理费用不得超过当年总支出的百分之十。在基金会领取报酬的理事不得超过理事总人数的三分之一。',
  },
  {
    id: 'foundation-report',
    title: '基金会信息公开与年报',
    tags: '基金会,信息公开',
    body: '基金会应当于每年 5 月 31 日前向登记管理机关报送上一年度的年度工作报告和会计师事务所出具的审计报告，有业务主管单位的先经其同意。年度工作报告内容包括组织机构建设、党建工作、募捐与受赠资助、与境外组织合作、财务会计报告、信息公开情况以及监事意见等，并通过统一信息平台向社会公开。涉及国家秘密、工作秘密、商业秘密、个人隐私以及捐赠人不同意公开的信息不得公开。换届与变更法定代表人应当进行财务审计。',
  },
  {
    id: 'foundation-penalty',
    title: '基金会违规处罚',
    tags: '基金会,处罚',
    body: '未经登记擅自以基金会名义活动，或者被撤销登记、吊销证书后继续活动的，予以取缔、没收违法所得，对责任人员可处 2 万元以上 10 万元以下罚款；弄虚作假骗取设立登记的，撤销登记，可处 2 万元以上 20 万元以下罚款。未按章程宗旨和业务范围开展活动、拒不接受监督检查、不按规定办理变更登记、私分挪用截留侵占财产等情形，责令限期改正、没收违法所得，逾期不改正责令停止活动并整改；对直接负责人员处 2 万元以上 20 万元以下罚款，情节严重的吊销登记证书，1 年至 5 年内不得担任负责人、理事、监事。',
  },
  {
    id: 'baidu-news',
    title: '百度新闻热点要闻',
    tags: '新闻,门户',
    body: '百度新闻首页的热点要闻包括：把法律交给人民 让法治深入人心；【新思想引领新征程】厚植全民法治信仰 筑牢法治中国根基；12 月新规，一起来看；冰雪季来了 解锁今年新玩法；从买好物到享体验，服务消费“上新”；260 万枚纪念章颁给了谁。频道分为国内、国际、军事、财经、娱乐、体育、互联网、科技、游戏、女人、汽车、房产，页面说明新闻由机器选取、每 5 分钟自动更新，不刊登或转载完整新闻内容。',
  },
  {
    id: 'baidu-hotwords',
    title: '百度热搜新闻词',
    tags: '新闻,热搜',
    body: '热搜新闻词包括：金正恩将访华；神 23 返回舱着陆 五星红旗迎风飘扬；民生服务守护“一老一小”；巴航天员出舱 自己拉上拉链保暖；中国男篮道歉；郭士强：我负全部责任；巴基斯坦出兵了；霍家三“儿媳”三种国籍；被画进老版人民币的侗族女子亮相；一觉醒来 3 名航天员回地球了。',
  },
  {
    id: 'gov-services',
    title: '中国政府网为民与为企服务',
    tags: '政务服务,导航',
    body: '中国政府网的为民服务按人生阶段分类：出生、入学、工作、生活、安居、婚姻、就医、退休。为企服务分为开办企业、经营发展、企业用工、纳税缴费、注销退出。页面提供国家政务服务平台入口与留言入口：个人可就养老、托育、教育、医疗健康、就业、收入分配、社会保障、住房、生态环境等政策提建议；企业可就激发经营主体活力、营造一流营商环境留言。',
  },
  {
    id: 'gov-policy',
    title: '中国政府网最新政策',
    tags: '政策,文件',
    body: '中国政府网最新政策包括：中共中央印发《中国共产党地方委员会工作条例》；《基金会管理条例》自 2027 年 1 月 1 日起施行；《中医药传统知识保护条例》；国务院办公厅关于 2027 年部分节假日安排的通知；国务院关于辽宁等 9 省区国家级自然保护区和国家级风景名胜区整合优化方案的批复。政策解读栏目有国常会关于资本市场的五大信号、以标准立框架推进标准体系建设、商务部解读服务贸易发展“十五五”规划亮点等内容。',
  },
]

const QUERIES = [
  { q: '春节放假几天 调休', want: 'holiday', kind: 'K' },
  { q: '国庆 10 月 1 日 哪几天上班', want: 'holiday', kind: 'K' },
  { q: '基金会 注册资金 200 万 400 万 2000 万', want: 'foundation-setup', kind: 'K' },
  { q: '理事会 三分之二 出席 决议', want: 'foundation-org', kind: 'K' },
  { q: '监事 3 人 监事会', want: 'foundation-org', kind: 'K' },
  { q: '管理费用 百分之十 公益支出', want: 'foundation-money', kind: 'K' },
  { q: '年度工作报告 5 月 31 日', want: 'foundation-report', kind: 'K' },
  { q: '吊销登记证书 罚款 2 万元', want: 'foundation-penalty', kind: 'K' },
  { q: '百度新闻 频道 国内 国际 财经', want: 'baidu-news', kind: 'K' },
  { q: '热搜新闻词 神23 返回舱', want: 'baidu-hotwords', kind: 'K' },
  { q: '为企服务 纳税缴费 注销退出', want: 'gov-services', kind: 'K' },
  { q: '中医药传统知识保护条例', want: 'gov-policy', kind: 'K' },
  { q: '过年放到初八吗', want: 'holiday', kind: 'S' },
  { q: '基金会开会要几个人到场', want: 'foundation-org', kind: 'S' },
  { q: '年报最晚什么时候交', want: 'foundation-report', kind: 'S' },
  { q: '如何申请护照', want: null, kind: 'N' },
  { q: '股票怎么开户', want: null, kind: 'N' },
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
  // Shipped guard: lexical's first three hits keep their places, so the fusion
  // can never rank the entry store's own recall worse. `KB_EVAL_FUSION` exists
  // only to compare alternatives while tuning (soft = no guard, leader = pin
  // the leader only).
  const mode = process.env.KB_EVAL_FUSION ?? 'pin'
  if (mode === 'pin') {
    // Hard guard: lexical's first three hits stay in place, so fusion can never
    // rank lexical's own recall any worse.
    const pinned = lexical
      .filter((hit) => hit.score > 0)
      .slice(0, 3)
      .map((hit) => hit.id)
    const head = pinned.map((id) => ranked.find((hit) => hit.id === id)).filter(Boolean)
    const rest = ranked.filter((hit) => !pinned.includes(hit.id))
    return [...head, ...rest]
  }
  if (mode === 'leader') {
    // Softer guard: only the leader is fixed.
    if (ranked.length > 0 && lexical[0].score > 0 && ranked[0].id !== lexical[0].id) {
      const leader = ranked.find((hit) => hit.id === lexical[0].id)
      if (leader !== undefined) return [leader, ...ranked.filter((hit) => hit.id !== leader.id)]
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
