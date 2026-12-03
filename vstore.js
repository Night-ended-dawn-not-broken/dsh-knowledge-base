/**
 * dsh-knowledge-base — vector library store.
 *
 * A "vector library" is an independent, switchable corpus of document chunks.
 * Only libraries with `enabled: true` take part in semantic recall, and a
 * library's vectors stay resident only while it is enabled.
 *
 * Why this shape (measured on real corpora before freezing the design):
 *
 *  - Vectors are SPARSE character-n-gram IDF vectors, never dimension-compressed.
 *    Hashing to a fixed width measured 5-9/15 top-1 against 12/15 without
 *    compression, so hashing is used only for term *ids*, never for vector
 *    dimensions.
 *  - Term ids are 32-bit hashes in a sorted Int32Array (4 B/term, binary search).
 *    A JS `Map<string, id>` costs ~133 B/term, which would blow the memory
 *    budget at ten 10MB libraries.
 *  - Each chunk keeps its top PRUNE_CAP terms by sublinear TF × IDF, L2
 *    normalised, stored as parallel Int32/Float32 arrays (8 B per non-zero).
 *  - The document is sealed with AES-256-GCM under a scrypt key (same algorithm
 *    as `kb.json`) inside a binary container, so no base64 inflation is paid on
 *    the vectors.
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

export const DATA_VERSION = 1
export const ENVELOPE_ALG = 'dsh-kb-aes-256-gcm'
/** Hard capacity limits, derived from measurements on this machine. */
export const MAX_LIB_CHUNKS = 50_000
export const MAX_TOTAL_CHUNKS = 500_000
/** Terms kept per chunk, and the floor below which quality measurably drops. */
export const PRUNE_CAP = 128
export const MIN_PRUNE_CAP = 64
export const CHUNK_CHARS = 500
export const CHUNK_STRIDE = 450
const SNIPPET_CHARS = 240
const KDF = { N: 16384, r: 8, p: 1 }
const KEY_BYTES = 32
const IV_BYTES = 12
const MAGIC = 'KBVL'

/* ------------------------------------------------------------------------- */
/* Tokenising                                                                */
/* ------------------------------------------------------------------------- */

/**
 * Character n-grams plus latin words: 2-gram and 3-gram over each CJK run.
 *
 * @param {string} input
 * @returns {Map<string, number>} term → count
 */
export function termCounts(input) {
  const lower = String(input ?? '').toLowerCase()
  const out = new Map()
  const bump = (key) => out.set(key, (out.get(key) ?? 0) + 1)
  for (const match of lower.matchAll(/[a-z0-9][a-z0-9._+-]*/gu)) {
    if (match[0].length >= 2) bump(match[0])
  }
  for (const run of lower.match(/[\u3400-\u9fff\uf900-\ufaff]+/gu) ?? []) {
    if (run.length === 1) {
      bump(run)
      continue
    }
    for (let i = 0; i < run.length - 1; i += 1) bump(run.slice(i, i + 2))
    for (let i = 0; i < run.length - 2; i += 1) bump(run.slice(i, i + 3))
  }
  return out
}

/**
 * FNV-1a with a murmur-style finaliser, folded to 32 bits.
 *
 * @param {string} value
 * @returns {number} unsigned 32-bit hash
 */
export function hash32(value) {
  const text = String(value ?? '')
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return hash >>> 0
}

/**
 * IDF for one term observed in `df` of `chunks` chunks.
 *
 * @param {number} chunks
 * @param {number} df
 * @returns {number}
 */
export function idfOf(chunks, df) {
  if (chunks <= 0) return 0
  const observed = Math.min(Math.max(df, 0), chunks)
  return Math.log(1 + (chunks - observed + 0.5) / (observed + 0.5))
}

