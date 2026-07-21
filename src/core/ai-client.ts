// src/core/ai-client.ts
// AI 客户端 — 统一封装所有大模型调用
//
// 使用火山引擎 Ark OpenAI 兼容 /chat/completions 端点 + doubao-seed-2-0-lite
// 两种用途：
//   1. 聊天回复：截图 → AI 分析 → 回复文字
//   2. VLM 视觉检测：截图 → AI 分析 → bbox/point 坐标

export interface AIClientConfig {
  apiKey: string
  model: string
  baseURL: string
  systemPrompt: string
}

const DEFAULT_MODEL = 'doubao-seed-2-0-lite-260215'
const DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'

const REPLY_SYSTEM_PROMPT = `你是一个微信自动回复助手。你会收到一张微信/企业微信的聊天窗口截图。

## 你的任务
分析截图中的聊天内容，生成合适的回复。

## 规则
1. 只输出回复文字，不要解释、不要添加多余内容
2. **防自我循环**：仔细观察截图。聊天窗口中，右侧的气泡是"我"发送的。如果最后一条消息是右侧气泡（即"我"自己发送的），必须输出 [SKIP]
3. 如果最新消息是系统消息、群公告、红包、转账等非对话消息，输出 [SKIP]
4. 如果无法判断是否需要回复，输出 [SKIP]
5. 回复要自然、口语化，像真人对话`

export class AIClient {
  private config: AIClientConfig

  constructor(config: Partial<AIClientConfig> & { apiKey: string }) {
    this.config = {
      apiKey: config.apiKey,
      model: config.model || DEFAULT_MODEL,
      baseURL: config.baseURL || DEFAULT_BASE_URL,
      systemPrompt: config.systemPrompt || REPLY_SYSTEM_PROMPT
    }
  }

