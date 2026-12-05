// 把四个手下打印的 JSONL 事件流折成人能读的「对面正在说什么」，
// 同时从同一份输出里把最终答复、会话 id、用量抠出来。
// 纯函数，不碰文件系统，方便单独喂样本测。

const MAX_LIVE = 200000
const MAX_LINE_LENGTH = 65536
export const NON_TEXT_WARNING = '该段输出疑似非文本内容（可能是上游返回异常）'

function asText(value) {
  return typeof value === 'string' ? value : ''
}

// Claude/中转站偶尔会把图片 tool_result 当 assistant text 吐出来：可能是 JSON，也可能是裸 base64。
// 不做解码（无法可靠还原），只在正文前给明确警告，避免用户误以为插件崩了。
function isSuspiciousNonText(value) {
  const text = String(value || '').trim()
  if (!text) return false
  if (/^data:image\//i.test(text) && /;base64,/i.test(text)) return true
  if (text.length >= 256) {
    if (/^(iVBORw0KGgo|\/9j\/|R0lGOD|UklGR)/.test(text)) return true
    if (/^[A-Za-z0-9+/=\r\n]+$/.test(text) && /[+/=]/.test(text)) return true
  }
  if (text.startsWith('{')) {
    try {
      const value = JSON.parse(text)
      const type = String(value?.type || value?.media_type || value?.mimeType || value?.source?.media_type || '')
      if (type.startsWith('image/')) return true
    } catch {
      /* 不是 JSON 就按普通文本 */
    }
  }
  return false
}

function withNonTextWarning(value) {
  const text = asText(value)
  if (!isSuspiciousNonText(text) || text.startsWith(NON_TEXT_WARNING)) return text
  return `${NON_TEXT_WARNING}\n${text}`
}

export function markNonTextBlocks(blocks, hand) {
  if (hand !== 'claude' || !Array.isArray(blocks)) return blocks
  return blocks.map((block) =>
    block?.kind === 'text' ? { ...block, text: withNonTextWarning(block.text) } : block,
  )
}

function stripAnsi(value) {
  return String(value).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
}

function parseSingleJson(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

export function parseJsonLines(raw) {
  const out = []
  for (const line of String(raw || '').split(/\r?\n/)) {
    const s = line.trim()
    if (!s.startsWith('{')) continue
    try {
      const value = JSON.parse(s)
      if (value && typeof value === 'object' && !Array.isArray(value)) out.push(value)
    } catch {
      /* 半行（进程被 kill 时常见）直接丢掉 */
    }
  }
  return out
}

/**
 * ACP 的 session/update → live view 的「对面在说什么」，纯函数、不碰 IO。
 * state = { toolCalls: Map<id, title> }，就地更新；内部再用 toolStatus 去重。
 * 返回 { text?, usage?, thought?, status? }：
 * - agent_message_chunk → text 追加正文
 * - agent_thought_chunk → thought（只留字段，不进正文）
 * - tool_call → text 追加 "\n[tool] <title>\n"，并记 id
 * - tool_call_update 落到 completed / failed → text 追加 "[tool] <title> done/失败\n"（同一终态只报一次）
 * - usage_update → usage（优先 update.usage；opencode 把 used/size/cost 平铺在外层）
 * - replay:true → 空对象（session/load 重放的历史，整块丢弃）
 */
export function mapAcpUpdate(update, state) {
  const out = {}
  if (!update || typeof update !== 'object') return out
  if (update.replay === true) return out

  const store = state && typeof state === 'object' ? state : {}
  if (!(store.toolCalls instanceof Map)) store.toolCalls = new Map()
  if (!(store.toolStatus instanceof Map)) store.toolStatus = new Map()

  const kind = update.sessionUpdate
  const contentText = (content) => (typeof content?.text === 'string' ? content.text : '')
  const titleOf = (fallback = '') => {
    const value = update.title ?? update.toolName ?? update.kind ?? fallback
    const title = typeof value === 'string' ? value.trim() : ''
    return title || 'tool'
  }

  if (kind === 'agent_message_chunk') {
    const text = contentText(update.content)
    if (text) out.text = text
    return out
  }
  if (kind === 'agent_thought_chunk') {
    const thought = contentText(update.content)
    if (thought) out.thought = thought
    return out
  }
  if (kind === 'tool_call') {
    const id = String(update.toolCallId ?? update.id ?? '')
    const title = titleOf()
    if (id) store.toolCalls.set(id, title)
    out.text = `\n[tool] ${title}\n`
    // 带上 id：同一个工具 running→completed 要更新原块，不能冒出两个
    out.tool = { id, name: title, status: 'running' }
    return out
  }
  if (kind === 'tool_call_update') {
    const id = String(update.toolCallId ?? update.id ?? '')
    const title = titleOf(id ? store.toolCalls.get(id) : '')
    if (id) store.toolCalls.set(id, title)
    const status = String(update.status || '').toLowerCase()
    if (status !== 'completed' && status !== 'failed') return out
    // 同一个工具可能重复上报同一个终态（比如先 completed 再 completed），只报一次
    if (id && store.toolStatus.get(id) === status) return out
    if (id) store.toolStatus.set(id, status)
    out.status = status
    out.text = `[tool] ${title} ${status === 'completed' ? 'done' : '失败'}\n`
    out.tool = { id, name: title, status }
    return out
  }
  if (kind === 'usage_update') {
    // 标准形状是 update.usage；opencode 把 used/size/cost 平铺在 update 上，退而取整体
    const { sessionUpdate, replay, ...rest } = update
    out.usage = update.usage ?? (Object.keys(rest).length ? rest : null)
    return out
  }
  return out
}

/**
 * 造一个只属于这次派发的实时视图。
 * feed() 吃 stdout / stderr 的原始 chunk，render() 给出可直接显示的文本。
 * feedEvent() 吃 ACP 的 session/update，和 feed() 共用同一个文本缓冲。
 */
export function createLiveView(hand) {
  let text = ''
  let totalLength = 0
  const pending = { stdout: '', stderr: '' }
  const discardingLine = { stdout: false, stderr: false }
  let claude = { messageId: '', sawDelta: false }
  let agy = { step: null, last: '' }
  const opencodeParts = new Map()
  // ACP 的结构化状态：工具 id → 标题，以及 thought / usage 留给以后用
  const acp = { toolCalls: new Map(), toolStatus: new Map(), thought: '', usage: null }

  // ── 分块输出：思维链 / 正文 / 工具调用 ───────────────────────────────────
  // text 仍是原来的扁平文本（向后兼容，外部摘要/日志都靠它）；
  // blocks 是同一批事件的语义视图，面板据此把三类内容分开渲染。
  // 解析拿不准就只记 text，绝不丢内容。
  const MAX_BLOCK_TEXT = 4000
  const MAX_BLOCKS = 120
  const blocks = []
  const trimBlockText = (value) => String(value || '').slice(-MAX_BLOCK_TEXT)
  const appendBlock = (block) => {
    blocks.push(block)
    if (blocks.length > MAX_BLOCKS) blocks.splice(0, blocks.length - MAX_BLOCKS)
  }
  const pushTextBlock = (value, id = '') => {
    const chunk = asText(value)
    if (!chunk) return
    const last = blocks[blocks.length - 1]
    if (last && last.kind === 'text' && id && last.id === id) {
      // 同一个 part 反复发累计文本：整段替换，不叠加
      last.text = trimBlockText(chunk)
      return
    }
    if (last && last.kind === 'text' && !id) {
      last.text = trimBlockText((last.text || '') + chunk)
      return
    }
    appendBlock({ kind: 'text', text: trimBlockText(chunk), ...(id ? { id } : {}) })
  }
  const pushReasoningBlock = (value) => {
    const chunk = asText(value)
    if (!chunk) return
    const last = blocks[blocks.length - 1]
    if (last && last.kind === 'reasoning') {
      last.text = trimBlockText((last.text || '') + chunk)
      return
    }
    appendBlock({ kind: 'reasoning', text: trimBlockText(chunk) })
  }
  // 工具块带输出：修改文件类工具的内容放 output，前端默认折叠。
  // 同一个工具（同 id）running→completed 会更新原块，不会冒出两个。
  const findToolBlock = (id) => {
    if (!id) return null
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const block = blocks[i]
      if (block.kind === 'tool' && block.id === id) return block
    }
    return null
  }
  const pushToolBlock = (name, detail, status, output = '', id = '', input = '') => {
    const tool = String(name || 'tool').trim().slice(0, 80) || 'tool'
    const detailText = String(detail || '').trim().slice(0, 200)
    const outputText = String(output || '').slice(-2000)
    const inputText = String(input || '').slice(0, 4000)
    const existing = findToolBlock(String(id || ''))
    if (existing) {
      if (tool) existing.name = tool
      if (detailText) existing.detail = detailText
      if (status) existing.status = String(status)
      if (outputText) existing.output = outputText
      if (inputText) existing.input = inputText
      return
    }
    appendBlock({
      kind: 'tool',
      name: tool,
      detail: detailText,
      status: String(status || ''),
      ...(id ? { id: String(id) } : {}),
      ...(inputText ? { input: inputText } : {}),
      ...(outputText ? { output: outputText } : {}),
    })
  }

  const append = (value, advance = String(value || '').length) => {
    const chunk = asText(value)
    if (!chunk) return
    text += chunk
    totalLength += Math.max(0, Number(advance) || 0)
    if (text.length > MAX_LIVE) text = text.slice(-MAX_LIVE)
  }
  const newline = () => {
    if (text && !text.endsWith('\n')) append('\n')
  }
  const block = (value) => {
    if (!value) return
    newline()
    append(value)
  }
  const line = (value) => {
    if (!value) return
    newline()
    append(String(value))
    append('\n')
  }

  function handleOpencode(ev) {
    if ((ev.type === 'reasoning' || ev.part?.type === 'reasoning')
      && typeof (ev.part?.text ?? ev.text) === 'string') {
      pushReasoningBlock(ev.part?.text ?? ev.text)
      return
    }
    if (ev.type === 'text' && ev.part && typeof ev.part.text === 'string') {
      const valueText = String(ev.part.text)
      const id = String(ev.part.id || '')
      // 有的版本同一 part 会反复发累计文本，后到的版本发增量；两种都兼容。
      // flat text 只追加不重写，保证 totalLength 与滑窗起点始终一致。
      const previous = id ? opencodeParts.get(id) : null
      if (previous) {
        const previousLength = Number(previous.length) || 0
        const cumulative = previousLength > 0 && valueText.length >= previousLength && valueText.startsWith(previous.prefix)
        const piece = cumulative ? valueText.slice(previousLength) : valueText
        if (piece) append(piece)
        const next = {
          length: previousLength + piece.length,
          prefix: cumulative ? valueText.slice(0, 256) : (previous.prefix + valueText).slice(0, 256),
          blockText: cumulative ? valueText.slice(-MAX_BLOCK_TEXT) : (previous.blockText + valueText).slice(-MAX_BLOCK_TEXT),
        }
        opencodeParts.set(id, next)
        pushTextBlock(next.blockText, id)
      } else {
        block(valueText)
        if (id) {
          opencodeParts.set(id, {
            length: valueText.length,
            prefix: valueText.slice(0, 256),
            blockText: valueText.slice(-MAX_BLOCK_TEXT),
          })
          if (opencodeParts.size > 20) opencodeParts.delete(opencodeParts.keys().next().value)
        }
        pushTextBlock(valueText, id)
      }
      return
    }
    if (ev.type === 'tool_use' || ev.part?.type === 'tool') {
      const part = ev.part || {}
      const state = part.state || {}
      const input = state.input || {}
      const name = part.tool || part.name || ev.tool || 'tool'
      const detail = input.command || input.filePath || input.file_path || input.path || input.description || ''
      line(`→ ${name}${detail ? `: ${detail}` : ''}`)
      pushToolBlock(
        name,
        detail,
        state.status || (state.error ? 'error' : ''),
        state.output,
        String(part.id || state.id || ''),
      )
      if (typeof state.output === 'string' && state.output.trim()) block(state.output)
      if (state.status === 'error' || state.error) line(`! ${state.error || 'tool error'}`)
      return
    }
    if (ev.type === 'error') {
      line(`! ${ev.error?.message || ev.message || 'error'}`)
    }
  }

  function handleCodex(ev) {
    const item = ev.item
    if (ev.type === 'item.started' && item?.type === 'command_execution') {
      line(`$ ${item.command || ''}`.trim())
      pushToolBlock('command', item.command, '', '', item.id || '')
      return
    }
    if (ev.type === 'item.completed' && item) {
      if (item.type === 'agent_message') {
        block(item.text)
        pushTextBlock(item.text, item.id || '')
        return
      }
      if (item.type === 'command_execution') {
        const output = asText(item.aggregated_output) || asText(item.output)
        if (output) block(output)
        if (item.exit_code !== undefined && item.exit_code !== 0) line(`! exit ${item.exit_code}`)
        pushToolBlock(
          'command',
          item.command,
          item.exit_code === undefined ? '' : `exit ${item.exit_code}`,
          output,
          item.id || '',
        )
        return
      }
      if (item.type === 'file_change') {
        const changes = Array.isArray(item.changes) ? item.changes : []
        for (const change of changes) line(`✎ ${change.path || change.file || 'file'}`)
        pushToolBlock('file_change', changes.map((change) => change.path || change.file || 'file').join(', '))
        return
      }
      if (item.type === 'reasoning' && item.text) {
        block(item.text)
        pushReasoningBlock(item.text)
      }
    }
  }

  function handleClaude(ev) {
    if (ev.type === 'stream_event' && ev.event) {
      const event = ev.event
      if (event.type === 'message_start') {
        claude.messageId = String(event.message?.id || '')
        claude.sawDelta = false
        return
      }
      if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
        const block = event.content_block
        const input = block.input || {}
        const detail = input.command || input.file_path || input.filePath || input.path || input.description || ''
        line(`→ ${block.name || 'tool'}${detail ? `: ${detail}` : ''}`)
        pushToolBlock(block.name, detail, '', '', String(block.id || ''))
        return
      }
      if (event.type === 'content_block_start' && event.content_block?.type === 'thinking') {
        pushReasoningBlock(event.content_block.thinking || '')
        return
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta') {
        pushReasoningBlock(event.delta.thinking)
        return
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        const value = withNonTextWarning(event.delta.text)
        if (value) {
          if (!claude.sawDelta) newline()
          append(value)
          claude.sawDelta = true
          pushTextBlock(value, claude.messageId)
        }
      }
      return
    }
    if (ev.type === 'assistant' && ev.message) {
      const content = Array.isArray(ev.message.content) ? ev.message.content : []
      // 已经用 stream_event 增量显示过同一条消息，就别把整段再打一遍。
      const skipText = claude.sawDelta && String(ev.message.id || '') === claude.messageId
      for (const part of content) {
        if (part.type === 'text' && part.text && !skipText) {
          const value = withNonTextWarning(part.text)
          block(value)
          pushTextBlock(value, part.id || '')
        }
        if (part.type === 'thinking') pushReasoningBlock(part.thinking || part.text)
        if (part.type === 'tool_use') {
          const input = part.input || {}
          const detail = input.command || input.file_path || input.filePath || input.path || input.description || ''
          line(`→ ${part.name || 'tool'}${detail ? `: ${detail}` : ''}`)
          pushToolBlock(part.name, detail, '', '', String(part.id || ''))
        }
      }
      claude.sawDelta = false
      claude.messageId = ''
      return
    }
    // 工具结果：回填到对应 tool_use 的块里（默认折叠，不占正文）
    if (ev.type === 'user' && ev.message) {
      const content = Array.isArray(ev.message.content) ? ev.message.content : []
      for (const part of content) {
        if (part.type !== 'tool_result') continue
        const textContent = Array.isArray(part.content)
          ? part.content.map((item) => (typeof item?.text === 'string' ? item.text : '')).join('\n')
          : (typeof part.content === 'string' ? part.content : '')
        const output = String(textContent || '')
        const id = String(part.tool_use_id || '')
        const target = findToolBlock(id)
        if (target) {
          if (output) target.output = output.slice(-2000)
          target.status = part.is_error ? 'failed' : 'completed'
        } else if (output) {
          pushToolBlock('result', '', part.is_error ? 'failed' : 'completed', output, id)
        }
      }
      return
    }
    if (ev.type === 'result') {
      if (!text.trim() && typeof ev.result === 'string') block(withNonTextWarning(ev.result))
    }
  }

  function handleAgy(ev) {
    const step = ev.step_update
    if (step) {
      if (step.step_index !== agy.step) {
        newline()
        agy = { step: step.step_index, last: '' }
      }
      const delta = asText(step.text_delta)
      if (delta) {
        // 大多数时候是增量；如果它其实是累计文本，只补新增的那一段。
        if (delta.length > 8 && agy.last && delta.startsWith(agy.last)) {
          const piece = delta.slice(agy.last.length)
          append(piece)
          pushTextBlock(piece)
        } else if (delta !== agy.last) {
          append(delta)
          pushTextBlock(delta)
        }
        agy.last = delta
      } else if (step.state === 'DONE' && typeof step.text === 'string') {
        block(step.text)
        pushTextBlock(step.text)
      }
      if (step.tool_name) {
        const info = step.tool_info && typeof step.tool_info === 'object' ? step.tool_info : {}
        const rawInput = info.parameters ?? info.args ?? info.arguments ?? info.input ?? step.args ?? step.arguments ?? step.input
        let input = ''
        if (rawInput !== undefined && rawInput !== null) {
          try {
            input = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput, null, 2)
          } catch {
            input = String(rawInput)
          }
        }
        const detail =
          rawInput?.Path || rawInput?.path || rawInput?.FilePath || rawInput?.file_path ||
          rawInput?.CommandLine || rawInput?.command || rawInput?.query || rawInput?.description || ''
        const state = String(step.state || '').toUpperCase()
        const status = state === 'DONE' ? 'completed' : state === 'ERROR' || state === 'FAILED' ? 'failed' : state === 'ACTIVE' ? 'running' : ''
        const id = step.step_index === undefined ? '' : `agy:${step.step_index}:${step.tool_name}`
        if (!findToolBlock(id)) line(`→ ${step.tool_name}${detail ? `: ${detail}` : ''}`)
        const output = typeof info.output === 'string' ? info.output : info.output == null ? '' : JSON.stringify(info.output)
        pushToolBlock(step.tool_name, detail, status, output, id, input)
      }
      return
    }
    if (ev.event === 'result') {
      if (!text.trim() && ev.result?.response) {
        block(ev.result.response)
        pushTextBlock(ev.result.response)
      }
    }
  }

  function handleLine(rawLine, source) {
    const raw = stripAnsi(rawLine).replace(/\r$/, '')
    const trimmed = raw.trim()
    if (!trimmed) {
      append('\n')
      return
    }
    if (source === 'stderr' && /^Reading additional input from stdin/i.test(trimmed)) return
    if (!trimmed.startsWith('{')) {
      line(raw)
      pushTextBlock(raw)
      return
    }
    let ev = null
    try {
      ev = JSON.parse(trimmed)
    } catch {
      line(raw)
      pushTextBlock(raw)
      return
    }
    if (!ev || typeof ev !== 'object') {
      line(raw)
      return
    }
    if (ev.type === 'error' || ev.event === 'error') {
      const message = ev.message || ev.error?.message || ev.error
      if (message) line(`! ${typeof message === 'string' ? message : JSON.stringify(message)}`)
      return
    }
    if (hand === 'agy') handleAgy(ev)
    else if (hand === 'codex') handleCodex(ev)
    else if (hand === 'claude') handleClaude(ev)
    else handleOpencode(ev)
  }

  // ACP 给的是纯文本（已经是增量），不能再走 feed()：正文以 { 开头时会被当 JSONL 吃掉。
  // 只共用同一个 text 缓冲，工具行前后补换行，别和正文粘在一起。
  function feedAcpText(value) {
    let fragment = asText(value)
    if (!fragment) return
    if (fragment.startsWith('\n') && (!text || text.endsWith('\n'))) {
      fragment = fragment.replace(/^\n+/, '')
    }
    if (fragment && !fragment.startsWith('\n') && text && !text.endsWith('\n')) fragment = '\n' + fragment
    append(fragment)
  }

  return {
    feedEvent(update) {
      const mapped = mapAcpUpdate(update, acp)
      if (mapped.thought) {
        acp.thought = (acp.thought + mapped.thought).slice(-4000)
        pushReasoningBlock(mapped.thought)
      }
      if (mapped.usage !== undefined) acp.usage = mapped.usage
      if (mapped.tool) pushToolBlock(mapped.tool.name, '', mapped.tool.status, '', mapped.tool.id || '')
      if (mapped.text) {
        feedAcpText(mapped.text)
        if (!mapped.tool) pushTextBlock(mapped.text)
      }
      return mapped
    },
    feed(chunk, source = 'stdout') {
      let data = String(chunk || '')
      if (!data) return
      const key = source === 'stderr' ? 'stderr' : 'stdout'
      if (discardingLine[key]) {
        const newline = data.indexOf('\n')
        if (newline < 0) return
        discardingLine[key] = false
        data = data.slice(newline + 1)
        pending[key] = ''
      }
      pending[key] += data
      let index = pending[key].indexOf('\n')
      while (index >= 0) {
        const rawLine = pending[key].slice(0, index)
        pending[key] = pending[key].slice(index + 1)
        // 超长单行直接丢弃，绝不把半截 JSON 当正文吐出来。
        if (rawLine.length <= MAX_LINE_LENGTH) handleLine(rawLine, key)
        index = pending[key].indexOf('\n')
      }
      if (pending[key].length > MAX_LINE_LENGTH) {
        pending[key] = ''
        discardingLine[key] = true
      }
    },
    flush() {
      for (const key of ['stdout', 'stderr']) {
        if (discardingLine[key]) {
          pending[key] = ''
          discardingLine[key] = false
        } else if (pending[key]) {
          handleLine(pending[key], key)
          pending[key] = ''
        }
      }
    },
    render() {
      return text
    },
    totalLength() {
      return totalLength
    },
    // 语义分块（思维链/正文/工具）。老调用方只读 render()，不受影响。
    blocks() {
      return blocks.map((block) => ({ ...block }))
    },
  }
}