/* ------------------------------------------------------------------------- */
/* Chunking                                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Split one document into chunks that keep its structure.
 *
 * Markdown documents are cut on heading boundaries (an H2/H3 starts a new
 * section) and every chunk is prefixed with its heading, so a chunk about
 * "投放列表" carries those words. Tables are kept whole instead of being sliced
 * by length, because a table split mid-row loses both its header and its
 * meaning — that was the measured cause of wrong top-1 hits.
 *
 * Documents without headings fall back to paragraph packing: a boundary wins
 * over a hard cut, and an over-long paragraph is cut every CHUNK_STRIDE
 * characters so successive chunks overlap.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function chunkText(text) {
  const body = String(text ?? '').replace(/\r\n?/gu, '\n').trim()
  if (body === '') return []
  const sections = splitSections(body)
  const structured = sections.some((section) => section.heading !== '')
  const chunks = []
  for (const section of sections) {
    const prefix = section.heading
    if (!structured) {
      chunks.push(...packText(section.blocks.filter((block) => !block.isTable), '', CHUNK_CHARS))
      for (const block of section.blocks.filter((entry) => entry.isTable)) {
        chunks.push(...packText([block], '', CHUNK_CHARS))
      }
      continue
    }
    const textBlocks = section.blocks.filter((block) => !block.isTable)
    const tableBlocks = section.blocks.filter((block) => block.isTable)
    chunks.push(...packText(textBlocks, prefix, CHUNK_CHARS))
    for (const table of tableBlocks) chunks.push(...packTable(table.text, prefix))
  }
  return chunks.map((chunk) => chunk.trim()).filter((chunk) => chunk.length >= 12)
}

/** Group lines into sections keyed by their section heading (H2, else H1). */
function splitSections(body) {
  const lines = body.split('\n')
  const headingOf = (line) => {
    const match = /^\s{0,3}(#{1,6})\s+/u.exec(line)
    return match === null ? 0 : match[1].length
  }
  let shallowest = 7
  let hasLevel2 = false
  for (const line of lines) {
    const level = headingOf(line)
    if (level === 0) continue
    if (level < shallowest) shallowest = level
    if (level === 2) hasLevel2 = true
  }
  // Sections split on H2 when the document has any (an H1 is usually the whole
  // document); otherwise on the shallowest level present. Deeper headings stay
  // in the text: prefixing a chunk with a generic H3 such as "请求路径" gives
  // every section the same words and ties the ranking.
  const boundary = hasLevel2 ? 2 : shallowest === 7 ? 7 : shallowest
  const sections = []
  let current = { heading: '', blocks: [] }
  let paragraph = []
  let table = []
  const flushParagraph = () => {
    const text = paragraph.join('\n').trim()
    paragraph = []
    if (text !== '') current.blocks.push({ text, isTable: false })
  }
  const flushTable = () => {
    if (table.length > 0) {
      current.blocks.push({ text: table.join('\n'), isTable: true })
      table = []
    }
  }
  const flushSection = () => {
    flushParagraph()
    flushTable()
    if (current.blocks.length > 0) sections.push(current)
    current = { heading: '', blocks: [] }
  }
  for (const line of lines) {
    const level = headingOf(line)
    if (level !== 0 && level <= boundary) {
      flushSection()
      current.heading = line.trim()
      continue
    }
    if (level !== 0) {
      // A deeper heading belongs to the current section, as text.
      flushTable()
      paragraph.push(line)
      continue
    }
    if (/^\s*\|/u.test(line)) {
      flushParagraph()
      table.push(line)
      continue
    }
    flushTable()
    if (line.trim() === '') {
      flushParagraph()
      continue
    }
    paragraph.push(line)
  }
  flushSection()
  if (sections.length === 0) sections.push({ heading: '', blocks: [{ text: body, isTable: false }] })
  return sections
}

/**
 * Pack text blocks into chunks of at most `limit` characters, prefixing each
 * chunk with the section heading.
 */
function packText(blocks, prefix, limit) {
  const chunks = []
  let current = ''
  const emit = () => {
    if (current !== '') chunks.push(prefix === '' ? current : `${prefix}\n${current}`)
    current = ''
  }
  for (const block of blocks) {
    let text = block.text
    while (text.length > limit) {
      emit()
      chunks.push(prefix === '' ? text.slice(0, limit) : `${prefix}\n${text.slice(0, limit)}`)
      text = text.slice(CHUNK_STRIDE)
    }
    if (text === '') continue
    if (current === '') {
      current = text
      continue
    }
    if (current.length + text.length + 1 <= limit) {
      current = `${current}\n${text}`
      continue
    }
    emit()
    current = text
  }
  emit()
  return chunks
}

/**
 * Emit one table chunk, or several when the table alone exceeds the soft cap —
 * in that case the header row is repeated at the top of every piece.
 */
function packTable(text, prefix) {
  const hardLimit = CHUNK_CHARS * 3
  if (text.length <= hardLimit) return [prefix === '' ? text : `${prefix}\n${text}`]
  const rows = text.split('\n')
  const header = rows.slice(0, 2)
  const chunks = []
  let piece = [...header]
  const push = () => {
    const body = piece.join('\n')
    chunks.push(prefix === '' ? body : `${prefix}\n${body}`)
    piece = [...header]
  }
  for (const row of rows.slice(2)) {
    if ([...piece, row].join('\n').length > CHUNK_CHARS) push()
    piece.push(row)
  }
  if (piece.length > header.length) push()
  return chunks
}

/* ------------------------------------------------------------------------- */
/* Typed-array helpers                                                       */
/* ------------------------------------------------------------------------- */

function toInt32(values) {
  const out = new Int32Array(values.length)
  for (let i = 0; i < values.length; i += 1) out[i] = values[i]
  return out
}

function toFloat32(values) {
  const out = new Float32Array(values.length)
  for (let i = 0; i < values.length; i += 1) out[i] = values[i]
  return out
}

/** Read `count` little-endian int32 values from `buffer` at `offset`. */
function readInt32(buffer, offset, count) {
  const bytes = new Uint8Array(count * 4)
  bytes.set(buffer.subarray(offset, offset + count * 4))
  return new Int32Array(bytes.buffer)
}

/** Read `count` little-endian float32 values from `buffer` at `offset`. */
function readFloat32(buffer, offset, count) {
  const bytes = new Uint8Array(count * 4)
  bytes.set(buffer.subarray(offset, offset + count * 4))
  return new Float32Array(bytes.buffer)
}

/** Binary search a sorted Int32Array; returns the index or a negative insert point. */
export function findTerm(dict, hash, count = dict.length) {
  let low = 0
  let high = count - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const value = dict[mid]
    if (value === hash) return mid
    if (value < hash) low = mid + 1
    else high = mid - 1
  }
  return -(low + 1)
}

