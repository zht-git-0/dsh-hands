// 三个已定位 bug 的离线回归测试：
// 1) no-agent 回传终态不再引用未定义的 attempts
// 2) 五个有状态 *_run 工具 schema 暴露 ticket，resolveSession 能读到 args.ticket
// 3) hands_run 的 CLI 路径把 model 透传给支持它的手下；不支持的 helper 返回 modelIgnored
//
// 运行：node acp/test-bugfixes.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoIndex = pathToFileURL(fileURLToPath(new URL('../index.js', import.meta.url))).href
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hands-bugfixes-'))
process.env.USERPROFILE = tmpHome
process.env.HOME = tmpHome

const mod = await import(repoIndex)
const cleanups = []

try {
  // ── 1) no-agent 终态：不抛错，写回 delivery / deliveryAttempts ─────────────
  {
    const record = { delivery: 'retrying', deliveryAttempts: 2 }
    const next = mod.applyAsyncDeliveryOutcome(record, { delivery: 'no-agent' }, false)
    assert.equal(next.delivery, 'no-agent')
    assert.equal(next.attempts, 2)
    assert.equal(next.retryAt, 0)
    assert.equal(record.delivery, 'no-agent')
    assert.equal(record.deliveryAttempts, 2)
    console.log('1) no-agent 回传终态 ok')
  }

  // ── 2) 工具 schema 的 ticket 字段 + resolveSession 真读取 args.ticket ───────
  {
    const tools = new Map()
    const ctx = {
      tools: {
        register(def) {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
      webServer: { register() { return () => {} } },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
        return cleanup
      },
      get: () => undefined,
      agent: { session: { id: 'caller', cwd: tmpHome }, async followup() { return { ok: true } } },
    }
    mod.apply(ctx, { skipPermissions: false })

    for (const name of ['agy_run', 'codex_run', 'claude_run', 'opencode_run', 'hands_run']) {
      const tool = tools.get(name)
      assert.ok(tool, `注册了 ${name}`)
      assert.equal(tool.parameters.properties.ticket?.type, 'string', `${name}.ticket 是 string`)
      assert.match(tool.parameters.properties.ticket.description, /issue_new_session_ticket/)
      assert.equal(tool.parameters.additionalProperties, false, `${name} 仍保持 additionalProperties:false`)
      assert.match(tool.parameters.properties.async.description, /默认 true/, `${name}.async 默认异步`)
    }

    const cwd = path.join(tmpHome, 'work')
    const name = `ticket-read-${Date.now()}`
    const index = { existing: { id: 'existing-id', cwd, updated: new Date().toISOString() } }
    const issued = mod.issueSessionTicket(
      { hand: 'claude', cwd, name, reason: 'regression', index },
      { file: path.join(tmpHome, 'tickets.json') },
    )
    const planned = mod.resolveSession(
      index,
      name,
      cwd,
      { sessionMode: 'new', ticket: issued.ticket },
      'claude',
      'caller',
      [],
    )
    assert.equal(planned.id, null)
    assert.ok(planned.ticketExpiresAt > Date.now(), 'resolveSession 读到了 args.ticket 并返回授权窗口')
    assert.equal(
      mod.validateSessionTicket(issued.ticket, 'claude', cwd, name, 'caller').ok,
      false,
      '票据核销一次后失效',
    )
    console.log('2) ticket schema + resolveSession(args.ticket) ok')
  }

  // ── 3) model 参数：支持的手下透传，不支持的手下明确 ignored ─────────────────
  {
    assert.equal(mod.modelFlagFor('codex'), '-m')
    assert.equal(mod.modelFlagFor('claude'), '--model')
    assert.equal(mod.modelFlagFor('agy'), '--model')
    assert.equal(mod.modelFlagFor('opencode'), '--model')
    assert.equal(mod.modelFlagFor('unknown'), '')

    const codex = mod.applyModelArg('codex', ['exec', '--json', 'prompt'], 'gpt-test')
    assert.deepEqual(codex.argv, ['exec', '--json', '-m', 'gpt-test', 'prompt'])
    assert.equal(codex.modelApplied, true)
    assert.equal(codex.modelIgnored, false)

    const claude = mod.applyModelArg('claude', ['-p', 'prompt'], 'opus-test')
    assert.deepEqual(claude.argv, ['-p', 'prompt', '--model', 'opus-test'])

    const opencode = mod.applyModelArg('opencode', ['run', '--format', 'json', 'prompt'], 'ds/test')
    assert.deepEqual(opencode.argv, ['run', '--format', 'json', '--model', 'ds/test', 'prompt'])

    const ignored = mod.applyModelArg('unknown', ['prompt'], 'm')
    assert.deepEqual(ignored.argv, ['prompt'])
    assert.equal(ignored.modelApplied, false)
    assert.equal(ignored.modelIgnored, true)
    console.log('3) model 透传 / modelIgnored ok')
  }

  // ── 4) hands_run CLI 路径真把 model 交给 argv（Windows 假 codex）────────────
  if (process.platform === 'win32') {
    const tools = new Map()
    const fakeArgvFile = path.join(tmpHome, 'fake-codex-argv.txt')
    const fakeCmd = path.join(tmpHome, 'fake-codex.cmd')
    fs.writeFileSync(fakeCmd, `@echo off\r\n> "%HANDS_FAKE_ARGV%" echo %*\r\necho fake answer\r\nexit /b 0\r\n`, 'utf8')
    process.env.HANDS_FAKE_ARGV = fakeArgvFile

    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
      webServer: { register() { return () => {} } },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
        return cleanup
      },
      get: () => undefined,
      agent: { session: { id: 'caller', cwd: tmpHome }, async followup() { return { ok: true } } },
    }
    mod.apply(ctx, { codexBin: fakeCmd, skipPermissions: false })
    const result = await tools.get('hands_run').execute(
      { to: 'codex', prompt: 'hello model', model: 'gpt-test', async: false },
      ctx,
    )
    const argvLine = fs.readFileSync(fakeArgvFile, 'utf8').trim()
    assert.match(argvLine, /-m gpt-test/)
    assert.match(argvLine, /hello model/)
    assert.equal(result.status, 'OK', JSON.stringify(result))
    assert.equal(result.modelIgnored, undefined)
    console.log('4) hands_run CLI model 透传 ok')
  } else {
    console.log('4) skip hands_run CLI 透传：仅 Windows 假 .cmd 覆盖')
  }
} finally {
  for (const cleanup of cleanups.splice(0)) cleanup()
  delete process.env.HANDS_FAKE_ARGV
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
