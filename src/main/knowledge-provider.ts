// src/main/knowledge-provider.ts
// 知识库 + 会话记忆 Provider 包装器
//
// 把已加载的聊天 Provider 包一层：在每轮调用前做两件事
//   A. 知识库：用对方最新消息检索知识库片段，注入 input.knowledge
//   B. 会话记忆（方案 C，一对一私聊）：
//      1. 读取顶部联系人名（区分按谁归档历史）
//      2. 抽取当前可见消息（区分左右气泡），增量去重写入会话记忆
//      3. 取"历史摘要 + 最近 N 条"作为上下文，注入 input.history
//      4. 后台异步触发长对话摘要（不阻塞回复）
//
// 设计要点（保证不拖慢回复）：
//   - 记忆开关关闭时，整段 B 跳过，仅保留原有知识库逻辑。
//   - 知识库 / 记忆都为空时尽量少做额外调用。
//   - 任何抽取 / 检索失败都静默降级，绝不阻断回复。

import { AIClient } from '../core/ai-client'
import { ProviderAdapter, ProviderEvent, ProviderInput } from '../core/session-types'
import { getKnowledgeStatus, retrieveKnowledge } from './knowledge-store'
import {
  appendVisibleMessages,
  getConversationContext,
  maybeSummarize,
  maybeUpdateProfile
} from './conversation-store'


export class KnowledgeProviderAdapter implements ProviderAdapter {
  constructor(
    private readonly inner: ProviderAdapter,
    private readonly visionApiKey: string,
    private readonly topK: number = 4,
    private readonly memoryEnabled: boolean = true
  ) {}

  async *run(input: ProviderInput): AsyncIterable<ProviderEvent> {
    const enrichedInput = await this.enrich(input)
    yield* this.inner.run(enrichedInput)
  }

  private async enrich(input: ProviderInput): Promise<ProviderInput> {
    let enriched: ProviderInput = input

    // ── A. 会话记忆（方案 C） ──
    if (this.memoryEnabled && input.screenshot && this.visionApiKey) {
      try {
        enriched = await this.enrichWithMemory(enriched)
      } catch (error: any) {
        console.warn('[KnowledgeProvider] 记忆注入失败，降级:', error?.message || error)
      }
    }

    // ── B. 知识库检索 ──
    try {
      enriched = await this.enrichWithKnowledge(enriched)
    } catch (error: any) {
      console.warn('[KnowledgeProvider] 知识库检索失败，降级:', error?.message || error)
    }

    return enriched
  }

  /** 会话记忆：读联系人名 → 抽可见消息 → 增量入库 → 注入历史 → 后台摘要/画像 */
  private async enrichWithMemory(input: ProviderInput): Promise<ProviderInput> {
    const client = new AIClient({ apiKey: this.visionApiKey })

    // 1. 联系人名：上游已知则直接用，否则让 VLM 从截图顶部识别
    let contact = input.currentContact?.trim() || ''
    if (!contact) {
      contact = await client.extractContactName(input.screenshot)
    }

    // 始终抽取当前可见消息（用于知识库 query），但记忆写入需要可靠的联系人名
    const visible = await client.extractVisibleMessages(input.screenshot)

    // 顺便取对方最新一条作为知识库检索 query，避免知识库环节再调一次 VLM
    let ocrText = input.ocrText
    if (!ocrText) {
      const lastThem = [...visible].reverse().find((m) => m.role === 'them')
      if (lastThem) ocrText = lastThem.text
    }

    // 关键修复：识别不到联系人名时，跳过记忆读写。
    // 宁可这一轮不记，也不要把不同客户的对话写进同一个兜底 key 而互相串台。
    if (!contact) {
      console.warn('[KnowledgeProvider] 未识别到联系人名，本轮跳过记忆读写（防止客户串台）')
      return {
        ...input,
        ...(ocrText ? { ocrText } : {})
      }
    }

    // 2. 增量入库
    if (visible.length > 0) {
      await appendVisibleMessages(contact, visible)
    }

    // 3. 取历史上下文注入
    const history = await getConversationContext(contact)

    // 4. 后台异步触发长对话摘要 + 客户画像更新（不 await，不阻塞回复）
    void maybeSummarize(contact, (text) => client.summarizeText(text))
    void maybeUpdateProfile(contact, (text) => client.generateCustomerProfile(text))

    const base: ProviderInput = {
      ...input,
      currentContact: contact,
      ...(ocrText ? { ocrText } : {})
    }
    if (!history) {
      return base
    }
    console.log(`[KnowledgeProvider] 注入会话历史 ${history.length} 字 (contact="${contact}")`)
    return { ...base, history }
  }



  /** 知识库检索：抽对方最新消息 → 检索 → 注入 knowledge */
  private async enrichWithKnowledge(input: ProviderInput): Promise<ProviderInput> {
    // 知识库为空 → 直接透传，零额外开销
    const status = await getKnowledgeStatus()
    if (!status.enabled || status.chunkCount === 0) {
      return input
    }
    if (!input.screenshot) {
      return input
    }

    // 抽取查询文本：优先用已有的 ocrText，否则用 VLM 从截图抽一条
    let query = input.ocrText?.trim() || ''
    if (!query && this.visionApiKey) {
      const client = new AIClient({ apiKey: this.visionApiKey })
      query = await client.extractLatestMessage(input.screenshot)
    }
    if (!query) {
      return input
    }

    const knowledge = await retrieveKnowledge(query, this.visionApiKey, this.topK)
    if (!knowledge) {
      return { ...input, ocrText: query }
    }

    console.log(
      `[KnowledgeProvider] 命中知识片段，注入 ${knowledge.length} 字 (query="${query.slice(0, 30)}")`
    )
    return { ...input, ocrText: query, knowledge }
  }
}
