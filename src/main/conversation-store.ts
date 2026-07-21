// src/main/conversation-store.ts
// 会话记忆存储 —— 主进程模块（方案 C：记忆 + 长对话摘要）
//
// 目标：让自动回复能"记得"屏幕外/更早的对话内容，不再只依赖当前一张截图。
//   - 写路径：每轮把 VLM 从截图抽出的可见消息，按联系人增量去重落盘到 userData。
//   - 读路径：回复前取"历史摘要 + 最近 N 条原文"拼成上下文，注入 prompt。
//   - 长对话：消息超过阈值时，后台异步把较早的一批压缩成摘要，控制 token 与延迟。
//
// 仅一对一私聊：按"联系人名"分文件存储。拿不到联系人名时用统一兜底 key。
// 零原生依赖：纯 JSON + 内存缓存，与 knowledge-store 一致。

import { app } from 'electron'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import path from 'node:path'

export interface ConversationMessage {
  role: 'them' | 'me'
  text: string
  /** 记录入库时间（毫秒） */
  ts: number
}

export interface ConversationRecord {
  version: 1
  contact: string
  /** 历史摘要（被压缩掉的早期消息浓缩成的一段文字，供 AI 上下文使用） */
  summary: string
  /** 客户需求画像（给工作人员看的结构化摘要，区别于 summary） */
  customerProfile?: string
  /** 画像最后生成时间 */
  profileUpdatedAt?: string
  /** 生成画像时记录的消息总数，用于判断是否需要重新生成 */
  profileMessageCount?: number
  messages: ConversationMessage[]
  updatedAt: string
}


// 注入时保留的最近原文条数
const KEEP_RECENT = 20
// 触发摘要的消息总数阈值：超过则把"最近 KEEP_RECENT 条之前"的部分压缩
const SUMMARY_TRIGGER = 60
// 兜底联系人 key（读不到联系人名时）
const FALLBACK_CONTACT = '__current__'

// 内存缓存：contactKey -> record
const cache = new Map<string, ConversationRecord>()

function getDir(): string {
  return path.join(app.getPath('userData'), 'conversations')
}

/**
 * 归一化联系人名，作为同一个人聊天记录的稳定标识。
 *
 * 同一个人的会话之所以会被拆成多份，是因为 VLM 每轮从聊天窗口顶部识别到的名称
 * 经常带有细微差异（最常见的是微信会在标题后面追加未读数，如「张三 (3)」），
 * 这些差异会算出不同的 hash → 落到不同文件。这里把这些噪声统一抹掉：
 *   - 去掉尾部的未读计数：「张三 (3)」「张三（3）」「张三[3]」→「张三」
 *   - 全角空白/不可见字符 → 普通空格并合并
 *   - 去掉首尾空白
 * 这样同一个人无论这一轮识别成什么变体，都会落到同一个 key / 同一个文件。
 */
export function normalizeContactName(raw: string): string {
  let name = (raw || '')
    // 各类空白（含全角空格、零宽字符）统一成普通空格
    .replace(/[\s\u00a0\u2000-\u200b\u3000\ufeff]+/g, ' ')
    .trim()
  if (!name) return ''
  // 反复剥离尾部的未读计数徽标，如「张三 (3)」「张三（12）」「张三[5]」
  let prev: string
  do {
    prev = name
    name = name.replace(/[\s]*[([（【][\s]*\d{1,4}[\s]*[)\]）】][\s]*$/u, '').trim()
  } while (name !== prev && name.length > 0)
  return name
}

function contactKey(contact: string): string {
  const name = normalizeContactName(contact) || FALLBACK_CONTACT
  return createHash('sha256').update(name).digest('hex').slice(0, 16)
}


function getFilePath(contact: string): string {
  return path.join(getDir(), `${contactKey(contact)}.json`)
}

function emptyRecord(contact: string): ConversationRecord {
  return {
    version: 1,
    contact: normalizeContactName(contact) || FALLBACK_CONTACT,
    summary: '',
    messages: [],
    updatedAt: new Date().toISOString()
  }
}


