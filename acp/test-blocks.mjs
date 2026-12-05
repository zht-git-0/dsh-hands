// 气泡分块（思维链/正文/工具）测试：node acp/test-blocks.mjs
// 只测 stream.js 的纯函数：喂代表性的 CLI JSONL，看 blocks 分得对不对、失败有没有回落。
import assert from 'node:assert/strict'
import { createLiveView, markNonTextBlocks, splitBlocks, pushBlock } from '../stream.js'
import { blocksSignature } from '../index.js'

const feed = (view, hand, events) => {
  for (const event of events) view.feed(JSON.stringify(event) + '\n')
  view.flush()
  return view.blocks()
}

// ── 1) opencode：text / tool / reasoning 分开 ──────────────────────────────
{
  const view = createLiveView('opencode')
  const blocks = feed(view, 'opencode', [
    { type: 'reasoning', part: { type: 'reasoning', text: '先看目录' } },
    { type: 'text', part: { id: 'p1', text: '你好' } },
    { type: 'tool_use', part: { tool: 'bash', state: { input: { command: 'ls -la' }, status: 'completed' } } },
  ])
  assert.deepEqual(blocks.map((b) => b.kind), ['reasoning', 'text', 'tool'])
  assert.equal(blocks[0].text, '先看目录')
  assert.equal(blocks[1].text, '你好')
  assert.equal(blocks[2].name, 'bash')
  assert.equal(blocks[2].detail, 'ls -la')
  assert.equal(blocks[2].status, 'completed')

  // 老字段 text 还在（向后兼容）
  assert.ok(view.render().includes('你好'))
  console.log('1) opencode 分块 ok')
}

// ── 2) claude：thinking_delta / text_delta / tool_use ──────────────────────
{
  const view = createLiveView('claude')
  const blocks = feed(view, 'claude', [
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '想一下' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '正文' } } },
    { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Bash', input: { command: 'pwd' } } } },
  ])
  assert.deepEqual(blocks.map((b) => b.kind), ['reasoning', 'text', 'tool'])
  assert.equal(blocks[0].text, '想一下')
  assert.equal(blocks[2].name, 'Bash')
  console.log('2) claude 分块 ok')
}

// ── 3) codex：reasoning / agent_message / command_execution ────────────────
{
  const view = createLiveView('codex')
  const blocks = feed(view, 'codex', [
    { type: 'item.completed', item: { type: 'reasoning', id: 'r1', text: '盘一下' } },
    { type: 'item.completed', item: { type: 'agent_message', id: 'm1', text: '结论' } },
    { type: 'item.started', item: { type: 'command_execution', command: 'ls' } },
  ])
  assert.deepEqual(blocks.map((b) => b.kind), ['reasoning', 'text', 'tool'])
  assert.equal(blocks[2].name, 'command')
  console.log('3) codex 分块 ok')
}

// ── 4) 工具详情截断 + 连续文本合并 ─────────────────────────────────────────
{
  const view = createLiveView('opencode')
  const long = 'x'.repeat(400)
  const blocks = feed(view, 'opencode', [
    { type: 'text', part: { text: '一' } },
    { type: 'text', part: { text: '二' } },
    { type: 'tool_use', part: { tool: 'write', state: { input: { path: long }, status: 'running' } } },
  ])
  const textBlocks = blocks.filter((b) => b.kind === 'text')
  assert.equal(textBlocks.length, 1, '连续正文合并成一块')
  assert.equal(textBlocks[0].text, '一二')
  const tool = blocks.find((b) => b.kind === 'tool')
  assert.equal(tool.detail.length, 200, '工具参数截断到 200 字')
  console.log('4) 合并与截断 ok')
}

// ── 5) 纯文本输出（非 JSONL）回落成 text，不丢内容 ─────────────────────────
{
  const view = createLiveView('codex')
  view.feed('这不是 JSON，只是普通输出\n')
  view.flush()
  const blocks = view.blocks()
  assert.deepEqual(blocks.map((b) => b.kind), ['text'])
  assert.equal(blocks[0].text, '这不是 JSON，只是普通输出')
  console.log('5) 非 JSON 回落 ok')
}