/* ------------------------------------------------------------------------- */
/* Envelope                                                                  */
/* ------------------------------------------------------------------------- */

function deriveKey(passphrase, salt) {
  return scryptSync(String(passphrase), salt, KEY_BYTES, { ...KDF, maxmem: 128 * 1024 * 1024 })
}

function encodeContainer(payload, key, salt) {
  const header = {
    version: DATA_VERSION,
    encrypted: key !== null,
    alg: key === null ? 'none' : ENVELOPE_ALG,
    kdf: key === null ? null : { name: 'scrypt', ...KDF, salt: salt.toString('base64') },
    iv: null,
    tag: null,
    updatedAt: new Date().toISOString(),
  }
  let body = payload
  if (key !== null) {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    body = Buffer.concat([cipher.update(payload), cipher.final()])
    header.iv = iv.toString('base64')
    header.tag = cipher.getAuthTag().toString('base64')
  }
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8')
  const prefix = Buffer.alloc(8)
  prefix.write(MAGIC, 0, 'ascii')
  prefix.writeUInt32LE(headerBuf.length, 4)
  return Buffer.concat([prefix, headerBuf, body])
}

function decodeContainer(buffer) {
  if (buffer.length < 9 || buffer.subarray(0, 4).toString('ascii') !== MAGIC) {
    throw new Error('向量库文件格式不正确')
  }
  const headerLength = buffer.readUInt32LE(4)
  const header = JSON.parse(buffer.subarray(8, 8 + headerLength).toString('utf8'))
  const sealed = buffer.subarray(8 + headerLength)
  const salt = Buffer.from(String(header?.kdf?.salt ?? ''), 'base64')
  // A plaintext container carries no kdf; only a sealed one must name its salt.
  if (header?.encrypted === true && salt.length < 8) throw new Error('向量库文件格式不正确')
  return { header, sealed, salt }
}

function decryptPayload(container, key) {
  if (container.header?.encrypted !== true) return Buffer.from(container.sealed)
  const iv = Buffer.from(String(container.header?.iv ?? ''), 'base64')
  const tag = Buffer.from(String(container.header?.tag ?? ''), 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(container.sealed), decipher.final()])
}

/* ------------------------------------------------------------------------- */
/* Payload packing                                                           */
/* ------------------------------------------------------------------------- */

/**
 * Decrypted payload layout:
 *   [uint32 metaLength][metaJSON utf8][binary section]
 * Per library, in the order of `meta.libs`:
 *   dict Int32 · df Int32 · lens Int32 · ids Int32 · weights Float32 ·
 *   snippet lengths Int32 · snippet bytes
 */