// ── 纯函数：把一段原始输出切成对话块 ──────────────────────────────────────
// splitBlocks(hand, chunk) → Block[]；纯函数、不碰 IO、绝不丢内容。
// Block 形状与 createLiveView 的 blocks() 一致：
//   { kind:'reasoning', text }
//   { kind:'text', text }
//   { kind:'tool', name, detail, status, id?, input?, output? }
// tool 的 status 归一成 'running' | 'ok' | 'error'。
// 解析失败（不是 JSON / JSON 坏了 / 不是对象）→ 原样落成一个 text 块；
// 认不出的单行不丢；整段什么都没切出来时也给一个原文 text 块。
// 总量限 BLOCK_MAX_COUNT 块；每块文本 BLOCK_TEXT_MAX（4KB），超出截尾。
// 名字里带 reasoning/thinking 的事件 → reasoning；带 tool 的事件 → tool。
const BLOCK_MAX_COUNT = 200
const BLOCK_TEXT_MAX = 4096
const BLOCK_PARAM_MAX = 200
const BLOCK_NAME_MAX = 80
const BLOCK_OUTPUT_MAX = 2000
const REASONING_TYPE_RE = /reasoning|thinking/i
const TOOL_TYPE_RE = /tool/i

// 截尾：保留开头，砍掉末尾
function clipTailText(value, max) {
  const text = String(value ?? '')
  return text.length > max ? text.slice(0, max) : text
}