// ── 6) 块数量上限：不会无限涨 ──────────────────────────────────────────────
{
  const view = createLiveView('opencode')
  for (let i = 0; i < 200; i += 1) {
    view.feed(JSON.stringify({ type: 'tool_use', part: { tool: `t${i}`, state: { input: {} } } }) + '\n')
  }
  view.flush()
  assert.ok(view.blocks().length <= 120, '最多 120 块')
  console.log('6) 块上限 ok')
}

// ── 7) 前端分块组件：三类块各渲染成对应结构 ─────────────────────────────────
{
  globalThis.window = { __ModuleLoader__: { load(def) { globalThis.__def = def } } }
  await import('../client.js')
  const ReactStub = {
    createElement(type, props, ...children) {
      return { type, props, children }
    },
    useCallback: (fn) => fn,
    useEffect() {},
    useLayoutEffect() {},
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
    useSyncExternalStore() {
      return null
    },
  }
  const mod = globalThis.__def.factory((name) => {
    if (name === 'react') return ReactStub
    throw new Error(`unexpected require: ${name}`)
  })
  const tree = mod.AgentBlocks({
    t: (key) => key,
    running: false,
    blocks: [
      { kind: 'reasoning', text: '想一下' },
      { kind: 'text', text: '正文' },
      { kind: 'tool', name: 'bash', detail: 'ls', status: 'completed' },
    ],
  })
  const text = JSON.stringify(tree)
  assert.ok(text.includes('dsh-hands-blocks'), '外层分块容器')
  assert.ok(text.includes('dsh-hands-blockReasoning'), '思维链块')
  assert.ok(text.includes('dsh-hands-blockText'), '正文块')
  assert.ok(text.includes('dsh-hands-blockTool'), '工具块')
  assert.ok(text.includes('toolDone'), '工具状态文案走 t()')
  console.log('7) 前端分块组件 ok')
}

// ── 8) 工具输出去重：同 id 只留一块，running→completed 更新原块 ────────────
{
  const view = createLiveView('opencode')
  const blocks = feed(view, 'opencode', [
    { type: 'tool_use', part: { id: 't1', tool: 'write', state: { input: { path: 'a.txt' }, status: 'running' } } },
    {
      type: 'tool_use',
      part: { id: 't1', tool: 'write', state: { input: { path: 'a.txt' }, status: 'completed', output: '写入 12 行' } },
    },
  ])
  const tools = blocks.filter((b) => b.kind === 'tool')
  assert.equal(tools.length, 1, '同一个 tool id 不产生两个块')
  assert.equal(tools[0].status, 'completed')
  assert.equal(tools[0].output, '写入 12 行', '工具输出挂在块上')
  console.log('8) 工具输出去重 ok')
}

// ── 9) codex 命令输出也进块 ────────────────────────────────────────────────
{
  const view = createLiveView('codex')
  const blocks = feed(view, 'codex', [
    { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls' } },
    {
      type: 'item.completed',
      item: { id: 'c1', type: 'command_execution', command: 'ls', exit_code: 0, aggregated_output: 'a.txt\nb.txt' },
    },
  ])
  const tools = blocks.filter((b) => b.kind === 'tool')
  assert.equal(tools.length, 1)
  assert.equal(tools[0].output, 'a.txt\nb.txt')
  assert.equal(tools[0].status, 'exit 0')
  console.log('9) codex 命令输出 ok')
}

// ── 10) claude tool_result 回填 + 2000 字截断 ──────────────────────────────
{
  const view = createLiveView('claude')
  const long = 'y'.repeat(3000)
  const before = feed(view, 'claude', [
    {
      type: 'stream_event',
      event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: 'a.txt' } } },
    },
  ])
  const beforeSig = blocksSignature(before)
  const blocks = feed(view, 'claude', [
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: long }] } },
  ])
  assert.notEqual(blocksSignature(blocks), beforeSig, 'tool status/output 变化必须改变 blocks 签名')
  const tool = blocks.find((b) => b.kind === 'tool')
  assert.ok(tool, 'tool 块存在')
  assert.equal(tool.status, 'completed')
  assert.equal(tool.output.length, 2000, '输出截断到 2000')
  console.log('10) claude tool_result 回填 ok')
}