async function loadRecord(contact: string): Promise<ConversationRecord> {
  const key = contactKey(contact)
  const cached = cache.get(key)
  if (cached) return cached

  try {
    const raw = await readFile(getFilePath(contact), 'utf8')
    const parsed = JSON.parse(raw) as ConversationRecord
    if (parsed && parsed.version === 1 && Array.isArray(parsed.messages)) {
      const record: ConversationRecord = {
        version: 1,
        contact:
          normalizeContactName(parsed.contact) ||
          normalizeContactName(contact) ||
          FALLBACK_CONTACT,
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',

        customerProfile:
          typeof parsed.customerProfile === 'string' ? parsed.customerProfile : undefined,
        profileUpdatedAt:
          typeof parsed.profileUpdatedAt === 'string' ? parsed.profileUpdatedAt : undefined,
        profileMessageCount:
          typeof parsed.profileMessageCount === 'number' ? parsed.profileMessageCount : undefined,
        messages: parsed.messages
          .filter((m) => m && (m.role === 'them' || m.role === 'me') && typeof m.text === 'string')
          .map((m) => ({ role: m.role, text: m.text, ts: typeof m.ts === 'number' ? m.ts : 0 })),
        updatedAt: parsed.updatedAt || new Date().toISOString()
      }

      cache.set(key, record)
      return record
    }
  } catch {
    // 不存在或损坏 → 空记录
  }
  const fresh = emptyRecord(contact)
  cache.set(key, fresh)
  return fresh
}

async function persist(record: ConversationRecord): Promise<void> {
  await mkdir(getDir(), { recursive: true })
  record.updatedAt = new Date().toISOString()
  await writeFile(getFilePath(record.contact), JSON.stringify(record), 'utf8')
  cache.set(contactKey(record.contact), record)
}