function isStringArrayText(value) {
  // content 数组形态：[{type:'text',text}...] → 拼成纯文本；图片等非文本直接忽略
  if (!Array.isArray(value)) return ''
  const out = []
  for (const item of value) {
    if (typeof item === 'string') out.push(item)
    else if (item && typeof item === 'object' && typeof item.text === 'string') out.push(item.text)
  }
  return out.join('\n')
}

function eventTypeList(ev) {
  const list = []
  const push = (value) => {
    if (typeof value === 'string' && value) list.push(value.toLowerCase())
  }
  push(ev?.type)
  push(ev?.kind)
  push(ev?.event)
  if (ev?.event && typeof ev.event === 'object') {
    push(ev.event.type)
    push(ev.event.delta?.type)
    push(ev.event.content_block?.type)
  }
  push(ev?.delta?.type)
  push(ev?.part?.type)
  push(ev?.item?.type)
  push(ev?.content?.type)
  push(ev?.sessionUpdate)
  return list
}

function safeStringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

// 关键参数摘要：对象优先抽常见参数键的原始值，一个都没命中就整体 JSON；截断 200 字
const TOOL_PARAM_KEYS = [
  'command', 'cmd', 'file_path', 'filePath', 'path', 'file', 'query', 'pattern', 'url',
  'dir', 'cwd', 'description', 'prompt', 'old_string', 'new_string', 'name', 'key', 'content',
]
function paramsSummary(input) {
  if (input === undefined || input === null || input === '') return ''
  if (typeof input === 'string') return clipTailText(input.trim(), BLOCK_PARAM_MAX)
  if (typeof input !== 'object') return clipTailText(String(input), BLOCK_PARAM_MAX)
  for (const key of TOOL_PARAM_KEYS) {
    const value = input[key]
    if (value === undefined || value === null || value === '') continue
    const text = typeof value === 'string' ? value : safeStringify(value)
    return clipTailText(text.trim(), BLOCK_PARAM_MAX)
  }
  return clipTailText(safeStringify(input), BLOCK_PARAM_MAX)
}