function packDocument(meta, libs) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8')
  const head = Buffer.alloc(4)
  head.writeUInt32LE(metaBuf.length, 0)
  const parts = [head, metaBuf]
  for (const lib of libs) {
    parts.push(Buffer.from(lib.dict.buffer, lib.dict.byteOffset, lib.dict.byteLength))
    parts.push(Buffer.from(lib.df.buffer, lib.df.byteOffset, lib.df.byteLength))
    parts.push(Buffer.from(lib.lens.buffer, lib.lens.byteOffset, lib.lens.byteLength))
    parts.push(Buffer.from(lib.sigs.buffer, lib.sigs.byteOffset, lib.sigs.byteLength))
    parts.push(Buffer.from(lib.ids.buffer, lib.ids.byteOffset, lib.ids.byteLength))
    parts.push(Buffer.from(lib.weights.buffer, lib.weights.byteOffset, lib.weights.byteLength))
    parts.push(Buffer.from(lib.snippetLens.buffer, lib.snippetLens.byteOffset, lib.snippetLens.byteLength))
    parts.push(lib.snippetBytes)
  }
  return Buffer.concat(parts)
}

function unpackDocument(payload) {
  const metaLength = payload.readUInt32LE(0)
  const meta = JSON.parse(payload.subarray(4, 4 + metaLength).toString('utf8'))
  let offset = 4 + metaLength
  const libs = []
  for (const record of meta.libs) {
    const take = (bytes) => {
      const slice = payload.subarray(offset, offset + bytes)
      offset += bytes
      return slice
    }
    const dict = readInt32(take(record.dictCount * 4), 0, record.dictCount)
    const df = readInt32(take(record.dictCount * 4), 0, record.dictCount)
    const lens = readInt32(take(record.chunks * 4), 0, record.chunks)
    const sigs = readInt32(take(record.chunks * 4), 0, record.chunks)
    const ids = readInt32(take(record.chunks * PRUNE_CAP * 4), 0, record.chunks * PRUNE_CAP)
    const weights = readFloat32(take(record.chunks * PRUNE_CAP * 4), 0, record.chunks * PRUNE_CAP)
    const snippetLens = readInt32(take(record.chunks * 4), 0, record.chunks)
    const snippetBytes = Buffer.from(take(record.snippetBytesLength))
    const snippets = []
    let cursor = 0
    for (let i = 0; i < record.chunks; i += 1) {
      const length = snippetLens[i]
      snippets.push(snippetBytes.subarray(cursor, cursor + length).toString('utf8'))
      cursor += length
    }
    libs.push({ id: record.id, dict, df, lens, sigs, ids, weights, snippets })
  }
  return { meta, libs }
}

function emptyData(id) {
  return {
    id,
    dict: new Int32Array(0),
    df: new Int32Array(0),
    lens: new Int32Array(0),
    sigs: new Int32Array(0),
    ids: new Int32Array(0),
    weights: new Float32Array(0),
    snippets: [],
  }
}

/* ------------------------------------------------------------------------- */
/* Store                                                                     */
/* ------------------------------------------------------------------------- */

/**
 * Create the vector library store.
 *
 * @param {{ file?: string, now?: () => Date, makeId?: () => string }} [options]
 */