/** 文本归一化，用于增量去重比较 */
function normForDedup(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 增量追加可见消息。
 * 用"尾部重叠"去重：截图里可见的消息和上一轮多半重叠，只把尚未记录的尾部新消息追加进去。
 */
export async function appendVisibleMessages(
  contact: string,
  visible: Array<{ role: 'them' | 'me'; text: string }>
): Promise<ConversationRecord> {
  const record = await loadRecord(contact)
  const incoming = visible
    .map((m) => ({ role: m.role, text: normForDedup(m.text) }))
    .filter((m) => m.text.length > 0)

  if (incoming.length === 0) return record

  // 找到 incoming 与已存末尾的最大重叠，避免重复记录可见区里反复出现的旧消息
  const existing = record.messages
  const maxOverlap = Math.min(existing.length, incoming.length)
  let overlap = 0
  for (let k = maxOverlap; k > 0; k--) {
    let matched = true
    for (let i = 0; i < k; i++) {
      const e = existing[existing.length - k + i]
      const inc = incoming[i]
      if (!e || e.role !== inc.role || normForDedup(e.text) !== inc.text) {
        matched = false
        break
      }
    }
    if (matched) {
      overlap = k
      break
    }
  }

  const toAppend = incoming.slice(overlap)
  if (toAppend.length === 0) return record

  const now = Date.now()
  for (const m of toAppend) {
    record.messages.push({ role: m.role, text: m.text, ts: now })
  }
  await persist(record)
  return record
}

/**
 * 取回供注入 prompt 的上下文文本：历史摘要 + 最近 KEEP_RECENT 条原文。
 * 没有任何内容时返回空串。
 */
export async function getConversationContext(contact: string): Promise<string> {
  const record = await loadRecord(contact)
  if (record.messages.length === 0 && !record.summary) return ''

  const recent = record.messages.slice(-KEEP_RECENT)
  const lines: string[] = []
  if (record.summary) {
    lines.push(`【历史对话摘要】\n${record.summary}`)
  }
  if (recent.length > 0) {
    const dialog = recent
      .map((m) => `${m.role === 'me' ? '我' : '对方'}：${m.text}`)
      .join('\n')
    lines.push(`【最近对话】\n${dialog}`)
  }
  return lines.join('\n\n')
}

/**
 * 如有需要则做长对话摘要（后台异步调用，失败静默）。
 * 当消息总数超过 SUMMARY_TRIGGER：把"最近 KEEP_RECENT 条之前"的早期消息压缩进 summary，并从 messages 移除。
 * summarize 为注入的摘要函数（来自 AIClient.summarizeText），便于解耦与测试。
 */
export async function maybeSummarize(
  contact: string,
  summarize: (historyText: string) => Promise<string>
): Promise<void> {
  try {
    const record = await loadRecord(contact)
    if (record.messages.length <= SUMMARY_TRIGGER) return

    const cutoff = record.messages.length - KEEP_RECENT
    if (cutoff <= 0) return
    const olderMessages = record.messages.slice(0, cutoff)
    const recentMessages = record.messages.slice(cutoff)

    const olderText = olderMessages
      .map((m) => `${m.role === 'me' ? '我' : '对方'}：${m.text}`)
      .join('\n')
    const combined = record.summary
      ? `已有摘要：\n${record.summary}\n\n新增历史：\n${olderText}`
      : olderText

    const newSummary = await summarize(combined)
    if (!newSummary) return // 摘要失败：保留原文，下轮再试

    record.summary = newSummary
    record.messages = recentMessages
    await persist(record)
    console.log(
      `[ConversationStore] 已摘要 ${olderMessages.length} 条历史 (contact="${record.contact}")`
    )
  } catch (error: any) {
    console.warn('[ConversationStore] maybeSummarize 失败:', error?.message || error)
  }
}

/** 清空某个联系人的会话记忆 */
export async function clearConversation(contact: string): Promise<void> {
  cache.delete(contactKey(contact))
  try {
    await rm(getFilePath(contact), { force: true })
  } catch {
    // ignore
  }
}

/** 清空全部会话记忆 */
export async function clearAllConversations(): Promise<void> {
  cache.clear()
  try {
    const dir = getDir()
    const files = await readdir(dir)
    await Promise.all(
      files
        .filter((f) => f.endsWith('.json'))
        .map((f) => rm(path.join(dir, f), { force: true }))
    )
  } catch {
    // 目录不存在等 → 忽略
  }
}

export interface ConversationOverviewItem {
  contact: string
  messageCount: number
  hasSummary: boolean
  hasProfile: boolean
  updatedAt: string
}

/** 概览：返回已存的会话数与各联系人消息数（UI 展示用） */
export async function getConversationOverview(): Promise<{
  count: number
  items: ConversationOverviewItem[]
}> {
  try {
    const dir = getDir()
    const files = await readdir(dir)
    const jsonFiles = files.filter((f) => f.endsWith('.json'))
    const items: ConversationOverviewItem[] = []
    for (const f of jsonFiles) {
      try {
        const raw = await readFile(path.join(dir, f), 'utf8')
        const parsed = JSON.parse(raw) as ConversationRecord
        items.push({
          contact: parsed.contact || f.replace(/\.json$/, ''),
          messageCount: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
          hasSummary: Boolean(parsed.summary),
          hasProfile: Boolean(parsed.customerProfile),
          updatedAt: parsed.updatedAt || ''
        })
      } catch {
        // 跳过损坏文件
      }
    }
    items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
    return { count: items.length, items }
  } catch {
    return { count: 0, items: [] }
  }
}

export interface ConversationDetail {
  contact: string
  summary: string
  customerProfile: string
  profileUpdatedAt: string
  messages: ConversationMessage[]
  updatedAt: string
}

/**
 * 读取单个联系人的完整记录，供工作人员在面板查看。
 * 返回历史摘要 + 客户画像 + 全部最近消息（注意：被压缩进 summary 的早期消息不在 messages 里）。
 */
export async function getConversationDetail(contact: string): Promise<ConversationDetail> {
  const record = await loadRecord(contact)
  return {
    contact: record.contact,
    summary: record.summary || '',
    customerProfile: record.customerProfile || '',
    profileUpdatedAt: record.profileUpdatedAt || '',
    messages: record.messages.slice(),
    updatedAt: record.updatedAt
  }
}

/** 把记录拼成"摘要 + 全部最近消息"的纯文本，供画像/导出使用 */
function buildConversationText(record: ConversationRecord): string {
  const lines: string[] = []
  if (record.summary) {
    lines.push(`【历史对话摘要】\n${record.summary}`)
  }
  if (record.messages.length > 0) {
    const dialog = record.messages
      .map((m) => `${m.role === 'me' ? '我' : '对方'}：${m.text}`)
      .join('\n')
    lines.push(`【对话记录】\n${dialog}`)
  }
  return lines.join('\n\n')
}

/**
 * 如有需要则更新客户需求画像（后台异步调用，失败静默）。
 * 触发条件：自上次生成画像后又新增了一定量消息（默认 ≥10 条），或从未生成过画像。
 * generateProfile 为注入的画像生成函数（来自 AIClient.generateCustomerProfile）。
 */
const PROFILE_REFRESH_DELTA = 10

export async function maybeUpdateProfile(
  contact: string,
  generateProfile: (conversationText: string) => Promise<string>
): Promise<void> {
  try {
    const record = await loadRecord(contact)
    if (record.messages.length === 0 && !record.summary) return

    const lastCount = record.profileMessageCount ?? 0
    const hasProfile = Boolean(record.customerProfile)
    // 已有画像且新增不足阈值 → 跳过，避免每轮都调模型
    if (hasProfile && record.messages.length - lastCount < PROFILE_REFRESH_DELTA) return

    const text = buildConversationText(record)
    if (!text) return

    const profile = await generateProfile(text)
    if (!profile) return // 失败保留旧画像

    record.customerProfile = profile
    record.profileUpdatedAt = new Date().toISOString()
    record.profileMessageCount = record.messages.length
    await persist(record)
    console.log(`[ConversationStore] 已更新客户画像 (contact="${record.contact}")`)
  } catch (error: any) {
    console.warn('[ConversationStore] maybeUpdateProfile 失败:', error?.message || error)
  }
}

/**
 * 强制立即重新生成客户画像（面板"刷新画像"按钮用），返回最新画像文本。
 */
export async function refreshProfile(
  contact: string,
  generateProfile: (conversationText: string) => Promise<string>
): Promise<string> {
  const record = await loadRecord(contact)
  const text = buildConversationText(record)
  if (!text) return record.customerProfile || ''

  const profile = await generateProfile(text)
  if (!profile) return record.customerProfile || ''

  record.customerProfile = profile
  record.profileUpdatedAt = new Date().toISOString()
  record.profileMessageCount = record.messages.length
  await persist(record)
  return profile
}

/**
 * 把单个联系人的会话导出成可读纯文本（供工作人员存档）。
 */
export async function exportConversationText(contact: string): Promise<string> {
  const record = await loadRecord(contact)
  const lines: string[] = []
  lines.push(`联系人：${record.contact}`)
  lines.push(`更新时间：${record.updatedAt}`)
  lines.push('')
  if (record.customerProfile) {
    lines.push('========== 客户需求画像 ==========')
    lines.push(record.customerProfile)
    if (record.profileUpdatedAt) lines.push(`（画像生成时间：${record.profileUpdatedAt}）`)
    lines.push('')
  }
  if (record.summary) {
    lines.push('========== 历史对话摘要 ==========')
    lines.push(record.summary)
    lines.push('')
  }
  lines.push('========== 对话记录 ==========')
  if (record.messages.length === 0) {
    lines.push('（无）')
  } else {
    for (const m of record.messages) {
      const time = m.ts ? new Date(m.ts).toLocaleString('zh-CN') : ''
      lines.push(`[${time}] ${m.role === 'me' ? '我' : '对方'}：${m.text}`)
    }
  }
  return lines.join('\n')
}

/** 把多条消息按时间排序后做相邻去重，合并同一个人被拆开的记录时用 */
function mergeMessages(groups: ConversationMessage[][]): ConversationMessage[] {
  const all = groups.flat().slice()
  // 有时间戳的按时间升序；ts 为 0（旧数据）的排在最前，保持组内相对顺序
  all.sort((a, b) => (a.ts || 0) - (b.ts || 0))
  const result: ConversationMessage[] = []
  for (const m of all) {
    const prev = result[result.length - 1]
    if (prev && prev.role === m.role && normForDedup(prev.text) === normForDedup(m.text)) {
      continue // 相邻完全相同 → 视为重复，跳过
    }
    result.push(m)
  }
  return result
}

/**
 * 一次性迁移：把"同一个联系人被拆成多个文件"的历史记录合并到一起。
 *
 * 旧逻辑用原始识别名（可能带未读数等噪声）算 key，导致同一个人散落在多份文件里。
 * 现在 key 基于 normalizeContactName，启动时跑一遍这个迁移：
 *   - 按归一化后的联系人名把所有文件分组；
 *   - 每组里若有多份文件，合并 messages（按时间去重）、拼接 summary、取最新画像；
 *   - 写回到归一化 key 对应的目标文件，删除多余的旧文件。
 * 幂等：已经合并过、每组只剩一份时再次运行不会有副作用。
 */
export async function migrateMergeDuplicateContacts(): Promise<{ merged: number; removed: number }> {
  let merged = 0
  let removed = 0
  try {
    const dir = getDir()
    let files: string[]
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith('.json'))
    } catch {
      return { merged: 0, removed: 0 } // 目录还不存在
    }

    // 归一化联系人名 -> 该名下的所有 (文件名, 记录)
    const groups = new Map<string, Array<{ file: string; record: ConversationRecord }>>()
    for (const f of files) {
      try {
        const raw = await readFile(path.join(dir, f), 'utf8')
        const parsed = JSON.parse(raw) as ConversationRecord
        if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.messages)) continue
        const name = normalizeContactName(parsed.contact) || FALLBACK_CONTACT
        const record: ConversationRecord = {
          version: 1,
          contact: name,
          summary: typeof parsed.summary === 'string' ? parsed.summary : '',
          customerProfile:
            typeof parsed.customerProfile === 'string' ? parsed.customerProfile : undefined,
          profileUpdatedAt:
            typeof parsed.profileUpdatedAt === 'string' ? parsed.profileUpdatedAt : undefined,
          profileMessageCount:
            typeof parsed.profileMessageCount === 'number' ? parsed.profileMessageCount : undefined,
          messages: parsed.messages
            .filter(
              (m) => m && (m.role === 'them' || m.role === 'me') && typeof m.text === 'string'
            )
            .map((m) => ({ role: m.role, text: m.text, ts: typeof m.ts === 'number' ? m.ts : 0 })),
          updatedAt: parsed.updatedAt || ''
        }
        const list = groups.get(name) ?? []
        list.push({ file: f, record })
        groups.set(name, list)
      } catch {
        // 跳过损坏文件
      }
    }

    for (const [name, list] of groups) {
      // 目标文件名 = 归一化 key 对应的文件
      const targetFile = `${contactKey(name)}.json`

      if (list.length === 1) {
        // 只有一份：若文件名已是目标名则什么都不做；否则只是重命名（合并到目标名）
        const only = list[0]
        if (only.file === targetFile) continue
        const rec = only.record
        rec.contact = name
        rec.updatedAt = rec.updatedAt || new Date().toISOString()
        await mkdir(dir, { recursive: true })
        await writeFile(path.join(dir, targetFile), JSON.stringify(rec), 'utf8')
        await rm(path.join(dir, only.file), { force: true })
        removed += 1
        continue
      }

      // 多份 → 合并
      const messages = mergeMessages(list.map((x) => x.record.messages))

      // summary：把各份非空摘要拼起来（去重），避免丢历史
      const summaries = list
        .map((x) => (x.record.summary || '').trim())
        .filter((s) => s.length > 0)
      const uniqueSummaries = Array.from(new Set(summaries))
      const summary = uniqueSummaries.join('\n\n')

      // 画像：取 profileUpdatedAt 最新的那份
      let bestProfile: { profile?: string; at?: string; count?: number } = {}
      for (const x of list) {
        const at = x.record.profileUpdatedAt
        if (x.record.customerProfile && (!bestProfile.at || (at && at > bestProfile.at))) {
          bestProfile = {
            profile: x.record.customerProfile,
            at,
            count: x.record.profileMessageCount
          }
        }
      }

      const latestUpdatedAt = list
        .map((x) => x.record.updatedAt || '')
        .sort()
        .pop()

      const mergedRecord: ConversationRecord = {
        version: 1,
        contact: name,
        summary,
        customerProfile: bestProfile.profile,
        profileUpdatedAt: bestProfile.at,
        profileMessageCount: bestProfile.count,
        messages,
        updatedAt: latestUpdatedAt || new Date().toISOString()
      }

      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, targetFile), JSON.stringify(mergedRecord), 'utf8')

      // 删除目标文件以外的旧文件
      for (const x of list) {
        if (x.file === targetFile) continue
        await rm(path.join(dir, x.file), { force: true })
        removed += 1
      }
      merged += 1
    }

    if (merged > 0 || removed > 0) {
      invalidateConversationCache()
      console.log(
        `[ConversationStore] 已合并重复联系人记录：合并 ${merged} 组，删除 ${removed} 个冗余文件`
      )
    }
  } catch (error: any) {
    console.warn('[ConversationStore] migrateMergeDuplicateContacts 失败:', error?.message || error)
  }
  return { merged, removed }
}

/** 内存缓存失效（清空/换库后调用） */
export function invalidateConversationCache(): void {
  cache.clear()
}