// 各家状态字五花八门，统一成 running / ok / error
export function normalizeToolStatus(raw) {
  if (raw === true) return 'ok'
  if (raw === false) return 'error'
  if (typeof raw === 'number') return raw === 0 ? 'ok' : 'error'
  const s = String(raw ?? '').toLowerCase().trim()
  if (!s) return 'running'
  if (['ok', 'completed', 'complete', 'done', 'success', 'succeeded', 'successful', 'applied', 'finished', 'resolved', 'exit 0', 'true', 'sent'].includes(s)) return 'ok'
  if (['error', 'failed', 'fail', 'failure', 'errored', 'cancelled', 'canceled', 'rejected', 'denied', 'timeout', 'timed_out', 'aborted', 'killed', 'false', 'unknown_error'].includes(s)) return 'error'
  if (/^exit\s+\d+$/.test(s)) return /^exit\s+0+$/.test(s) ? 'ok' : 'error'
  if (/(error|fail)/.test(s)) return 'error'
  if (/(running|pending|in_progress|in-progress|started|start|active|working)/.test(s)) return 'running'
  if (['ok', 'completed', 'done', 'success', 'successful'].some((word) => s.includes(word))) return 'ok'
  return 'running'
}

function toolNameOf(ev, part, fallback = 'tool') {
  const candidates = [
    part?.name, part?.tool, part?.toolName, part?.tool_name, part?.function?.name,
    ev?.name, ev?.tool, ev?.toolName, ev?.tool_name, ev?.title,
    ev?.item?.name, ev?.item?.tool, ev?.item?.toolName, ev?.item?.tool_name,
    ev?.event?.name, ev?.event?.content_block?.name, ev?.event?.toolName,
    part?.type, ev?.item?.type, fallback,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return clipTailText(value.trim(), BLOCK_NAME_MAX)
  }
  return fallback
}

