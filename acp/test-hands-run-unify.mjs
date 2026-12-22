// hands_run 统一参数层回归：五家的 write/readOnly/model 映射、互斥校验、旧 *_run 兼容。
// 运行：node acp/test-hands-run-unify.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoIndex = pathToFileURL(fileURLToPath(new URL('../index.js', import.meta.url))).href
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hands-unify-'))
const argvDir = path.join(tmpHome, 'argv')
const binDir = path.join(tmpHome, 'bin')
fs.mkdirSync(argvDir, { recursive: true })
fs.mkdirSync(binDir, { recursive: true })
process.env.USERPROFILE = tmpHome
process.env.HOME = tmpHome
process.env.HANDS_ARGV_DIR = argvDir
process.env.GEMINI_API_KEY = 'test-key'

function fakeBin(hand) {
  const file = path.join(binDir, `fake-${hand}.cmd`)
  fs.writeFileSync(
    file,
    `@echo off\r\n> "%HANDS_ARGV_DIR%\\${hand}.txt" echo %*\r\necho fake-${hand}-answer\r\nexit /b 0\r\n`,
    'utf8',
  )
  return file
}

function argvOf(hand) {
  return fs.readFileSync(path.join(argvDir, `${hand}.txt`), 'utf8').trim()
}

const mod = await import(repoIndex)
const cleanups = []

try {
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
    agent: {
      session: { id: 'caller', cwd: tmpHome },
      async followup() { return { ok: true } },
    },
  }

  mod.apply(ctx, {
    agyBin: fakeBin('agy'),
    codexBin: fakeBin('codex'),
    claudeBin: fakeBin('claude'),
    opencodeBin: fakeBin('opencode'),
    geminiBin: fakeBin('gemini'),
    skipPermissions: false,
  })
  const hands = tools.get('hands_run')
  assert.ok(hands, '注册了 hands_run')
  assert.ok(hands.parameters.properties.readOnly, 'hands_run schema 有 readOnly')

  // ── 1) write:true：五家映射 + 默认 model ────────────────────────────────
  {
    const opencode = await hands.execute({ to: 'opencode', prompt: 'p-opencode', write: true, async: false }, ctx)
    assert.equal(opencode.status, 'OK', JSON.stringify(opencode))
    assert.match(argvOf('opencode'), /--auto/)
    assert.match(argvOf('opencode'), /--model opencode-go\/deepseek-v4\.1-flash/)
    assert.deepEqual(opencode.effective, {
      hand: 'opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      write: true,
      readOnly: false,
      provider: '',
    })
    assert.deepEqual(opencode.ignoredOptions, [])

    const agy = await hands.execute({ to: 'agy', prompt: 'p-agy', write: true, async: false }, ctx)
    assert.equal(agy.status, 'OK', JSON.stringify(agy))
    assert.match(argvOf('agy'), /--mode accept-edits/)
    assert.doesNotMatch(argvOf('agy'), /--dangerously-skip-permissions/)
    assert.match(argvOf('agy'), /--model gemini-4-hydrogen-medium/)
    assert.deepEqual(agy.effective, {
      hand: 'agy',
      model: 'gemini-4-hydrogen-medium',
      write: true,
      readOnly: false,
      provider: 'official',
    })

    const claude = await hands.execute(
      { to: 'claude', prompt: 'p-claude', write: true, provider: 'znbcode', agentMode: true, async: false },
      ctx,
    )
    assert.equal(claude.status, 'OK', JSON.stringify(claude))
    assert.match(argvOf('claude'), /--permission-mode acceptEdits/)
    assert.match(argvOf('claude'), /--model sonnet/)
    assert.deepEqual(claude.effective, {
      hand: 'claude',
      model: 'sonnet',
      write: true,
      readOnly: false,
      provider: '',
    })
    assert.deepEqual(claude.ignoredOptions, ['provider', 'agentMode'])

    const codex = await hands.execute({ to: 'codex', prompt: 'p-codex', write: true, async: false }, ctx)
    assert.equal(codex.status, 'OK', JSON.stringify(codex))
    assert.match(argvOf('codex'), /-s workspace-write/)
    assert.doesNotMatch(argvOf('codex'), /-m/)
    assert.deepEqual(codex.effective, {
      hand: 'codex',
      model: '',
      write: true,
      readOnly: false,
      provider: '',
    })

    await assert.rejects(
      () => hands.execute({ to: 'gemini', prompt: 'p-gemini', write: true }, ctx),
      /gemini.*不支持读写文件/,
      'gemini write:true 明确报错，不静默降级',
    )
    console.log('1) write:true 五家映射/默认 model/gemini 拒绝 ok')
  }

  // ── 2) readOnly:true：落到各自只读形态 ─────────────────────────────────
  {
    const opencode = await hands.execute({ to: 'opencode', prompt: 'r-opencode', readOnly: true, async: false }, ctx)
    assert.equal(opencode.status, 'OK', JSON.stringify(opencode))
    assert.doesNotMatch(argvOf('opencode'), /--auto/)
    assert.equal(opencode.effective.readOnly, true)
    assert.equal(opencode.effective.write, false)

    const agy = await hands.execute({ to: 'agy', prompt: 'r-agy', readOnly: true, async: false }, ctx)
    assert.equal(agy.status, 'OK', JSON.stringify(agy))
    assert.match(argvOf('agy'), /--mode plan/)
    assert.doesNotMatch(argvOf('agy'), /--dangerously-skip-permissions/)
    assert.equal(agy.effective.readOnly, true)

    const claude = await hands.execute({ to: 'claude', prompt: 'r-claude', readOnly: true, async: false }, ctx)
    assert.equal(claude.status, 'OK', JSON.stringify(claude))
    assert.match(argvOf('claude'), /--permission-mode plan/)

    const codex = await hands.execute({ to: 'codex', prompt: 'r-codex', readOnly: true, async: false }, ctx)
    assert.equal(codex.status, 'OK', JSON.stringify(codex))
    assert.match(argvOf('codex'), /-s read-only/)

    const gemini = await hands.execute({ to: 'gemini', prompt: 'r-gemini', readOnly: true }, ctx)
    assert.equal(gemini.status, 'OK', JSON.stringify(gemini))
    assert.equal(gemini.effective.model, '')
    assert.equal(gemini.effective.readOnly, true)
    console.log('2) readOnly:true 四家只读形态 + gemini 无 model ok')
  }

  // ── 3) write + readOnly 互斥 ────────────────────────────────────────────
  {
    await assert.rejects(
      () => hands.execute({ to: 'opencode', prompt: 'both', write: true, readOnly: true }, ctx),
      /write 与 readOnly 不能同时为 true/,
    )
    console.log('3) write/readOnly 互斥报错 ok')
  }

  // ── 4) 旧式直接调 opencode_run({auto:true}) 不受影响 ─────────────────────
  {
    const legacy = await tools.get('opencode_run').execute({ prompt: 'legacy', auto: true, async: false }, ctx)
    assert.equal(legacy.status, 'OK', JSON.stringify(legacy))
    assert.match(argvOf('opencode'), /--auto/)
    console.log('4) 旧式 opencode_run({auto:true}) ok')
  }
} finally {
  for (const cleanup of cleanups.splice(0)) cleanup()
  delete process.env.HANDS_ARGV_DIR
  delete process.env.GEMINI_API_KEY
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