// ── 11) ACP tool_call → tool_call_update：只留一个块（opencode 找出来的坑）────
{
  const view = createLiveView('opencode')
  view.feedEvent({ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Bash' })
  view.feedEvent({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' })
  const tools = view.blocks().filter((b) => b.kind === 'tool')
  assert.equal(tools.length, 1, '同一个 ACP 工具不产生两个块')
  assert.equal(tools[0].status, 'completed')
  assert.equal(tools[0].name, 'Bash')
  console.log('11) ACP 工具去重 ok')
}

// ── 12) 超长单行整体丢弃，不把半截 JSON 当正文 ──────────────────────────────
{
  const view = createLiveView('opencode')
  view.feed('x'.repeat(70000))
  assert.equal(view.render(), '')
  view.feed('\n' + JSON.stringify({ type: 'text', part: { text: '有效正文' } }) + '\n')
  assert.equal(view.render(), '有效正文')
  view.feed('y'.repeat(70000))
  view.flush()
  assert.equal(view.render(), '有效正文', 'flush 也不能吐出被丢弃的超长残行')
  console.log('12) 超长单行丢弃 ok')
}

// ── 13) opencode 同 part 的累计/增量都保持 flat text 只追加 ──────────────────
{
  const view = createLiveView('opencode')
  view.feed(JSON.stringify({ type: 'text', part: { id: 'p1', text: '你好' } }) + '\n')
  view.feed(JSON.stringify({ type: 'text', part: { id: 'p1', text: '你好世界' } }) + '\n')
  view.feed(JSON.stringify({ type: 'text', part: { id: 'p1', text: '！' } }) + '\n')
  assert.equal(view.render(), '你好世界！')
  assert.equal(view.totalLength(), view.render().length)
  console.log('13) opencode 累计/增量单调偏移 ok')
}

// ── 14) claude 疑似图片/base64 文本：正文前给出可见警告 ─────────────────────
{
  const warning = '该段输出疑似非文本内容（可能是上游返回异常）'
  const normal = createLiveView('claude')
  normal.feed(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '正常中文输出' }] } }) + '\n')
  normal.flush()
  assert.equal(normal.render(), '正常中文输出')
  assert.ok(!normal.blocks().some((block) => block.text?.includes(warning)))

  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' + 'A'.repeat(600)
  const binary = createLiveView('claude')
  binary.feed(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: base64 }] } }) + '\n')
  binary.flush()
  assert.ok(binary.render().startsWith(warning), '长 base64 正文前必须有警告')
  assert.ok(binary.blocks().some((block) => block.text?.startsWith(warning)))

  const imageJson = JSON.stringify({ type: 'image/png', data: 'A'.repeat(600), originalSize: 500 })
  const image = createLiveView('claude')
  image.feed(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: imageJson }] } }) + '\n')
  image.flush()
  assert.ok(image.render().startsWith(warning), '图片 JSON 正文前必须有警告')

  const buffered = createLiveView('claude')
  buffered.feed(Buffer.from(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Buffer 中文正常' }] } }) + '\n', 'utf8'))
  buffered.flush()
  assert.equal(buffered.render(), 'Buffer 中文正常')

  const toolImage = createLiveView('claude')
  toolImage.feed(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'img1', content: { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(600) } } }] } }) + '\n')
  toolImage.flush()
  assert.ok(!toolImage.render().includes('AAAA'), 'user 图片对象不能泄漏成正文')
  console.log('14) claude 非文本警告 ok')
}