function toolInputOf(ev, part) {
  const state = part?.state || ev?.state || {}
  return (
    part?.input ?? part?.arguments ?? part?.args ?? part?.params ?? part?.parameters ??
    state.input ?? state.args ?? state.arguments ?? state.params ?? state.parameters ??
    ev?.input ?? ev?.arguments ?? ev?.args ?? ev?.params ?? ev?.parameters ??
    ev?.rawInput ?? ev?.raw_input ?? ev?.tool_input ??
    ev?.event?.content_block?.input ??
    ev?.item?.arguments ?? ev?.item?.args ?? ev?.item?.params ?? ev?.item?.input ??
    ev?.function?.arguments ?? undefined
  )
}

function makeToolBlock(ev, part, status, id, output, fallbackName = 'tool') {
  const rawInput = toolInputOf(ev, part)
  const inputText = rawInput === undefined || rawInput === null || rawInput === ''
    ? ''
    : (typeof rawInput === 'string' ? rawInput : safeStringify(rawInput))
  const outText = output === undefined || output === null || output === ''
    ? ''
    : (typeof output === 'string' ? output : safeStringify(output))
  const block = {
    kind: 'tool',
    name: toolNameOf(ev, part, fallbackName),
    detail: paramsSummary(rawInput),
    status: normalizeToolStatus(status),
    ...(id ? { id: String(id) } : {}),
    ...(inputText ? { input: clipTailText(inputText, BLOCK_TEXT_MAX) } : {}),
    ...(outText ? { output: outText.slice(-BLOCK_OUTPUT_MAX) } : {}),
  }
  return block
}

