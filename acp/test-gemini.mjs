// gemini 第五只手：参数/key/错误分类、write 拒绝、dry-run，以及默认 skip 的真调用。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoIndex = fileURLToPath(new URL('../index.js', import.meta.url))
const realHome = os.homedir()
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hands-gemini-home-'))
const realKeyFile = path.join(realHome, '.dsh', 'secrets', 'gemini-key.txt')
const geminiBin = String(process.env.GEMINI_API_BIN || path.join(realHome, '.dsh', 'bin', 'gemini-api.exe'))

// 隔离 HOME，避免工具测试往真实 ~/.dsh 写日志。
process.env.USERPROFILE = tmpHome
process.env.HOME = tmpHome
const mod = await import(pathToFileURL(repoIndex).href)

try {
  // ── 1) 参数拼装 ──────────────────────────────────────────────────────────
  assert.deepEqual(mod.buildGeminiArgs('hello'), ['generate', 'hello', '--agent-mode'])
  assert.deepEqual(
    mod.buildGeminiArgs('hello', { model: 'gemini-4-hydrogen', agentMode: true }),
    ['generate', 'hello', '--agent-mode', '--model', 'gemini-4-hydrogen'],
  )
  assert.deepEqual(mod.buildGeminiArgs('hello', { agentMode: false }), ['generate', 'hello'])
  assert.deepEqual(
    mod.buildGeminiArgs('hello', { model: 'm', agentMode: false, dryRun: true }),
    ['generate', 'hello', '--model', 'm', '--dry-run'],
  )
  console.log('1) gemini 参数拼装 ok')

  // ── 2) key 优先级与裁剪 ──────────────────────────────────────────────────
  {
    const file = path.join(tmpHome, 'key.txt')
    fs.writeFileSync(file, '  file-key\r\n')
    let fileReads = 0
    const fromEnv = mod.resolveGeminiApiKey({
      env: { GEMINI_API_KEY: '  env-key\r\n' },
      file,
      readFile() { fileReads += 1; return 'file-key' },
    })
    assert.deepEqual(fromEnv, { key: 'env-key', source: 'env', error: '' })
    assert.equal(fileReads, 0, '环境变量优先时不应读文件')

    const fromFile = mod.resolveGeminiApiKey({ env: {}, file })
    assert.deepEqual(fromFile, { key: 'file-key', source: 'file', error: '' })

    const missing = mod.resolveGeminiApiKey({ env: {}, file: path.join(tmpHome, 'missing.txt') })
    assert.equal(missing.key, '')
    assert.match(missing.error, /GEMINI_API_KEY/)
    assert.match(missing.error, /missing\.txt/)

    fs.writeFileSync(file, '\r\n')
    const empty = mod.resolveGeminiApiKey({ env: {}, file })
    assert.equal(empty.key, '')
    assert.match(empty.error, /为空/)

    const env = mod.geminiChildEnv({ PATH: 'x', GEMINI_API_KEY: 'old' }, 'new-key')
    assert.equal(env.GEMINI_API_KEY, 'new-key')
    assert.equal(env.PATH, 'x')
    console.log('2) gemini key 优先级 ok')
  }

  // ── 3) 脱敏与错误分类 ────────────────────────────────────────────────────
  {
    const secret = 'SECRET-KEY-123'
    const missing = mod.geminiFailureMessage(
      { code: -1, stderr: 'spawn gemini-api ENOENT' },
      { bin: 'C:/x/gemini-api.exe', key: secret },
    )
    assert.match(missing, /找不到 gemini-api/)
    assert.match(missing, /gemini-api\.exe/)
    const timeout = mod.geminiFailureMessage(
      { code: null, timedOut: true, stderr: `token ${secret}` },
      { timeoutSec: 7, key: secret },
    )
    assert.match(timeout, /超时（7s）/)
    assert.match(timeout, /\[REDACTED\]/)
    assert.ok(!timeout.includes(secret))
    const failed = mod.geminiFailureMessage(
      { code: 2, stderr: `bad ${secret}` },
      { key: secret },
    )
    assert.match(failed, /退出码 2/)
    assert.match(failed, /\[REDACTED\]/)
    assert.ok(!failed.includes(secret))
    assert.equal(mod.geminiFailureMessage({ code: 0, stderr: '' }), '')
    console.log('3) gemini 错误分类/脱敏 ok')
  }

  // ── 4) apply：schema、write/session 拒绝 ─────────────────────────────────
  {
    const tools = new Map()
    const cleanups = []
    let handler = null
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
      webServer: { register(options) { if (options?.path === '/dsh-hands') handler = options.handler; return () => {} } },
      effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return cleanup },
      get: () => undefined,
      agent: { session: { id: 'caller', cwd: tmpHome }, async followup() { return { ok: true } } },
    }
    mod.apply(ctx, { geminiBin })
    const gemini = tools.get('gemini_run')
    assert.ok(gemini, '注册了 gemini_run')
    assert.ok(gemini.parameters.properties.agentMode, 'schema 有 agentMode')
    const req = { url: '/dsh-hands/agents', method: 'GET', on() {} }
    const res = { status: 0, body: '', headersSent: false, writableEnded: false, writeHead(status) { this.status = status }, end(value) { this.body = String(value ?? '') } }
    await handler(req, res)
    const agents = JSON.parse(res.body).agents
    const geminiAgent = agents.find((row) => row.hand === 'gemini')
    assert.ok(geminiAgent, '/agents 面板包含 gemini')
    assert.equal(geminiAgent.bin, geminiBin)
    await assert.rejects(() => gemini.execute({ prompt: 'x', write: true }, ctx), /不支持读写文件/)
    await assert.rejects(() => gemini.execute({ prompt: 'x', session: 's' }, ctx), /不支持 session/)
    const hands = tools.get('hands_run')
    assert.deepEqual(hands.parameters.properties.to.enum, ['agy', 'codex', 'claude', 'opencode', 'gemini'])
    assert.ok(hands.parameters.properties.agentMode, 'hands_run 暴露 gemini agentMode')
    await assert.rejects(
      () => hands.execute({ to: 'gemini', prompt: 'x', write: true }, ctx),
      /不支持读写文件/,
    )
    const savedKey = process.env.GEMINI_API_KEY
    delete process.env.GEMINI_API_KEY
    try {
      const noKey = await gemini.execute({ prompt: 'x' }, ctx)
      assert.equal(noKey.status, 'ERROR')
      assert.match(noKey.response, /GEMINI_API_KEY/)
      assert.match(noKey.response, /gemini-key\.txt/)
      assert.equal(noKey.keySource, undefined)
    } finally {
      if (savedKey === undefined) delete process.env.GEMINI_API_KEY
      else process.env.GEMINI_API_KEY = savedKey
    }
    for (const cleanup of cleanups) cleanup()
    console.log('4) gemini 工具注册、write/session 拒绝、缺 key 错误 ok')
  }

  // ── 5) 真实 --dry-run（不联网、不花钱） ──────────────────────────────────
  if (!fs.existsSync(geminiBin)) {
    console.log(`skip dry-run: 找不到 ${geminiBin}`)
  } else {
    const argv = mod.buildGeminiArgs('只回复两个字：通了', {
      model: 'gemini-4-hydrogen',
      agentMode: true,
      dryRun: true,
    })
    const dry = await mod.runProcess(geminiBin, argv, { timeoutSec: 30, env: { ...process.env, GEMINI_API_KEY: '' } })
    assert.equal(dry.code, 0, dry.stderr || dry.stdout)
    const preview = JSON.parse(dry.stdout)
    assert.equal(preview.dry_run, true)
    assert.equal(preview.request.body.input, '只回复两个字：通了')
    assert.equal(preview.request.body.model, 'gemini-4-hydrogen')
    assert.equal(preview.request.body.stream, true)
    console.log('5) gemini --dry-run ok')
  }

  // ── 6) 真调用：默认 skip，GEMINI_LIVE=1 才跑 ────────────────────────────
  if (process.env.GEMINI_LIVE !== '1') {
    console.log('skip live: 设置 GEMINI_LIVE=1 才跑真实 Gemini 调用（会花钱）')
  } else {
    assert.ok(fs.existsSync(geminiBin), `找不到 gemini-api：${geminiBin}`)
    const envKey = String(process.env.GEMINI_API_KEY || '').trim()
    const fileKey = fs.existsSync(realKeyFile) ? fs.readFileSync(realKeyFile, 'utf8').trim() : ''
    const key = envKey || fileKey
    assert.ok(key, `GEMINI_LIVE=1 但找不到 key：${realKeyFile}`)
    const childHome = path.join(tmpHome, 'live')
    fs.mkdirSync(path.join(childHome, '.dsh'), { recursive: true })
    const childFile = path.join(tmpHome, 'live-child.mjs')
    fs.writeFileSync(childFile, `
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const { apply } = await import(${JSON.stringify(pathToFileURL(repoIndex).href)})
const tools = new Map()
const cleanups = []
const ctx = {
  tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
  webServer: { register() { return () => {} } },
  effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return cleanup },
  get: () => undefined,
  agent: { session: { id: 'caller', cwd: ${JSON.stringify(childHome)} }, async followup() { return { ok: true } } },
}
apply(ctx, { geminiBin: ${JSON.stringify(geminiBin)} })
const value = await tools.get('gemini_run').execute({ prompt: '只回复两个字：通了', timeoutSec: 60 }, ctx)
for (const cleanup of cleanups) cleanup()
fs.writeFileSync(${JSON.stringify(path.join(tmpHome, 'live-result.json'))}, JSON.stringify(value))
`)
    const child = spawn(process.execPath, [childFile], {
      env: {
        ...process.env,
        USERPROFILE: childHome,
        HOME: childHome,
        GEMINI_API_KEY: key,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const code = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(code, 0, stderr || stdout)
    const result = JSON.parse(fs.readFileSync(path.join(tmpHome, 'live-result.json'), 'utf8'))
    assert.equal(result.status, 'OK', JSON.stringify(result))
    assert.match(result.response, /通了/)
    assert.equal(result.keySource, 'env')
    console.log('6) gemini 真调用 ok')
  }
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