// ── 15) agy tool_info.parameters：同 step 合并、参数可展开 ──────────────────
{
  const view = createLiveView('agy')
  const blocks = feed(view, 'agy', [
    { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'D:/repo/a.txt' } } } },
    { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'D:/repo/a.txt' }, output: '1 lines, 13 bytes' } } },
  ])
  const tools = blocks.filter((block) => block.kind === 'tool')
  assert.equal(tools.length, 1, '同一步 ACTIVE/DONE 应更新同一工具块')
  assert.equal(tools[0].name, 'read_file')
  assert.match(tools[0].input, /"Path": "D:\/repo\/a.txt"/)
  assert.equal(tools[0].output, '1 lines, 13 bytes')
  assert.equal(tools[0].status, 'completed')

  globalThis.window = { __ModuleLoader__: { load(def) { globalThis.__def = def } } }
  await import('../client.js')
  const ReactStub = {
    createElement(type, props, ...children) { return { type, props, children } },
    useCallback: (fn) => fn,
    useEffect() {},
    useLayoutEffect() {},
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
    useSyncExternalStore() { return null },
  }
  const mod = globalThis.__def.factory((name) => {
    if (name === 'react') return ReactStub
    throw new Error(`unexpected require: ${name}`)
  })
  const tree = mod.AgentBlocks({
    t: (key) => key,
    running: false,
    blocks: [{ kind: 'tool', name: 'read_file', input: '{"Path":"a.txt"}', status: 'completed' }],
  })
  const texts = [];
  const walk = (node) => {
    if (node == null || typeof node === 'boolean') return;
    if (typeof node === 'string' || typeof node === 'number') { texts.push(String(node)); return; }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node.type === 'function') { walk(node.type({ ...(node.props || {}), children: node.children })); return; }
    (node.children || []).forEach(walk);
  };
  walk(tree);
  assert.ok(JSON.stringify(tree).includes('details'), '只有参数也应可展开')
  assert.ok(texts.join('').includes('"Path":"a.txt"'), '展开区显示参数 JSON')
  console.log('15) agy 工具参数 ok')
}

// ── 16) 历史 blocks 同样加警告，不重写磁盘 ─────────────────────────────────
{
  const warning = '该段输出疑似非文本内容（可能是上游返回异常）'
  const blocks = [{ kind: 'text', text: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' + 'A'.repeat(600) }]
  const marked = markNonTextBlocks(blocks, 'claude')
  assert.ok(marked[0].text.startsWith(warning))
  assert.equal(blocks[0].text.startsWith(warning), false, '不能修改原数组')
  assert.equal(markNonTextBlocks(blocks, 'opencode')[0].text, blocks[0].text)
  console.log('16) 历史 claude blocks 警告 ok')
}

// ── 17) 工具 output 截断 2000 字 ──────────────────────────────────────────
{
  const view = createLiveView('opencode')
  const long = 'z'.repeat(5000)
  const blocks = feed(view, 'opencode', [
    { type: 'tool_use', part: { id: 'w1', tool: 'write', state: { input: { path: 'a.txt' }, status: 'completed', output: long } } },
  ])
  const tool = blocks.find((b) => b.kind === 'tool')
  assert.ok(tool, 'tool 块存在')
  assert.equal(tool.output.length, 2000, 'output 截断到 2000')
  console.log('17) output 截断 2000 ok')
}

// ── 18) 同 id 去重：running→completed 只留一块，id 用上游 part.id / item.id / block.id ──
{
  // opencode：part.id
  const opencode = createLiveView('opencode')
  const ocBlocks = feed(opencode, 'opencode', [
    { type: 'tool_use', part: { id: 'oc1', tool: 'bash', state: { input: { command: 'ls' }, status: 'running' } } },
    { type: 'tool_use', part: { id: 'oc1', tool: 'bash', state: { input: { command: 'ls' }, status: 'completed', output: 'ok' } } },
  ])
  let tools = ocBlocks.filter((b) => b.kind === 'tool')
  assert.equal(tools.length, 1, 'opencode 同 part.id 不产生两个块')
  assert.equal(tools[0].id, 'oc1', 'opencode id 用 part.id')
  assert.equal(tools[0].status, 'completed')
  assert.equal(tools[0].output, 'ok')

  // codex：item.id
  const codex = createLiveView('codex')
  const cxBlocks = feed(codex, 'codex', [
    { type: 'item.started', item: { id: 'cx1', type: 'command_execution', command: 'ls' } },
    { type: 'item.completed', item: { id: 'cx1', type: 'command_execution', command: 'ls', exit_code: 0, aggregated_output: 'done' } },
  ])
  tools = cxBlocks.filter((b) => b.kind === 'tool')
  assert.equal(tools.length, 1, 'codex 同 item.id 不产生两个块')
  assert.equal(tools[0].id, 'cx1', 'codex id 用 item.id')
  assert.equal(tools[0].output, 'done')

  // claude：tool_use 的 block.id
  const claude = createLiveView('claude')
  const clBlocks = feed(claude, 'claude', [
    { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } } } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }] } },
  ])
  tools = clBlocks.filter((b) => b.kind === 'tool')
  assert.equal(tools.length, 1, 'claude 同 tool_use id 不产生两个块')
  assert.equal(tools[0].id, 'tu1', 'claude id 用 block.id')
  console.log('18) 同 id 去重 ok')
}