// 文本块 / 思维链块的文本截 4KB 尾
function makeTextBlock(kind, text) {
  return { kind, text: clipTailText(text, BLOCK_TEXT_MAX) }
}

// 纯累积器：往块列表里追加一块；连续同类文本合并；同 id 工具合并；总量限 200 截尾
export function pushBlock(list, block) {
  const out = Array.isArray(list) ? list : []
  if (!block || typeof block !== 'object') return out
  const kind = block.kind === 'reasoning' ? 'reasoning' : block.kind === 'tool' ? 'tool' : 'text'
  if (kind === 'text' || kind === 'reasoning') {
    const text = String(block.text ?? '')
    if (!text) return out
    const last = out[out.length - 1]
    if (last && last.kind === kind) {
      last.text = clipTailText((last.text || '') + text, BLOCK_TEXT_MAX)
    } else {
      out.push(makeTextBlock(kind, text))
    }
  } else {
    const id = block.id === undefined || block.id === null ? '' : String(block.id)
    let existing = null
    if (id) {
      for (let i = out.length - 1; i >= 0; i -= 1) {
        if (out[i].kind === 'tool' && out[i].id === id) { existing = out[i]; break }
      }
    }
    if (existing) {
      if (block.name && block.name !== 'tool') existing.name = clipTailText(String(block.name), BLOCK_NAME_MAX)
      if (block.detail !== undefined && block.detail !== null && block.detail !== '') existing.detail = clipTailText(String(block.detail), BLOCK_PARAM_MAX)
      if (block.status !== undefined && block.status !== null && block.status !== '') existing.status = normalizeToolStatus(block.status)
      if (block.output !== undefined && block.output !== null && block.output !== '') existing.output = String(block.output).slice(-BLOCK_OUTPUT_MAX)
      if (block.input !== undefined && block.input !== null && block.input !== '') existing.input = clipTailText(String(block.input), BLOCK_TEXT_MAX)
    } else {
      out.push({
        kind: 'tool',
        name: clipTailText(String(block.name || 'tool'), BLOCK_NAME_MAX) || 'tool',
        detail: clipTailText(String(block.detail ?? ''), BLOCK_PARAM_MAX),
        status: normalizeToolStatus(block.status ?? 'running'),
        ...(id ? { id } : {}),
        ...(block.input ? { input: clipTailText(String(block.input), BLOCK_TEXT_MAX) } : {}),
        ...(block.output ? { output: String(block.output).slice(-BLOCK_OUTPUT_MAX) } : {}),
      })
    }
  }
  if (out.length > BLOCK_MAX_COUNT) out.splice(BLOCK_MAX_COUNT)
  return out
}

function pushReasoning(out, text) {
  const value = asText(text)
  if (!value) return
  pushBlock(out, makeTextBlock('reasoning', value))
}

function pushPlainText(out, text) {
  const value = asText(text)
  if (!value) return
  pushBlock(out, makeTextBlock('text', value))
}

// Claude Code stream-json：stream_event / assistant / user(tool_result) / result
function classifyClaudeBlocks(ev, out) {
  // type 里含 thinking/reasoning 的文本事件 → 思维链
  if (REASONING_TYPE_RE.test(String(ev.type || ''))) {
    pushReasoning(out, asText(ev.thinking) || asText(ev.text) || asText(ev.reasoning) || asText(ev.delta?.thinking) || '')
    return out
  }
  if (ev.type === 'stream_event' && ev.event && typeof ev.event === 'object') {
    const event = ev.event
    if (event.type === 'content_block_start') {
      const content = event.content_block || {}
      if (content.type === 'tool_use') {
        pushBlock(out, makeToolBlock(ev, content, 'running', content.id ?? event.index ?? '', '', 'tool'))
      }
      // thinking 起点没有正文，等 thinking_delta；text 起点同理
      return out
    }
    if (event.type === 'content_block_delta') {
      if (event.delta?.type === 'thinking_delta') pushReasoning(out, event.delta.thinking)
      else if (event.delta?.type === 'text_delta') pushPlainText(out, event.delta.text)
      // input_json_delta 等工具参数增量不产块
      return out
    }
    return out
  }
  if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
    for (const part of ev.message.content) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'text' && typeof part.text === 'string') pushPlainText(out, part.text)
      else if (part.type === 'thinking') pushReasoning(out, part.thinking || part.text)
      else if (part.type === 'tool_use') {
        pushBlock(out, makeToolBlock(ev, part, 'running', part.id ?? '', '', 'tool'))
      }
    }
    return out
  }
  if (ev.type === 'user' && ev.message) {
    const content = Array.isArray(ev.message.content) ? ev.message.content : []
    for (const part of content) {
      if (!part || typeof part !== 'object' || part.type !== 'tool_result') continue
      const output =
        (typeof part.content === 'string' ? part.content : isStringArrayText(part.content)) || ''
      pushBlock(out, makeToolBlock(
        ev, null, part.is_error ? 'error' : 'ok', part.tool_use_id ?? part.id ?? '', output, 'tool',
      ))
    }
    return out
  }
  if (ev.type === 'result') {
    if (typeof ev.result === 'string' && ev.result) pushPlainText(out, ev.result)
    return out
  }
  return out
}

