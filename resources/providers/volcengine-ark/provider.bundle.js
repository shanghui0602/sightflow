const DEFAULT_MODEL = 'doubao-seed-2-0-lite-260215'
const DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'
const DEFAULT_PROMPT = `你是一个微信自动回复助手。你会收到一张微信/企业微信的聊天窗口截图。

## 你的任务
分析截图中的聊天内容，生成合适的回复。

## 规则
1. 只输出回复文字，不要解释、不要添加多余内容
2. 防自我循环：仔细观察截图。聊天窗口中，右侧的气泡是"我"发送的。如果最后一条消息是右侧气泡，必须输出 [SKIP]
3. 如果最新消息是系统消息、群公告、红包、转账等非对话消息，输出 [SKIP]
4. 如果无法判断是否需要回复，输出 [SKIP]
5. 回复要自然、口语化，像真人对话`

export const manifest = {
  id: 'volcengine-ark',
  apiVersion: 1
}

export function createProvider(context) {
  const providerConfig = context && context.providerConfig ? context.providerConfig : {}

  return {
    async *run(input) {
      if (!input || !input.screenshot) {
        yield { type: 'skip' }
        return
      }

      const apiKey = providerConfig.apiKey
      if (!apiKey) {
        yield { type: 'error', error: '聊天服务缺少接口密钥' }
        return
      }

      yield { type: 'thinking', content: '正在分析聊天内容...' }

      try {
        const reply = await requestReply({
          screenshot: input.screenshot,
          apiKey,
          model: providerConfig.model || DEFAULT_MODEL,
          systemPrompt: providerConfig.systemPrompt || DEFAULT_PROMPT,
          knowledge: input.knowledge || '',
          history: input.history || ''
        })



        if (!reply || reply.trim() === '[SKIP]') {
          yield { type: 'skip' }
          return
        }

        yield { type: 'reply_text', content: reply.trim() }
      } catch (error) {
        const message = error && error.message ? error.message : String(error)
        if (context && context.host && typeof context.host.log === 'function') {
          context.host.log(`provider error: ${message}`)
        }
        yield { type: 'error', error: message || '聊天服务调用失败' }
      }
    }
  }
}

async function requestReply({ screenshot, apiKey, model, systemPrompt, knowledge, history }) {
  let effectiveSystemPrompt = systemPrompt

  // 历史对话上下文拼进 system prompt，让模型"记得"屏幕外/更早的对话
  if (history && history.trim()) {
    effectiveSystemPrompt +=
      `\n\n## 历史对话上下文\n以下是你与该联系人之前的对话（含摘要与最近消息），用于保持上下文连贯。请结合这些信息理解对方意图，但回复仍以截图中的最新消息为准，不要重复或复述历史内容：\n${history.trim()}`
  }

  // 知识库片段拼进 system prompt，作为回复时的参考资料
  if (knowledge && knowledge.trim()) {
    effectiveSystemPrompt +=
      `\n\n## 参考知识库\n以下是与当前对话相关的参考资料，回复时请优先依据这些内容，但不要原样复制、不要提及"参考知识库"或"资料"等字样：\n${knowledge.trim()}`
  }


  const body = {
    model,
    messages: [
      { role: 'system', content: effectiveSystemPrompt },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: normalizeImageUrl(screenshot) } },
          { type: 'text', text: '请根据截图中微信聊天窗口的最新消息进行回复。' }
        ]
      }
    ],
    thinking: { type: 'disabled' },
    stream: false
  }


  const response = await fetch(`${DEFAULT_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  })

  if (!response.ok) {
    throw new Error(`API request failed: ${response.status} ${response.statusText}`)
  }

  const json = await response.json()
  return json && json.choices && json.choices[0] && json.choices[0].message
    ? json.choices[0].message.content || ''
    : ''
}

function normalizeImageUrl(screenshot) {
  const rawBase64 = stripBase64Prefix(screenshot)
  if (rawBase64.startsWith('http')) {
    return rawBase64
  }
  return `data:image/png;base64,${rawBase64}`
}

function stripBase64Prefix(base64) {
  const idx = String(base64).indexOf('base64,')
  return idx !== -1 ? String(base64).slice(idx + 'base64,'.length) : String(base64)
}