// ── 19) claude tool_result 回填到同 id 块（名字保留、状态置 completed/failed）──
{
  const view = createLiveView('claude')
  feed(view, 'claude', [
    { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu9', name: 'Write', input: { file_path: 'a.txt' } } } },
  ])
  const blocks = feed(view, 'claude', [
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu9', content: '已写入 a.txt' }] } },
  ])
  const tools = blocks.filter((b) => b.kind === 'tool')
  assert.equal(tools.length, 1, 'tool_result 不产生新块')
  const tool = tools[0]
  assert.equal(tool.name, 'Write', '名字保留')
  assert.equal(tool.status, 'completed')
  assert.equal(tool.output, '已写入 a.txt', 'tool_result 的 content 回填到同 id 块')

  // is_error → failed；content 也支持 [{text}] 数组形态
  const errored = feed(view, 'claude', [
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu9', is_error: true, content: [{ type: 'text', text: '写入失败' }] }] } },
  ])
  const updated = errored.find((b) => b.kind === 'tool' && b.id === 'tu9')
  assert.equal(updated.status, 'failed')
  assert.equal(updated.output, '写入失败')
  assert.equal(errored.filter((b) => b.kind === 'tool').length, 1)
  console.log('19) claude tool_result 回填 ok')
}

// ── splitBlocks：纯函数，从各家代表性 JSONL 样本切块 ──────────────────────
// ①思维链 ②正文输出 ③工具调用；解析失败一律回落成 text 一块，绝不丢内容。
{
  const kinds = (blocks) => blocks.map((b) => b.kind)

  // opencode run --format json
  const opencode = splitBlocks('opencode', [
    JSON.stringify({ type: 'reasoning', part: { type: 'reasoning', text: '先看目录' } }),
    JSON.stringify({ type: 'text', part: { id: 'p1', text: '你好' } }),
    JSON.stringify({ type: 'tool_use', part: { id: 't1', tool: 'bash', state: { input: { command: 'ls -la' }, status: 'completed' } } }),
  ].join('\n'))
  assert.deepEqual(kinds(opencode), ['reasoning', 'text', 'tool'], 'opencode 三类切分')
  assert.equal(opencode[0].text, '先看目录')
  assert.equal(opencode[1].text, '你好')
  assert.equal(opencode[2].name, 'bash')
  assert.equal(opencode[2].detail, 'ls -la', '工具关键参数')
  assert.equal(opencode[2].status, 'ok', 'completed → ok')

  // claude --output-format stream-json --include-partial-messages
  const claude = splitBlocks('claude', [
    JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '想一下' } } }),
    JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '正文' } } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'pwd' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'done' }] } }),
  ].join('\n'))
  assert.ok(claude.some((b) => b.kind === 'reasoning' && b.text === '想一下'), 'claude thinking → reasoning')
  assert.ok(claude.some((b) => b.kind === 'text' && b.text === '正文'), 'claude text_delta → text')
  const claudeTool = claude.filter((b) => b.kind === 'tool')
  assert.equal(claudeTool.length, 1, 'claude tool_use + tool_result 同 id 合并成一块（running→ok）')
  assert.equal(claudeTool[0].name, 'Bash')
  assert.equal(claudeTool[0].status, 'ok', 'tool_result 更新状态 → ok')

  // codex exec --json
  const codex = splitBlocks('codex', [
    JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', id: 'r1', text: '盘一下' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', id: 'm1', text: '结论' } }),
    JSON.stringify({ type: 'item.started', item: { type: 'command_execution', id: 'c1', command: 'ls' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', id: 'c1', command: 'ls', exit_code: 1, aggregated_output: 'err' } }),
  ].join('\n'))
  assert.ok(codex.some((b) => b.kind === 'reasoning' && b.text === '盘一下'), 'codex reasoning')
  assert.ok(codex.some((b) => b.kind === 'text' && b.text === '结论'), 'codex agent_message')
  const codexTools = codex.filter((b) => b.kind === 'tool')
  assert.equal(codexTools[0].name, 'command')
  assert.equal(codexTools[0].status, 'error', '同 id started→completed 合并，exit_code!=0 → error')
  // 单独喂 item.started：running
  const startedOnly = splitBlocks('codex', JSON.stringify({ type: 'item.started', item: { type: 'command_execution', id: 'c1', command: 'ls' } }))
  assert.equal(startedOnly[0].status, 'running', 'item.started → running')
  const completedOk = splitBlocks('codex', JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', id: 'c1', command: 'ls', exit_code: 0 } }))
  assert.equal(completedOk[0].status, 'ok', 'exit_code=0 → ok')

  // 通用规则：type 含 reasoning/thinking → reasoning；含 tool → tool
  assert.equal(splitBlocks('opencode', JSON.stringify({ type: 'thinking', text: 'hmm' }))[0].kind, 'reasoning')
  assert.equal(splitBlocks('opencode', JSON.stringify({ type: 'reasoning_delta', text: 'hmm' }))[0].kind, 'reasoning')
  assert.equal(splitBlocks('claude', JSON.stringify({ type: 'thinking', text: 'hmm' }))[0].kind, 'reasoning', 'claude type 含 thinking → reasoning')
  const generic = splitBlocks('opencode', JSON.stringify({ type: 'mcp_tool_call', name: 'fetch', arguments: { url: 'http://x' }, status: 'completed' }))
  assert.equal(generic[0].kind, 'tool', 'type 含 tool → tool')
  assert.equal(generic[0].status, 'ok')
  const toolResult = splitBlocks('opencode', JSON.stringify({ type: 'tool_result', tool_use_id: 'x', output: 'o' }))
  assert.equal(toolResult[0].kind, 'tool', 'tool_result → tool')

  // ACP session/update
  const acp = splitBlocks('opencode', [
    JSON.stringify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } }),
    JSON.stringify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '答' } }),
    JSON.stringify({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'Bash' }),
  ].join('\n'))
  assert.deepEqual(kinds(acp), ['reasoning', 'text', 'tool'], 'ACP 三类切分')

  // ── 解析失败一律回落成 text 一块，绝不丢内容 ──────────────────────────────
  const fallback1 = splitBlocks('opencode', '{这不是合法 JSON')
  assert.equal(fallback1.length, 1)
  assert.equal(fallback1[0].kind, 'text')
  assert.ok(fallback1[0].text.includes('这不是合法 JSON'), '坏 JSON 原样保留')
  const fallback2 = splitBlocks('codex', '普通输出，不是 JSON')
  assert.deepEqual(kinds(fallback2), ['text'])
  assert.equal(fallback2[0].text, '普通输出，不是 JSON')
  const fallback3 = splitBlocks('claude', '{"type":"stream_event","event":{broken')
  assert.deepEqual(kinds(fallback3), ['text'], '半行 JSON 回落 text')
  // 多行里坏行不拖累好行，也不丢内容
  const mixed = splitBlocks('opencode', [
    JSON.stringify({ type: 'text', part: { text: '好行' } }),
    '{bad line',
    'plain line',
  ].join('\n'))
  assert.ok(mixed.some((b) => b.kind === 'text' && b.text.includes('好行')), '好行保留')
  assert.ok(mixed.some((b) => String(b.text).includes('{bad line')), '坏行保留')
  assert.ok(mixed.some((b) => String(b.text).includes('plain line')), '纯文本行保留')
  assert.deepEqual(splitBlocks('opencode', ''), [])
  assert.deepEqual(splitBlocks('opencode', '   \n  '), [])

  // ── 工具参数截断 200 字 ───────────────────────────────────────────────────
  const long = 'x'.repeat(500)
  const trunc = splitBlocks('opencode', JSON.stringify({ type: 'tool_use', part: { tool: 'write', state: { input: { path: long } } } }))
  assert.equal(trunc[0].kind, 'tool')
  assert.equal(trunc[0].detail.length, 200, '关键参数截断到 200 字')
  assert.equal(trunc[0].detail, 'x'.repeat(200))

  // ── 每块文本 4KB，超出截尾 ───────────────────────────────────────────────
  const big = splitBlocks('opencode', JSON.stringify({ type: 'text', part: { text: 'y'.repeat(10000) } }))
  assert.ok(big[0].text.length <= 4096, '每块文本 4KB')
  assert.ok(big[0].text.startsWith('yyy'), '截尾保留开头')

  // ── 总量限 200 块 ─────────────────────────────────────────────────────────
  const manyLines = []
  for (let i = 0; i < 500; i += 1) manyLines.push(JSON.stringify({ type: 'tool_use', part: { id: `t${i}`, tool: `t${i}`, state: { input: {} } } }))
  assert.ok(splitBlocks('opencode', manyLines.join('\n')).length <= 200, '总量限 200 块')

  // ── pushBlock：纯累积器，连续同类合并 + 同 id 工具合并 + 截尾 ────────────
  let list = []
  list = pushBlock(list, { kind: 'text', text: '一' })
  list = pushBlock(list, { kind: 'text', text: '二' })
  assert.equal(list.length, 1, '连续 text 合并')
  assert.equal(list[0].text, '一二')
  list = pushBlock(list, { kind: 'reasoning', text: '想' })
  list = pushBlock(list, { kind: 'reasoning', text: '想想' })
  assert.equal(list.filter((b) => b.kind === 'reasoning').length, 1, '连续 reasoning 合并')
  list = pushBlock(list, { kind: 'tool', id: 'a', name: 'Bash', status: 'running' })
  list = pushBlock(list, { kind: 'tool', id: 'a', status: 'ok' })
  const tools = list.filter((b) => b.kind === 'tool')
  assert.equal(tools.length, 1, '同 id 工具合并')
  assert.equal(tools[0].status, 'ok', 'status 更新')
  assert.equal(tools[0].name, 'Bash', '名字保留')
  list = pushBlock(list, { kind: 'text', text: 'z'.repeat(10000) })
  assert.ok(list[list.length - 1].text.length <= 4096, 'pushBlock 截尾 4KB')
  console.log('splitBlocks / pushBlock 纯函数 ok')
}

console.log('ok')