// Codex CLI：item.started / item.completed（含 reasoning / agent_message / command_execution / file_change / *tool*）
function classifyCodexBlocks(ev, out) {
  if (ev.type !== 'item.started' && ev.type !== 'item.completed' && !String(ev.type || '').startsWith('item.')) return out
  const item = ev.item
  if (!item || typeof item !== 'object') return out
  const type = String(item.type || '')
  const started = ev.type === 'item.started'
  const completed = ev.type === 'item.completed'

  if (REASONING_TYPE_RE.test(type)) {
    if (completed && typeof item.text === 'string') pushReasoning(out, item.text)
    return out
  }
  if (type === 'agent_message') {
    if (completed && typeof item.text === 'string') pushPlainText(out, item.text)
    return out
  }
  if (type === 'command_execution') {
    const output = asText(item.aggregated_output) || asText(item.output)
    const status = started
      ? 'running'
      : (item.exit_code === undefined ? 'running' : (Number(item.exit_code) === 0 ? 'ok' : 'error'))
    pushBlock(out, {
      kind: 'tool',
      name: 'command',
      detail: clipTailText(String(item.command || '').trim(), BLOCK_PARAM_MAX),
      status: normalizeToolStatus(status),
      ...(item.id ? { id: String(item.id) } : {}),
      ...(output ? { output: output.slice(-BLOCK_OUTPUT_MAX) } : {}),
    })
    return out
  }
  if (type === 'file_change') {
    if (completed) {
      const changes = Array.isArray(item.changes) ? item.changes : []
      const names = changes.map((change) => change?.path || change?.file || 'file').join(', ')
      pushBlock(out, { kind: 'tool', name: 'file_change', detail: clipTailText(names, BLOCK_PARAM_MAX), status: 'ok', ...(item.id ? { id: String(item.id) } : {}) })
    }
    return out
  }
  if (TOOL_TYPE_RE.test(type)) {
    // item.completed(type=tool...) / mcp_tool_call 等
    const output = asText(item.output) || asText(item.aggregated_output) || asText(item.result) || ''
    const status = item.is_error || item.error
      ? 'error'
      : (item.status ?? (item.exit_code !== undefined ? (Number(item.exit_code) === 0 ? 'ok' : 'error') : (started ? 'running' : 'ok')))
    pushBlock(out, makeToolBlock(ev, item, status, item.id ?? item.toolCallId ?? '', output, type || 'tool'))
    return out
  }
  return out
}

// 一个已解析事件对象 → 块列表（不含跨事件去重；去重交给 pushBlock / 调用方）
function classifyBlockEvent(hand, ev) {
  const out = []
  if (!ev || typeof ev !== 'object') return out
  if (ev.replay === true) return out

  // ── ACP（session/update）形状，和 CLI JSONL 共用同一套输出 ─────────────
  const su = ev.sessionUpdate
  if (su === 'agent_message_chunk') {
    pushPlainText(out, typeof ev.content?.text === 'string' ? ev.content.text : '')
    return out
  }
  if (su === 'agent_thought_chunk') {
    pushReasoning(out, typeof ev.content?.text === 'string' ? ev.content.text : '')
    return out
  }
  if (su === 'tool_call') {
    pushBlock(out, makeToolBlock(ev, null, ev.status || 'running', ev.toolCallId ?? ev.id ?? '', '', 'tool'))
    return out
  }
  if (su === 'tool_call_update') {
    const id = String(ev.toolCallId ?? ev.id ?? '')
    pushBlock(out, makeToolBlock(ev, null, ev.status || 'running', id, '', 'tool'))
    return out
  }

  // ── 各家专用分类（避免一条事件被通用规则和专用规则重复产块）────────────
  if (hand === 'claude') return classifyClaudeBlocks(ev, out)
  if (hand === 'codex') return classifyCodexBlocks(ev, out)

  const types = eventTypeList(ev)

  // ── 思维链：reasoning / thinking 事件，或 type 里含 reasoning/thinking 的文本 ──
  if (types.some((type) => REASONING_TYPE_RE.test(type))) {
    // 起点没有正文，无需产出；delta / 完整 part 才带文本
    const text =
      asText(ev.text) || asText(ev.thinking) || asText(ev.reasoning) ||
      asText(ev.part?.text) || asText(ev.part?.thinking) ||
      asText(ev.item?.text) || asText(ev.item?.thinking) || asText(ev.item?.reasoning) ||
      asText(ev.delta?.thinking) || asText(ev.delta?.text) ||
      asText(ev.event?.delta?.thinking) || asText(ev.event?.delta?.text) ||
      asText(ev.event?.content_block?.thinking) ||
      asText(ev.content?.text) ||
      isStringArrayText(ev.content) || ''
    pushReasoning(out, text)
    if (!types.some((type) => TOOL_TYPE_RE.test(type))) return out
  }

  // ── 工具调用：tool_use / tool_call / tool_result / item.completed(type=tool...) ──
  if (types.some((type) => TOOL_TYPE_RE.test(type))) {
    const part = ev.part || null
    const item = ev.item || null
    // tool_result：回填状态 + 输出，名字取不到就 'tool'
    const isResult =
      types.includes('tool_result') || types.includes('tool_call_update') ||
      ev.is_error !== undefined || ev.tool_use_id !== undefined ||
      item?.type === 'tool_result' || part?.type === 'tool_result'
    if (isResult && !types.includes('tool_use') && !types.includes('tool_call')) {
      const output =
        isStringArrayText(ev.content) || asText(ev.content) || asText(ev.output) || asText(ev.result) ||
        asText(ev.output_text) || isStringArrayText(item?.content) || asText(item?.output) || asText(part?.output) || ''
      const status = ev.is_error || item?.is_error || ev.error || item?.error ? 'error' : 'ok'
      pushBlock(out, makeToolBlock(ev, part, status, ev.tool_use_id ?? ev.toolCallId ?? item?.id ?? part?.id ?? ev.id ?? '', output, 'tool'))
      return out
    }
    const part2 = part || item || null
    const state = part2?.state || ev.state || {}
    const status =
      state.status ?? part2?.status ?? ev.status ?? item?.status ??
      (state.error || part2?.error || ev.error ? 'error' : undefined) ??
      (item?.exit_code !== undefined ? (Number(item.exit_code) === 0 ? 'ok' : 'error') : undefined) ??
      (ev.exit_code !== undefined ? (Number(ev.exit_code) === 0 ? 'ok' : 'error') : undefined) ??
      'running'
    const output = asText(state.output) || asText(part2?.output) || asText(item?.aggregated_output) || asText(item?.output) || asText(ev.output) || ''
    const id = part2?.id ?? part?.id ?? item?.id ?? state.id ?? ev.id ?? ev.toolCallId ?? ''
    pushBlock(out, makeToolBlock(ev, part2, status, id, output, types.includes('command_execution') || item?.type === 'command_execution' ? 'command' : 'tool'))
    return out
  }

  // ── 各家正文 ────────────────────────────────────────────────────────────
  if (hand === 'opencode' || !hand) {
    if (ev.type === 'text' && ev.part && typeof ev.part.text === 'string') {
      pushPlainText(out, ev.part.text)
      return out
    }
    if (ev.type === 'text' && typeof ev.text === 'string') {
      pushPlainText(out, ev.text)
      return out
    }
  }
  // agy：step_update 里的正文增量；工具已按 tool_name 处理
  if (hand === 'agy' && ev.step_update) {
    const step = ev.step_update
    const delta = asText(step.text_delta) || (step.state === 'DONE' ? asText(step.text) : '')
    pushPlainText(out, delta)
    return out
  }

  // ── 兜底：未知结构的纯文本内容不丢 ──────────────────────────────────────
  if (typeof ev.text === 'string' && ev.text) pushPlainText(out, ev.text)
  return out
}