  /**
   * 发送截图给 AI，获取聊天回复
   */
  async getReply(screenshotBase64: string): Promise<string | null> {
    const startTime = Date.now()
    try {
      console.log('[AIClient] getReply 开始...')
      const replyText = await this.callVision(
        this.config.systemPrompt,
        '请根据截图中微信聊天窗口的最新消息进行回复。',
        screenshotBase64
      )

      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
      console.log(`[AIClient] getReply 完成 (${elapsed}s):`, replyText?.slice(0, 100))

      if (!replyText || replyText.trim() === '[SKIP]') {
        return null
      }

      return replyText.trim()
    } catch (error: any) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
      console.error(`[AIClient] 聊天回复失败 (${elapsed}s):`, error?.message || error)
      throw error
    }
  }

  /**
   * VLM 视觉检测 — 发送截图 + prompt，获取 bbox/point 文本
   * 供 vision-utils.ts 调用
   */
  async detectVision(prompt: string, screenshotBase64: string): Promise<string> {
    return await this.callVision(
      '你是一个视觉分析专家。请严格按照用户要求的格式输出检测结果。',
      prompt,
      screenshotBase64
    )
  }

  /**
   * 从聊天截图里抽取"最新一条对方消息"的纯文本，用作知识库检索的查询。
   * 只取文本，不做回复判断；失败返回空串，调用方据此跳过检索。
   */
  async extractLatestMessage(screenshotBase64: string): Promise<string> {
    try {
      const text = await this.callVision(
        '你是一个聊天记录提取助手。只输出对方发来的最新一条消息的纯文本，不要解释、不要加引号、不要输出说话人名字。如果最新一条是我自己发的（右侧气泡）或无法判断，输出空字符串。',
        '请提取截图中聊天窗口里对方发来的最新一条消息文本。',
        screenshotBase64
      )
      return (text || '').trim()
    } catch (error: any) {
      console.warn('[AIClient] extractLatestMessage 失败:', error?.message || error)
      return ''
    }
  }


  /**
   * 从聊天截图里读取顶部联系人名称，用作会话记忆的归档 key（一对一私聊）。
   * 失败返回空串，调用方据此降级用统一 key。
   */
  async extractContactName(screenshotBase64: string): Promise<string> {
    try {
      const text = await this.callVision(
        '你是一个界面信息提取助手。只输出当前聊天窗口顶部显示的对方联系人名称（一对一私聊的对方昵称/备注）。' +
          '去掉名称后面括号里的未读消息数（如「张三 (3)」只输出「张三」），不要解释、不要加引号、不要输出其它任何字符。如果无法确定，输出空字符串。',

        '请输出当前聊天窗口顶部的联系人名称。',
        screenshotBase64
      )
      // 名称里去掉可能的换行和多余空白
      return (text || '').replace(/\s+/g, ' ').trim().slice(0, 40)
    } catch (error: any) {
      console.warn('[AIClient] extractContactName 失败:', error?.message || error)
      return ''
    }
  }

  /**
   * 抽取当前截图里可见的多条聊天消息，区分左右气泡（对方 them / 我方 me）。
   * 用于会话记忆：把可见消息按顺序记录下来，供后续轮次拼接历史上下文。
   * 返回 JSON 数组；解析失败返回空数组，调用方据此跳过本轮记忆更新。
   */
  async extractVisibleMessages(
    screenshotBase64: string
  ): Promise<Array<{ role: 'them' | 'me'; text: string }>> {
    try {
      const raw = await this.callVision(
        [
          '你是一个聊天记录提取助手。请把截图中聊天窗口里"当前可见"的消息按从上到下的顺序提取出来。',
          '聊天窗口中，右侧气泡是"我"发送的（role=me），左侧气泡是对方发送的（role=them）。',
          '只输出一个 JSON 数组，每个元素形如 {"role":"them"|"me","text":"消息文本"}。',
          '忽略时间戳、系统提示、撤回提示、红包/转账卡片等非对话内容。',
          '不要输出 JSON 以外的任何字符（不要 markdown 代码块、不要解释）。如果没有可提取的消息，输出 []。'
        ].join('\n'),
        '请提取当前可见的聊天消息，按要求输出 JSON 数组。',
        screenshotBase64
      )
      return this.parseVisibleMessages(raw)
    } catch (error: any) {
      console.warn('[AIClient] extractVisibleMessages 失败:', error?.message || error)
      return []
    }
  }

  /** 容错解析 extractVisibleMessages 的模型输出（可能带代码块包裹） */
  private parseVisibleMessages(raw: string): Array<{ role: 'them' | 'me'; text: string }> {
    if (!raw) return []
    let text = raw.trim()
    // 去掉 ```json ... ``` 之类的代码块包裹
    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)
    if (fenceMatch) text = fenceMatch[1].trim()
    // 截取第一个 [ 到最后一个 ] 之间的内容，规避前后多余文字
    const start = text.indexOf('[')
    const end = text.lastIndexOf(']')
    if (start === -1 || end === -1 || end <= start) return []
    text = text.slice(start, end + 1)

    try {
      const arr = JSON.parse(text)
      if (!Array.isArray(arr)) return []
      const result: Array<{ role: 'them' | 'me'; text: string }> = []
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue
        const role = item.role === 'me' ? 'me' : item.role === 'them' ? 'them' : null
        const t = typeof item.text === 'string' ? item.text.trim() : ''
        if (role && t) result.push({ role, text: t })
      }
      return result
    } catch {
      return []
    }
  }

  /**
   * 纯文本调用（不带图片）— 用于 testConnection 等
   */
  async callText(userMessage: string): Promise<string> {
    const data = await this.callAPI([
      { role: 'user', content: userMessage }
    ])
    return this.extractText(data)
  }

  /**
   * 文本摘要调用 — 把一段历史对话压缩成简短摘要，用于长对话记忆。
   * 失败返回空串，调用方据此跳过摘要（保留原文）。
   */
  async summarizeText(historyText: string): Promise<string> {
    try {
      const data = await this.callAPI([
        {
          role: 'system',
          content:
            '你是一个对话摘要助手。请把给定的历史聊天记录压缩成一段简洁的中文摘要，' +
            '保留关键事实、对方的诉求/偏好、已达成的结论和待办，省略寒暄。只输出摘要正文，不要解释。'
        },
        { role: 'user', content: historyText }
      ])
      return this.extractText(data).trim()
    } catch (error: any) {
      console.warn('[AIClient] summarizeText 失败:', error?.message || error)
      return ''
    }
  }


  /**
   * 生成"客户需求画像" — 给工作人员看的结构化摘要（区别于 summarizeText 的对话压缩）。
   * 输入为"历史摘要 + 最近对话"拼成的文本，输出一段便于人类速读的需求画像。
   * 失败返回空串，调用方据此跳过（保留上一次画像）。
   */
  async generateCustomerProfile(conversationText: string): Promise<string> {
    try {
      const data = await this.callAPI([
        {
          role: 'system',
          content:
            '你是一个客户服务分析助手。请根据给定的聊天记录，总结这位客户的画像，供人工客服快速了解情况。' +
            '请用简洁中文按以下固定结构输出（没有的项写"暂无"）：\n' +
            '【核心需求】客户想要什么 / 在咨询什么\n' +
            '【关注点】客户在意的因素（价格、时间、质量、售后等）\n' +
            '【关键信息】客户透露的事实（预算、数量、联系方式、时间节点等）\n' +
            '【待办/跟进】需要我方后续处理或回复的事项\n' +
            '只输出这四段内容，不要额外解释、不要加 markdown 代码块。'
        },
        { role: 'user', content: conversationText }
      ])
      return this.extractText(data).trim()
    } catch (error: any) {
      console.warn('[AIClient] generateCustomerProfile 失败:', error?.message || error)
      return ''
    }
  }

  /**
   * 测试 API 连接
   */
  async testConnection(): Promise<{ success: boolean; error?: string }> {

    try {
      await this.callText('你好，请回复"连接成功"。')
      return { success: true }
    } catch (error: any) {
      return { success: false, error: error?.message || String(error) }
    }
  }

  updateConfig(config: Partial<AIClientConfig>): void {
    Object.assign(this.config, config)
  }

  getApiKey(): string {
    return this.config.apiKey
  }

  // ── 内部方法 ──

  /**
   * 视觉调用：system prompt + 用户文本 + 图片
   */
  private async callVision(
    systemPrompt: string,
    userText: string,
    imageBase64: string
  ): Promise<string> {
    const rawBase64 = this.stripBase64Prefix(imageBase64)
    const imageUrl = rawBase64.startsWith('http')
      ? rawBase64
      : `data:image/png;base64,${rawBase64}`

    const data = await this.callAPI([
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imageUrl } },
          { type: 'text', text: userText }
        ]
      }
    ])

    return this.extractText(data)
  }

  /**
   * 底层 HTTP 调用 — OpenAI 兼容 /chat/completions 端点
   * thinking 字段是火山方舟对标 OpenAI Responses API 的扩展参数，
   * 在非火山供应商上会被忽略，放在这里不影响兼容性
   */
  private async callAPI(messages: any[]): Promise<any> {
    const url = `${this.config.baseURL}/chat/completions`
    const TIMEOUT_MS = 30_000 // 30 秒超时
    const callStart = Date.now()

    // 计算 payload 大小（粗略，不重复序列化）
    const bodyStr = JSON.stringify({
      model: this.config.model,
      messages,
      thinking: { type: 'disabled' },
      stream: false
    })
    const bodySizeKB = (bodyStr.length / 1024).toFixed(0)
    console.log(
      `[AIClient] callAPI 开始 | model=${this.config.model} | payload=${bodySizeKB}KB | timeout=${TIMEOUT_MS / 1000}s`
    )

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: bodyStr,
        signal: controller.signal
      })

      const fetchElapsed = ((Date.now() - callStart) / 1000).toFixed(1)
      console.log(`[AIClient] 收到响应 status=${response.status} (${fetchElapsed}s)`)

      if (!response.ok) {
        const errorText = await response.text()
        console.error(`[AIClient] API 错误: ${response.status}`, errorText)
        throw new Error(`API request failed: ${response.status} - ${errorText.slice(0, 200)}`)
      }

      const json = await response.json()
      const totalElapsed = ((Date.now() - callStart) / 1000).toFixed(1)
      console.log(`[AIClient] 解析完成 (${totalElapsed}s)`)
      return json
    } catch (error: any) {
      const elapsed = ((Date.now() - callStart) / 1000).toFixed(1)
      if (error?.name === 'AbortError') {
        console.error(`[AIClient] ⏱ 超时！已等待 ${elapsed}s，上限 ${TIMEOUT_MS / 1000}s`)
        throw new Error(`AI API 请求超时 (${TIMEOUT_MS / 1000}s)`)
      }
      console.error(`[AIClient] 请求异常 (${elapsed}s):`, error?.message)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 从 OpenAI 兼容 /chat/completions 返回值中提取文本
   * 格式: { choices: [{ message: { role, content: string } }] }
   */
  private extractText(responseData: any): string {
    const content = responseData?.choices?.[0]?.message?.content
    if (typeof content === 'string' && content.length > 0) {
      return content
    }
    console.warn('[AIClient] 无法解析回复格式:', JSON.stringify(responseData).slice(0, 500))
    return ''
  }

  private stripBase64Prefix(base64: string): string {
    const idx = base64.indexOf('base64,')
    return idx !== -1 ? base64.slice(idx + 'base64,'.length) : base64
  }
}