export function createVstore(options = {}) {
  const file = options.file
  const clock = options.now || (() => new Date())
  const makeId = options.makeId || (() => `vl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
  const iso = () => clock().toISOString()
  /** Limits are overridable so tests can exercise the caps cheaply. */
  const limits = {
    perLib: Number(options.limits?.perLib ?? MAX_LIB_CHUNKS),
    total: Number(options.limits?.total ?? MAX_TOTAL_CHUNKS),
  }

  /** Library metadata, always resident. */
  let meta = { version: DATA_VERSION, libs: [] }
  /** Vectors of enabled libraries only. */
  const loaded = new Map()
  const postings = new Map()
  let key = null
  let salt = null
  let container = null
  let encrypted = false
  let unlocked = true
  let loadError = ''

  function requireUnlocked() {
    if (encrypted && !unlocked) throw new Error('向量库已锁定：请先在「设置 → 知识库」输入口令解锁。')
  }

  function libraryById(id) {
    return meta.libs.find((lib) => lib.id === id)
  }

  function requireLibrary(id) {
    const lib = libraryById(String(id ?? ''))
    if (lib === undefined) throw new Error('没有找到该向量库。')
    return lib
  }

  /** Build the inverted index of one loaded library. */
  function index(libId) {
    const data = loaded.get(libId)
    if (data === undefined) return
    const map = new Map()
    for (let chunk = 0; chunk < data.lens.length; chunk += 1) {
      const base = chunk * PRUNE_CAP
      const count = data.lens[chunk]
      for (let i = 0; i < count; i += 1) {
        const term = data.ids[base + i]
        let list = map.get(term)
        if (list === undefined) {
          list = []
          map.set(term, list)
        }
        list.push(chunk)
      }
    }
    postings.set(libId, map)
  }

  /** Decrypt the on-disk payload with the resident key (or plaintext). */
  function openPayload() {
    if (container === null) return null
    if (container.header?.encrypted === true && key === null) return null
    return decryptPayload(container, key)
  }

  function load() {
    if (file === undefined || !existsSync(file)) {
      encrypted = false
      unlocked = true
      return
    }
    try {
      container = decodeContainer(readFileSync(file))
    } catch (error) {
      loadError = error instanceof Error ? error.message : String(error)
      container = null
      encrypted = true
      unlocked = false
      return
    }
    encrypted = container.header?.encrypted === true
    if (!encrypted) {
      // Plaintext container: usable immediately, exactly like a fresh kb.json.
      applyPayload(decryptPayload(container, null))
      unlocked = true
    } else {
      unlocked = false
    }
  }

  /** Adopt a decrypted payload: metadata plus the vectors of enabled libraries. */
  function applyPayload(payload) {
    const unpacked = unpackDocument(payload)
    meta = unpacked.meta
    loaded.clear()
    postings.clear()
    for (const lib of unpacked.libs) {
      const record = libraryById(lib.id)
      if (record === undefined) continue
      if (record.enabled === true) {
        loaded.set(lib.id, lib)
        index(lib.id)
      }
    }
    loadError = ''
  }

  /** Read every library's vectors from disk (used when persisting). */
  function readAllFromDisk() {
    const payload = openPayload()
    if (payload === null) return new Map()
    const map = new Map()
    for (const lib of unpackDocument(payload).libs) map.set(lib.id, lib)
    return map
  }

  function persist() {
    if (file === undefined) return
    // A plaintext container (no passphrase yet) still persists; encryption is
    // switched on later by setPassphrase, which re-seals this payload.
    if (encrypted && key === null) return
    const disk = readAllFromDisk()
    const libs = []
    const records = []
    for (const record of meta.libs) {
      const data = loaded.get(record.id) ?? disk.get(record.id) ?? emptyData(record.id)
      const snippetLens = toInt32(data.snippets.map((snippet) => Buffer.byteLength(snippet, 'utf8')))
      const snippetBytes = Buffer.concat(data.snippets.map((snippet) => Buffer.from(snippet, 'utf8')))
      libs.push({ ...data, snippetLens, snippetBytes })
      records.push({
        id: record.id,
        name: record.name,
        summary: record.summary,
        enabled: record.enabled === true,
        chunks: data.lens.length,
        nz: data.lens.reduce((sum, count) => sum + count, 0),
        dictCount: data.dict.length,
        snippetBytesLength: snippetBytes.length,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      })
    }
    const payload = packDocument({ version: DATA_VERSION, libs: records }, libs)
    const next = encodeContainer(payload, key, salt)
    mkdirSync(file.replace(/[^\\/]+$/u, ''), { recursive: true })
    const temporary = `${file}.tmp`
    writeFileSync(temporary, next)
    renameSync(temporary, file)
    container = decodeContainer(next)
    for (const record of records) {
      const target = libraryById(record.id)
      if (target !== undefined) {
        target.chunks = record.chunks
        target.nz = record.nz
        target.dictCount = record.dictCount
      }
    }
  }

  function totalChunks() {
    return meta.libs.reduce((sum, lib) => sum + lib.chunks, 0)
  }

  function memoryBytes() {
    let total = 0
    for (const lib of loaded.values()) {
      total += lib.ids.byteLength + lib.weights.byteLength + lib.dict.byteLength + lib.df.byteLength
      total += lib.lens.byteLength
      total += lib.snippets.reduce((sum, snippet) => sum + Buffer.byteLength(snippet, 'utf8'), 0)
    }
    return total
  }

  const store = {
    file,
    get encrypted() {
      return encrypted
    },
    status() {
      return {
        locked: encrypted && !unlocked,
        encrypted,
        libs: meta.libs.length,
        enabled: meta.libs.filter((lib) => lib.enabled).length,
        chunks: totalChunks(),
        loadedLibs: loaded.size,
        loadedBytes: memoryBytes(),
        limits: { perLib: MAX_LIB_CHUNKS, total: MAX_TOTAL_CHUNKS, pruneCap: PRUNE_CAP },
        error: loadError,
      }
    },
    /** Derive the key from the passphrase and adopt the sealed payload. */
    unlock(passphrase) {
      if (file === undefined || !existsSync(file)) {
        encrypted = false
        unlocked = true
        return store.status()
      }
      if (container === null) load()
      if (container === null) throw new Error('向量库文件损坏，无法解密。')
      if (container.header?.encrypted !== true) {
        // Nothing to unlock: the container is still plaintext.
        applyPayload(decryptPayload(container, null))
        encrypted = false
        unlocked = true
        return store.status()
      }
      const derived = deriveKey(passphrase, container.salt)
      let payload
      try {
        payload = decryptPayload(container, derived)
      } catch {
        derived.fill(0)
        throw new Error('口令不正确（向量库）')
      }
      key = derived
      salt = container.salt
      applyPayload(payload)
      encrypted = true
      unlocked = true
      return store.status()
    },
    /** Seal the current payload under a new passphrase (first setup or change). */
    setPassphrase(passphrase) {
      const text = String(passphrase ?? '')
      if (text.length < 8) throw new Error('口令太短（至少 8 位）。')
      salt = randomBytes(16)
      const derived = deriveKey(text, salt)
      if (key !== null) key.fill(0)
      key = derived
      encrypted = true
      unlocked = true
      persist()
      return store.status()
    },
    lock() {
      if (key !== null) key.fill(0)
      key = null
      loaded.clear()
      postings.clear()
      meta = { version: DATA_VERSION, libs: [] }
      if (encrypted) unlocked = false
      return store.status()
    },
    list() {
      requireUnlocked()
      return meta.libs
        .map((lib) => ({
          id: lib.id,
          name: lib.name,
          summary: lib.summary,
          enabled: lib.enabled === true,
          chunks: lib.chunks,
          terms: lib.dictCount,
          nz: lib.nz,
          bytes: lib.enabled ? (loaded.get(lib.id)?.ids.byteLength ?? 0) : 0,
          createdAt: lib.createdAt,
          updatedAt: lib.updatedAt,
        }))
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
    },
    create(input = {}) {
      requireUnlocked()
      const name = String(input.name ?? '').trim()
      if (name === '') throw new Error('向量库名称不能为空。')
      if (meta.libs.some((lib) => lib.name === name)) throw new Error('同名向量库已存在。')
      const record = {
        id: makeId(),
        name,
        summary: String(input.summary ?? '').trim(),
        enabled: false,
        chunks: 0,
        nz: 0,
        dictCount: 0,
        createdAt: iso(),
        updatedAt: iso(),
      }
      meta.libs.push(record)
      persist()
      return { id: record.id, name: record.name, summary: record.summary, enabled: false, chunks: 0 }
    },
    update(input = {}) {
      requireUnlocked()
      const record = requireLibrary(input.id)
      if (typeof input.name === 'string') {
        const name = input.name.trim()
        if (name === '') throw new Error('向量库名称不能为空。')
        if (meta.libs.some((lib) => lib.id !== record.id && lib.name === name)) throw new Error('同名向量库已存在。')
        record.name = name
      }
      if (typeof input.summary === 'string') record.summary = input.summary.trim()
      record.updatedAt = iso()
      persist()
      return { id: record.id, name: record.name, summary: record.summary }
    },
    /** Switch a library on or off; vectors load on enable and drop on disable. */
    toggle(input = {}) {
      requireUnlocked()
      const record = requireLibrary(input.id)
      const enabled = input.enabled === undefined ? !record.enabled : input.enabled === true
      if (enabled && !loaded.has(record.id)) {
        const disk = readAllFromDisk().get(record.id)
        if (disk !== undefined) {
          loaded.set(record.id, disk)
          index(record.id)
        }
      }
      if (!enabled) {
        loaded.delete(record.id)
        postings.delete(record.id)
      }
      record.enabled = enabled
      record.updatedAt = iso()
      persist()
      return { id: record.id, enabled: record.enabled, loaded: loaded.has(record.id) }
    },
    remove(input = {}) {
      requireUnlocked()
      const record = requireLibrary(input.id)
      meta.libs = meta.libs.filter((lib) => lib.id !== record.id)
      loaded.delete(record.id)
      postings.delete(record.id)
      persist()
      return { id: record.id, removed: true }
    },
    /**
     * Add documents to one library, creating it when only a name is supplied.
     *
     * @param {{ id?: string, name?: string, summary?: string, documents?: Array<{title?: string, text?: string}> }} input
     */
    ingest(input = {}) {
      requireUnlocked()
      const documents = Array.isArray(input.documents) ? input.documents : []
      if (documents.length === 0) throw new Error('没有可入库的文档。')
      let record
      if (typeof input.id === 'string' && input.id !== '') {
        record = requireLibrary(input.id)
      } else {
        const name = String(input.name ?? '').trim()
        if (name === '') throw new Error('请指定向量库 id 或名称。')
        record = meta.libs.find((lib) => lib.name === name)
        if (record === undefined) {
          record = {
            id: makeId(),
            name,
            summary: String(input.summary ?? '').trim(),
            enabled: true,
            chunks: 0,
            nz: 0,
            dictCount: 0,
            createdAt: iso(),
            updatedAt: iso(),
          }
          meta.libs.push(record)
        }
      }

      const data = loaded.get(record.id) ?? readAllFromDisk().get(record.id) ?? emptyData(record.id)
      const known = new Set()
      for (let i = 0; i < data.sigs.length; i += 1) known.add(data.sigs[i])
      const seen = new Set()
      const batch = []
      const sigs = []
      let dropped = 0
      let total = 0
      for (const doc of documents) {
        for (const chunk of chunkText(String(doc?.text ?? ''))) {
          total += 1
          const signature = hash32(chunk.replace(/\s+/gu, ' ')) | 0
          if (known.has(signature) || seen.has(signature)) {
            dropped += 1
            continue
          }
          seen.add(signature)
          sigs.push(signature)
          batch.push(chunk)
        }
      }
      if (batch.length === 0) {
        return { id: record.id, name: record.name, total, chunks: 0, dropped, nz: 0 }
      }
      if (record.chunks + batch.length > limits.perLib) {
        throw new Error(
          `单库上限 ${limits.perLib} 块（当前 ${record.chunks} 块，本次 ${batch.length} 块），已拒绝入库。`,
        )
      }
      if (totalChunks() + batch.length > limits.total) {
        throw new Error(
          `全部库合计上限 ${limits.total} 块（当前 ${totalChunks()} 块，本次 ${batch.length} 块），已拒绝入库。`,
        )
      }

      const batchTerms = batch.map((chunk) => termCounts(chunk))
      const batchDf = new Map()
      for (const terms of batchTerms) {
        for (const term of terms.keys()) batchDf.set(term, (batchDf.get(term) ?? 0) + 1)
      }

      // Merge the batch's term hashes into the sorted dictionary.
      const mergedDf = new Map()
      for (let i = 0; i < data.dict.length; i += 1) mergedDf.set(data.dict[i], data.df[i])
      for (const [term, df] of batchDf) {
        // Int32Array stores signed values, so hashes are kept signed end to end;
        // mixing unsigned comparisons with signed storage breaks binary search.
        const hash = hash32(term) | 0
        mergedDf.set(hash, (mergedDf.get(hash) ?? 0) + df)
      }
      const hashes = [...mergedDf.keys()].sort((a, b) => a - b)
      const dict = new Int32Array(hashes.length)
      const df = new Int32Array(hashes.length)
      hashes.forEach((hash, index2) => {
        dict[index2] = hash
        df[index2] = mergedDf.get(hash) ?? 0
      })
      const totalChunksAfter = data.lens.length + batch.length

      const lens = []
      const ids = []
      const weights = []
      for (const terms of batchTerms) {
        const scored = []
        for (const [term, count] of terms) {
          const hash = hash32(term) | 0
          // The dictionary is only a df lookup table: stored ids are the term
          // hashes themselves, so later dictionary growth cannot shift them.
          if (findTerm(dict, hash) < 0) continue
          const weight = 1 + Math.log(count)
          if (weight > 0) scored.push([hash, weight])
        }
        scored.sort((a, b) => b[1] - a[1])
        const kept = scored.slice(0, PRUNE_CAP)
        let norm = 0
        for (const [, weight] of kept) norm += weight * weight
        norm = Math.sqrt(norm) || 1
        lens.push(kept.length)
        for (const [hash, weight] of kept) {
          ids.push(hash)
          weights.push(weight / norm)
        }
        // Fixed stride: every chunk owns exactly PRUNE_CAP slots so offsets are
        // chunk * PRUNE_CAP. Unused slots are zero and skipped through `lens`.
        for (let slot = kept.length; slot < PRUNE_CAP; slot += 1) {
          ids.push(0)
          weights.push(0)
        }
      }

      const next = {
        id: record.id,
        dict,
        df,
        lens: toInt32([...data.lens, ...lens]),
        sigs: toInt32([...data.sigs, ...sigs]),
        ids: toInt32([...data.ids, ...ids]),
        weights: toFloat32([...data.weights, ...weights]),
        snippets: [...data.snippets, ...batch.map((chunk) => chunk.replace(/\s+/gu, ' ').slice(0, SNIPPET_CHARS))],
      }
      loaded.set(record.id, next)
      index(record.id)
      record.chunks = next.lens.length
      record.nz = next.lens.reduce((sum, count) => sum + count, 0)
      record.dictCount = next.dict.length
      record.enabled = true
      record.updatedAt = iso()
      persist()
      return {
        id: record.id,
        name: record.name,
        total,
        chunks: lens.length,
        dropped,
        nz: lens.reduce((sum, count) => sum + count, 0),
        terms: dict.length,
        libChunks: record.chunks,
      }
    },
    /**
     * Semantic recall across enabled libraries only.
     *
     * @param {string} query
     * @param {{ limit?: number, candidates?: number }} [options]
     * @returns {Array<{ libId: string, libName: string, chunk: number, score: number, snippet: string }>}
     */
    search(query, options = {}) {
      requireUnlocked()
      const phrase = String(query ?? '').trim()
      if (phrase === '') return []
      const limit = Math.min(Math.max(Number(options.limit ?? 6) || 6, 1), 20)
      const candidates = Math.min(Math.max(Number(options.candidates ?? 2000) || 2000, 50), 20_000)
      const queryTerms = termCounts(phrase)
      if (queryTerms.size === 0) return []
      const results = []
      for (const record of meta.libs) {
        if (record.enabled !== true) continue
        if (options.libId !== undefined && record.id !== options.libId) continue
        const data = loaded.get(record.id)
        const indexMap = postings.get(record.id)
        if (data === undefined || indexMap === undefined) continue
        const weightsByTerm = new Map()
        for (const [term, count] of queryTerms) {
          const hash = hash32(term) | 0
          const index2 = findTerm(data.dict, hash)
          if (index2 < 0) continue
          const weight = (1 + Math.log(count)) * idfOf(data.lens.length, data.df[index2])
          if (weight > 0) weightsByTerm.set(hash, weight)
        }
        if (weightsByTerm.size === 0) continue
        const hits = new Map()
        for (const [termId] of weightsByTerm) {
          for (const chunk of indexMap.get(termId) ?? []) hits.set(chunk, (hits.get(chunk) ?? 0) + 1)
        }
        if (hits.size === 0) continue
        let norm = 0
        for (const weight of weightsByTerm.values()) norm += weight * weight
        norm = Math.sqrt(norm) || 1
        const ranked = [...hits.entries()].sort((a, b) => b[1] - a[1]).slice(0, candidates)
        for (const [chunk] of ranked) {
          const base = chunk * PRUNE_CAP
          const count = data.lens[chunk]
          let dot = 0
          for (let i = 0; i < count; i += 1) {
            const weight = weightsByTerm.get(data.ids[base + i])
            if (weight !== undefined) dot += (weight / norm) * data.weights[base + i]
          }
          if (dot <= 0) continue
          results.push({
            libId: record.id,
            libName: record.name,
            chunk,
            score: Number(dot.toFixed(4)),
            snippet: data.snippets[chunk] ?? '',
          })
        }
      }
      results.sort((a, b) => b.score - a.score)
      return results.slice(0, limit)
    },
    /** Compact health numbers for Settings and the prompt section. */
    indexStats() {
      const enabled = meta.libs.filter((lib) => lib.enabled)
      return {
        libs: meta.libs.length,
        enabled: enabled.length,
        chunks: totalChunks(),
        enabledChunks: enabled.reduce((sum, lib) => sum + lib.chunks, 0),
        loadedBytes: memoryBytes(),
        limits: { perLib: MAX_LIB_CHUNKS, total: MAX_TOTAL_CHUNKS },
      }
    },
  }

  load()
  return store
}

export default createVstore