/**
 * 把一段原始输出（单行 JSONL / 多行 JSONL / 纯文本 / 已解析事件对象）切成对话块。
 * 纯函数；解析失败一律回落成 text 一块，绝不丢内容。
 */
export function splitBlocks(hand, chunk) {
  const out = []
  if (chunk === null || chunk === undefined) return out

  // 已经是事件对象：直接分类
  if (typeof chunk === 'object' && !Array.isArray(chunk)) {
    for (const block of classifyBlockEvent(hand, chunk)) pushBlock(out, block)
    if (!out.length) pushPlainText(out, safeStringify(chunk))
    return out.slice(0, BLOCK_MAX_COUNT)
  }

  const raw = String(chunk)
  const stripAnsiLine = stripAnsi(raw)
  const lines = stripAnsiLine.split(/\r?\n/)

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    // 非 JSON 行：原样保留成 text
    if (!trimmed.startsWith('{')) {
      pushPlainText(out, rawLine)
      continue
    }
    let ev = null
    try {
      ev = JSON.parse(trimmed)
    } catch {
      // 半行 / 坏 JSON：原样落成 text，不丢
      pushPlainText(out, trimmed)
      continue
    }
    if (!ev || typeof ev !== 'object') {
      pushPlainText(out, trimmed)
      continue
    }
    for (const block of classifyBlockEvent(hand, ev)) pushBlock(out, block)
  }

  // 整段什么都没切出来且非空 → 原文 text 块
  if (!out.length && raw.trim()) pushPlainText(out, raw.trim())
  return out.slice(0, BLOCK_MAX_COUNT)
}

export function collectAgy(raw) {
  let result = null
  let conversationId = ''
  let text = ''
  for (const ev of parseJsonLines(raw)) {
    if (ev.event === 'init' && ev.conversation_id) conversationId = String(ev.conversation_id)
    const step = ev.step_update
    if (step) {
      if (step.conversation_id) conversationId = String(step.conversation_id)
      if (typeof step.text_delta === 'string') text += step.text_delta
      else if (typeof step.text === 'string') text += step.text
    }
    if (ev.event === 'result' && ev.result && typeof ev.result === 'object') result = ev.result
  }
  if (!result) {
    const single = parseSingleJson(raw)
    if (single && !single.event && !single.type) result = single
  }
  if (result) {
    const out = { ...result }
    if (!out.conversation_id && conversationId) out.conversation_id = conversationId
    if (!out.response && text.trim()) out.response = text
    return out
  }
  if (text.trim()) return { status: 'SUCCESS', response: text, conversation_id: conversationId }
  return null
}

export function collectClaude(raw) {
  let result = null
  let sessionId = ''
  let text = ''
  for (const ev of parseJsonLines(raw)) {
    if (ev.session_id) sessionId = String(ev.session_id)
    if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      for (const part of ev.message.content) {
        if (part.type === 'text' && typeof part.text === 'string') text += part.text
      }
    }
    if (ev.type === 'result') result = ev
  }
  if (!result) {
    const single = parseSingleJson(raw)
    if (single && (typeof single.result === 'string' || single.session_id)) result = single
  }
  if (result) {
    const out = { ...result }
    if (!out.session_id && sessionId) out.session_id = sessionId
    if (typeof out.result !== 'string' && text) out.result = text
    if (typeof out.result === 'string') out.result = withNonTextWarning(out.result)
    return out
  }
  if (text) return { session_id: sessionId, result: withNonTextWarning(text) }
  return null
}

export function collectCodex(raw) {
  let answer = ''
  let sessionId = ''
  let usage = null
  let sawJson = false
  let failed = false
  for (const ev of parseJsonLines(raw)) {
    sawJson = true
    if (ev.type === 'thread.started' && ev.thread_id) sessionId = String(ev.thread_id)
    if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
      answer = ev.item.text
    }
    if (ev.type === 'turn.completed' && ev.usage) usage = ev.usage
    if (ev.type === 'turn.failed') failed = true
  }
  const tokens = usage
    ? (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0)
    : null
  return { sawJson, answer, sessionId, usage, tokens, failed }
}

export function collectOpencode(raw) {
  let sessionId = ''
  const texts = []
  let cost = null
  let tokens = null
  for (const ev of parseJsonLines(raw)) {
    if (ev.sessionID) sessionId = String(ev.sessionID)
    if (ev.type === 'text' && ev.part && typeof ev.part.text === 'string') texts.push(ev.part.text)
    if (ev.part && ev.part.type === 'step-finish') {
      if (typeof ev.part.cost === 'number') cost = (cost || 0) + ev.part.cost
      if (ev.part.tokens) tokens = ev.part.tokens
    }
  }
  return {
    sawJson: texts.length > 0,
    answer: texts.join('\n').trim(),
    sessionId,
    cost,
    tokens,
  }
}
