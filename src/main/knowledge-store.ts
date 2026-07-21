// src/main/knowledge-store.ts
// 知识库存储与检索 —— 主进程模块
//
// 设计目标（对应需求：加知识库 / 页面上传 / 可删除换新 / 不影响回复速度）：
//   1. "写路径"（上传/删除）：把文件切块 → 落盘到 userData 下的索引 JSON。按片段 hash 去重。
//   2. "读路径"（回复时）：索引一次性载入内存，每轮只做本地关键词匹配打分，纯内存、毫秒级。
//
// 检索实现：本地词法（lexical）匹配，不依赖任何 embedding 接口。
//   背景：火山方舟的文本 embedding 模型需在控制台单独开通接入点，且多数已进入下线状态，
//   普通 Ark Key 直接按模型名调用会 404（InvalidEndpointOrModel.NotFound）。为保证开箱即用、
//   且回复链路零网络开销，这里改用中文二元词 + 英文单词的重叠打分。FAQ/话术类知识库效果足够好。
//
// 零原生依赖：纯 JSON + 内存匹配，不引 hnswlib / sqlite-vec 这类需 node-gyp 的库。

import { app } from 'electron'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'

// 切块参数：按字符粗切，带少量重叠，保证语义不被边界切断
const CHUNK_SIZE = 500
const CHUNK_OVERLAP = 80
// 默认检索返回片段数
const DEFAULT_TOP_K = 4
// 检索命中阈值：query 词元中被片段覆盖的比例需高于此值才算相关
const MATCH_THRESHOLD = 0.08

// 检索引擎标识，写进索引便于未来升级时识别旧版本
const RETRIEVAL_ENGINE = 'lexical-v1'

export interface KnowledgeChunk {
  /** 片段内容 hash，作为增量去重与稳定 id */
  hash: string
  text: string
  /** 来源文件名（展示用） */
  source: string
}

export interface KnowledgeSource {
  /** 文件名（同名视为同一来源，重新导入会覆盖） */
  name: string
  /** 该来源切出的片段数 */
  chunkCount: number
  /** 字符数 */
  charCount: number
  importedAt: string
}

export interface KnowledgeIndex {
  version: 1
  engine: string
  updatedAt: string
  sources: KnowledgeSource[]
  chunks: KnowledgeChunk[]
}

export interface KnowledgeStatus {
  enabled: boolean
  sourceCount: number
  chunkCount: number
  updatedAt: string | null
  sources: Array<Omit<KnowledgeSource, never>>
}

const SUPPORTED_EXT = new Set(['.txt', '.md', '.markdown', '.json', '.csv'])

let memoryIndex: KnowledgeIndex | null = null

function getKnowledgeDir(): string {
  return path.join(app.getPath('userData'), 'knowledge')
}

function getIndexPath(): string {
  return path.join(getKnowledgeDir(), 'index.json')
}

function emptyIndex(): KnowledgeIndex {
  return {
    version: 1,
    engine: RETRIEVAL_ENGINE,
    updatedAt: new Date().toISOString(),
    sources: [],
    chunks: []
  }
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/** 从磁盘加载索引到内存（启动时 / 首次检索时调用） */
export async function loadKnowledgeIndex(): Promise<KnowledgeIndex> {
  if (memoryIndex) return memoryIndex
  try {
    const raw = await readFile(getIndexPath(), 'utf8')
    const parsed = JSON.parse(raw) as KnowledgeIndex
    if (parsed && parsed.version === 1 && Array.isArray(parsed.chunks)) {
      // 兼容旧版（曾带 embedding 字段）：只取需要的字段，多余字段忽略即可
      memoryIndex = {
        version: 1,
        engine: parsed.engine || RETRIEVAL_ENGINE,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        sources: Array.isArray(parsed.sources) ? parsed.sources : [],
        chunks: parsed.chunks.map((c) => ({
          hash: c.hash,
          text: c.text,
          source: c.source
        }))
      }
      return memoryIndex
    }
  } catch {
    // 不存在或损坏 → 用空索引
  }
  memoryIndex = emptyIndex()
  return memoryIndex
}

async function persistIndex(index: KnowledgeIndex): Promise<void> {
  await mkdir(getKnowledgeDir(), { recursive: true })
  index.updatedAt = new Date().toISOString()
  await writeFile(getIndexPath(), JSON.stringify(index), 'utf8')
  memoryIndex = index
}

/** 把长文本切成带重叠的片段 */
function chunkText(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return []

  const chunks: string[] = []
  let start = 0
  while (start < normalized.length) {
    const end = Math.min(start + CHUNK_SIZE, normalized.length)
    const piece = normalized.slice(start, end).trim()
    if (piece) chunks.push(piece)
    if (end >= normalized.length) break
    start = end - CHUNK_OVERLAP
    if (start < 0) start = 0
  }
  return chunks
}

/**
 * 把文本转成词元集合，用于词法匹配。
 *  - 英文/数字：按非字母数字切词，保留长度 >= 2 的词
 *  - 中文：取连续中文串的二元词（bigram）；单字串则保留单字
 * 用 Set 去重，匹配时按"被覆盖比例"打分。
 */
function tokenize(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = String(text).toLowerCase()

  // 英文 / 数字词
  const words = lower.match(/[a-z0-9]+/g) || []
  for (const w of words) {
    if (w.length >= 2) tokens.add(w)
  }

  // 中文：对每段连续中文取二元词
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run)
      continue
    }
    for (let i = 0; i + 1 < run.length; i++) {
      tokens.add(run.slice(i, i + 2))
    }
  }

  return tokens
}

function readSupportedExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (!SUPPORTED_EXT.has(ext)) {
    throw new Error(`不支持的文件类型: ${ext}（仅支持 txt / md / json / csv）`)
  }
  return ext
}

async function readSupportedFile(filePath: string): Promise<string> {
  readSupportedExt(filePath)
  const info = await stat(filePath)
  // 单文件上限 10MB，防止误传超大文件
  if (info.size > 10 * 1024 * 1024) {
    throw new Error('文件过大（上限 10MB）')
  }
  return readFile(filePath, 'utf8')
}

/**
 * 导入一个知识库文件（写路径）。
 * 同名来源会先移除旧片段再写入新内容（即"换新"）。
 * 不再需要 apiKey（本地检索，无需向量化）；保留参数仅为兼容调用方。
 */
export async function importKnowledgeFile(
  filePath: string,
  _apiKey?: string
): Promise<KnowledgeStatus> {
  const content = await readSupportedFile(filePath)
  const name = path.basename(filePath)
  const pieces = chunkText(content)
  if (pieces.length === 0) {
    throw new Error('文件内容为空，无法导入')
  }

  const index = await loadKnowledgeIndex()

  // 先移除同名旧来源的片段（覆盖式导入）
  index.chunks = index.chunks.filter((chunk) => chunk.source !== name)
  index.sources = index.sources.filter((source) => source.name !== name)

  // 写入本次来源的片段（按顺序，hash 去重）
  const seen = new Set<string>()
  for (const text of pieces) {
    const hash = hashText(`${name}:${text}`)
    if (seen.has(hash)) continue
    seen.add(hash)
    index.chunks.push({ hash, text, source: name })
  }

  index.sources.push({
    name,
    chunkCount: seen.size,
    charCount: content.length,
    importedAt: new Date().toISOString()
  })

  await persistIndex(index)
  return getStatusFromIndex(index)
}

/** 删除某个来源（按文件名） */
export async function removeKnowledgeSource(name: string): Promise<KnowledgeStatus> {
  const index = await loadKnowledgeIndex()
  index.chunks = index.chunks.filter((chunk) => chunk.source !== name)
  index.sources = index.sources.filter((source) => source.name !== name)
  await persistIndex(index)
  return getStatusFromIndex(index)
}

/** 清空整个知识库 */
export async function clearKnowledge(): Promise<KnowledgeStatus> {
  const index = emptyIndex()
  await persistIndex(index)
  try {
    await rm(getIndexPath(), { force: true })
  } catch {
    // ignore
  }
  memoryIndex = index
  return getStatusFromIndex(index)
}

function getStatusFromIndex(index: KnowledgeIndex): KnowledgeStatus {
  return {
    enabled: index.chunks.length > 0,
    sourceCount: index.sources.length,
    chunkCount: index.chunks.length,
    updatedAt: index.updatedAt,
    sources: index.sources
  }
}

/** 查询当前知识库状态（UI 展示） */
export async function getKnowledgeStatus(): Promise<KnowledgeStatus> {
  const index = await loadKnowledgeIndex()
  return getStatusFromIndex(index)
}

/**
 * 检索（读路径）。返回拼接好的知识片段文本，可直接注入 prompt。
 * 纯本地词法匹配，无网络请求。没有知识库或检索不到时返回空串。
 * 第二个参数 apiKey 已不再使用（保留以兼容调用方签名）。
 */
export async function retrieveKnowledge(
  query: string,
  _apiKey?: string,
  topK: number = DEFAULT_TOP_K
): Promise<string> {
  const index = await loadKnowledgeIndex()
  if (index.chunks.length === 0) return ''
  const trimmed = query.trim()
  if (!trimmed) return ''

  const queryTokens = tokenize(trimmed)
  if (queryTokens.size === 0) return ''
  const querySize = queryTokens.size

  const scored = index.chunks.map((chunk) => {
    const chunkTokens = tokenize(chunk.text)
    let shared = 0
    for (const token of queryTokens) {
      if (chunkTokens.has(token)) shared++
    }
    // 相对 query 的覆盖比例：query 中有多少词元在该片段里出现
    const score = shared / querySize
    return { text: chunk.text, source: chunk.source, score }
  })

  scored.sort((a, b) => b.score - a.score)

  const picked = scored.slice(0, topK).filter((item) => item.score > MATCH_THRESHOLD)
  if (picked.length === 0) return ''

  return picked
    .map((item, i) => `【参考${i + 1} · 来源:${item.source}】\n${item.text}`)
    .join('\n\n')
}

/** 内存索引失效（设置变更/换库后调用，下次检索重新从磁盘载入） */
export function invalidateKnowledgeCache(): void {
  memoryIndex = null
}
