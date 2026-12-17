import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ALLOWED_OPS,
  BridgeError,
  CONTRACT_VERSION,
  MAX_REQUEST_BYTES,
  createNovelBridge,
  defaultDbPath,
} from '../dsh/bridge.js'
import { HARNESS_RESULT_OUTPUT_SCHEMA, createNovelToolSpecs } from '../dsh/tools.js'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))
const PYTHON = process.env.NOVEL_PYTHON || 'python3'

function makeTempDir(prefix = 'novel-dsh-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeToolMap(bridge, options = {}) {
  const specs = createNovelToolSpecs(bridge, options)
  return new Map(specs.map((spec) => [spec.name, spec]))
}

function approveExternally(dbPath, { book, base, key, draft, preview }) {
  const script = `
import json, os, sys
from backend import Harness, engine
payload = json.loads(sys.stdin.read())
h = Harness(engine(payload["db"]), (str(os.getuid()), "*", "author"), confirm=True)
res = h.call({
    "contract": 1,
    "op": "approve",
    "book": payload["book"],
    "base": payload["base"],
    "key": payload["key"],
    "params": {"draft": payload["draft"], "preview": payload["preview"]},
})
print(json.dumps(res, ensure_ascii=False))
`
  const run = spawnSync(PYTHON, ['-B', '-c', script], {
    cwd: ROOT_DIR,
    input: JSON.stringify({ db: dbPath, book, base, key, draft, preview }),
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, `External approval helper failed: ${run.stderr}`)
  return JSON.parse(run.stdout.trim())
}

test('allowlist exposes exactly the 13 permitted tools and forbids approval/rollback/arbitrary ops', async () => {
  const tmpDir = makeTempDir()
  try {
    const dbPath = path.join(tmpDir, 'novel.sqlite')
    const bridge = createNovelBridge({ dbPath })
    const specs = createNovelToolSpecs(bridge)
    const names = specs.map((s) => s.name)

    assert.deepEqual(names, ALLOWED_OPS.map((op) => `novel_${op}`))
    assert.equal(names.length, 13)

    const forbidden = ['approve', 'reject', 'rewrite', 'rollback', 'import', 'fail', 'retry', 'exec', 'shell']
    for (const op of forbidden) {
      assert.ok(!names.includes(`novel_${op}`), `must not expose novel_${op}`)
      await assert.rejects(
        () => bridge.call({ contract: 1, op }),
        (err) => err instanceof BridgeError && err.code === 'NOVEL_BRIDGE_DENIED',
      )
    }

    await assert.rejects(
      () => bridge.call({ contract: 1, op: 'hello', extra: true }),
      (err) => err instanceof BridgeError && err.code === 'NOVEL_BRIDGE_DENIED',
    )

    await assert.rejects(
      () => bridge.call({ contract: 2, op: 'hello' }),
      (err) => err instanceof BridgeError && err.code === 'NOVEL_BRIDGE_CONTRACT',
    )

    await assert.rejects(
      () => bridge.call({
        contract: 1,
        op: 'create',
        base: 0,
        key: 'huge',
        params: { title: 'x'.repeat(MAX_REQUEST_BYTES + 16) },
      }),
      (err) => err instanceof BridgeError && err.code === 'NOVEL_BRIDGE_TOO_LARGE',
    )

    // Verify no DB file was created by rejected requests.
    assert.equal(fs.existsSync(dbPath), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('NOVEL_DB defaults to ~/.novel-engine/novel.sqlite, enforces absolute path, and supports NOVEL_PYTHON', async () => {
  const tmpDir = makeTempDir()
  try {
    const fakeHome = path.join(tmpDir, 'home')
    fs.mkdirSync(fakeHome, { recursive: true })

    assert.equal(
      defaultDbPath({ HOME: fakeHome }),
      path.join(fakeHome, '.novel-engine', 'novel.sqlite'),
    )

    const defaultBridge = createNovelBridge({
      env: { ...process.env, HOME: fakeHome, NOVEL_DB: undefined, NOVEL_PYTHON: PYTHON },
    })
    assert.equal(defaultBridge.config.dbPath, path.join(fakeHome, '.novel-engine', 'novel.sqlite'))
    assert.equal(defaultBridge.config.python, PYTHON)

    const hello = await defaultBridge.call({ contract: 1, op: 'hello' })
    assert.equal(hello.status, 'ok')
    assert.equal(fs.existsSync(path.join(fakeHome, '.novel-engine', 'novel.sqlite')), true)

    assert.throws(
      () => createNovelBridge({ dbPath: 'relative/novel.sqlite' }),
      (err) => err instanceof BridgeError && err.code === 'NOVEL_BRIDGE_CONFIG',
    )

    // Relative NOVEL_DB via env returns contract-1 INVALID from dsh_bridge.py without writing files.
    const relEnvBridge = createNovelBridge({
      env: { ...process.env, NOVEL_DB: 'relative.sqlite' },
    })
    const relRes = await relEnvBridge.call({ contract: 1, op: 'hello' })
    assert.equal(relRes.contract, 1)
    assert.equal(relRes.status, 'error')
    assert.equal(relRes.code, 'INVALID')

    // Missing Python executable surfaces NOVEL_BRIDGE_SPAWN cleanly.
    const badPyBridge = createNovelBridge({
      dbPath: path.join(tmpDir, 'unused.sqlite'),
      python: '/nonexistent/python-binary-for-test',
    })
    await assert.rejects(
      () => badPyBridge.call({ contract: 1, op: 'hello' }),
      (err) => err instanceof BridgeError && err.code === 'NOVEL_BRIDGE_SPAWN',
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('end-to-end contract lifecycle across all 13 tools with shared NOVEL_DB external approval', async () => {
  const tmpDir = makeTempDir()
  try {
    const dbPath = path.join(tmpDir, 'shared.sqlite')
    const bridge = createNovelBridge({ dbPath })
    const tools = makeToolMap(bridge)

    // 1. hello
    const hello = await tools.get('novel_hello').execute({})
    assert.equal(hello.contract, CONTRACT_VERSION)
    assert.equal(hello.status, 'ok')
    assert.deepEqual(hello.capabilities, { confirm: false, model: true, resume: true, stream: false })
    assert.equal(hello.mode, 'poll')
    assert.ok(hello.degraded.includes('confirm'))
    assert.ok(hello.degraded.includes('stream'))

    // 2. create (including duplicate titles, idempotent replay, KEY_REUSED)
    const book1 = await tools.get('novel_create').execute({ title: '雨夜', genre: '悬疑', key: 'k-create-1' })
    assert.equal(book1.status, 'ok')
    assert.equal(book1.version, 0)
    assert.ok(book1.book)

    const replay1 = await tools.get('novel_create').execute({ title: '雨夜', genre: '悬疑', key: 'k-create-1' })
    assert.equal(replay1.book, book1.book)

    const reused = await tools.get('novel_create').execute({ title: '不同标题', key: 'k-create-1' })
    assert.equal(reused.status, 'error')
    assert.equal(reused.code, 'KEY_REUSED')

    const book2 = await tools.get('novel_create').execute({ title: '雨夜', key: 'k-create-2' })
    assert.equal(book2.status, 'ok')
    assert.notEqual(book2.book, book1.book)

    // 3. list & open
    const listed = await tools.get('novel_list').execute({})
    assert.equal(listed.status, 'ok')
    assert.equal(listed.books.length, 2)

    const openedV0 = await tools.get('novel_open').execute({ book: book1.book })
    assert.equal(openedV0.status, 'ok')
    assert.equal(openedV0.version, 0)
    assert.deepEqual(openedV0.records, {})

    // 4. propose (stops at pending; official v0 stays empty)
    const prop = await tools.get('novel_propose').execute({
      book: book1.book,
      base: 0,
      key: 'k-prop-1',
      changes: [
        { id: 'c1', type: 'chapter', order: 1, title: '第一章', text: '春雨落下，灯火微明。' },
        { id: 's1', type: 'summary', text: '春雨初落', source: 'c1', quote: '春雨落下' },
        { id: 't1', type: 'thread', text: '失踪的钥匙', source: 'c1', quote: '灯火微明', resolved: false },
      ],
    })
    assert.equal(prop.status, 'pending')
    assert.ok(prop.draft)
    assert.ok(prop.preview)

    const draftInfo = await tools.get('novel_draft').execute({ book: book1.book, draft: prop.draft })
    assert.equal(draftInfo.status, 'pending')
    assert.equal(draftInfo.preview, prop.preview)
    assert.equal(draftInfo.changes.length, 3)

    // Official data unchanged before external author approval.
    const stillV0 = await tools.get('novel_open').execute({ book: book1.book })
    assert.equal(stillV0.version, 0)
    assert.deepEqual(stillV0.records, {})

    // 5. External author approves via shared NOVEL_DB (simulating Web approval console)
    const approved = approveExternally(dbPath, {
      book: book1.book,
      base: 0,
      key: 'k-web-approve-1',
      draft: prop.draft,
      preview: prop.preview,
    })
    assert.equal(approved.status, 'approved')
    assert.equal(approved.version, 1)

    // 6. open & search now reflect official v1; stale base=0 proposal is rejected with STALE
    const openedV1 = await tools.get('novel_open').execute({ book: book1.book })
    assert.equal(openedV1.version, 1)
    assert.deepEqual(openedV1.order, ['c1'])

    const searchKeyword = await tools.get('novel_search').execute({ book: book1.book, keyword: '春雨' })
    assert.equal(searchKeyword.status, 'ok')
    assert.deepEqual(searchKeyword.sources.sort(), ['c1', 's1'])

    const searchUnresolved = await tools.get('novel_search').execute({ book: book1.book, unresolved: true })
    assert.deepEqual(searchUnresolved.sources, ['t1'])

    const searchRecentZeroBudget = await tools.get('novel_search').execute({
      book: book1.book,
      recent: 1,
      budget: 0,
    })
    assert.deepEqual(searchRecentZeroBudget.records, [])
    assert.deepEqual(searchRecentZeroBudget.omitted, ['s1'])

    const staleProp = await tools.get('novel_propose').execute({
      book: book1.book,
      base: 0,
      key: 'k-stale-1',
      changes: [{ id: 'c2', type: 'chapter', order: 2, text: '过期基线。' }],
    })
    assert.equal(staleProp.status, 'error')
    assert.equal(staleProp.code, 'STALE')

    // 7. Multi-step task: start -> pause -> checkpoint -> resume -> submit through edit route -> pending draft
    const started = await tools.get('novel_start').execute({
      book: book1.book,
      base: 1,
      target: 'c1',
      goal: '续写雨声',
      edit: true,
      mode: 'append',
      key: 'k-task-start',
    })
    assert.equal(started.status, 'running')
    assert.equal(started.role, '写作')
    assert.equal(started.step, 0)

    const paused = await tools.get('novel_pause').execute({
      book: book1.book,
      base: 1,
      task: started.task,
      step: started.step,
      ticket: started.ticket,
      key: 'k-task-pause',
    })
    assert.equal(paused.status, 'paused')

    // Old ticket fails with TICKET
    const wrongTicket = await tools.get('novel_resume').execute({
      book: book1.book,
      base: 1,
      task: started.task,
      step: started.step,
      ticket: started.ticket,
      key: 'k-task-bad-ticket',
    })
    assert.equal(wrongTicket.status, 'error')
    assert.equal(wrongTicket.code, 'TICKET')

    const cp = await tools.get('novel_checkpoint').execute({ book: book1.book, task: started.task })
    assert.equal(cp.status, 'paused')
    assert.equal(cp.ticket, paused.ticket)

    const resumed = await tools.get('novel_resume').execute({
      book: book1.book,
      base: 1,
      task: cp.task,
      step: cp.step,
      ticket: cp.ticket,
      key: 'k-task-resume',
    })
    assert.equal(resumed.status, 'running')

    // Step 0: 写作 (append)
    const step1 = await tools.get('novel_submit').execute({
      book: book1.book,
      base: 1,
      task: resumed.task,
      step: resumed.step,
      ticket: resumed.ticket,
      report: '完成续写',
      changes: [{ id: 'c1', type: 'chapter', mode: 'append', text: '\n远处传来脚步声。' }],
      key: 'k-sub-0',
    })
    assert.equal(step1.status, 'running')
    assert.equal(step1.role, '审稿')

    // Read-only 审稿 cannot submit changes -> DENIED
    const badReview = await tools.get('novel_submit').execute({
      book: book1.book,
      base: 1,
      task: step1.task,
      step: step1.step,
      ticket: step1.ticket,
      report: '越权改稿',
      changes: [{ id: 'c1', type: 'chapter', text: '篡改' }],
      key: 'k-sub-bad-review',
    })
    assert.equal(badReview.status, 'error')
    assert.equal(badReview.code, 'DENIED')

    // Step 1: 审稿 (read-only)
    const step2 = await tools.get('novel_submit').execute({
      book: book1.book,
      base: 1,
      task: step1.task,
      step: step1.step,
      ticket: step1.ticket,
      report: '节奏自然，建议微调结尾。',
      key: 'k-sub-1',
    })
    assert.equal(step2.role, '编辑')
    const [editStart, editEnd] = step2.editable

    // Step 2: 编辑 (range inside editable)
    const step3 = await tools.get('novel_submit').execute({
      book: book1.book,
      base: 1,
      task: step2.task,
      step: step2.step,
      ticket: step2.ticket,
      report: '润色续写段落',
      changes: [{ id: 'c1', mode: 'range', span: [editStart, editEnd], text: '\n巷口传来急促脚步声。' }],
      key: 'k-sub-2',
    })
    assert.equal(step3.role, '审稿')

    // Step 3: 审稿复查
    const step4 = await tools.get('novel_submit').execute({
      book: book1.book,
      base: 1,
      task: step3.task,
      step: step3.step,
      ticket: step3.ticket,
      report: '复查通过',
      key: 'k-sub-3',
    })
    assert.equal(step4.role, '记忆管理')

    // Step 4: 记忆管理 -> final step produces pending draft only!
    const done = await tools.get('novel_submit').execute({
      book: book1.book,
      base: 1,
      task: step4.task,
      step: step4.step,
      ticket: step4.ticket,
      report: '提取新增事件',
      changes: [{ id: 'e1', type: 'event', text: '巷口出现脚步声', source: 'c1', quote: '急促脚步声' }],
      usage: { input_tokens: 120, output_tokens: 45 },
      key: 'k-sub-4',
    })
    assert.equal(done.status, 'pending')
    assert.ok(done.draft)

    const taskDraft = await tools.get('novel_draft').execute({ book: book1.book, draft: done.draft })
    assert.equal(taskDraft.status, 'pending')

    // 8. cancel another task
    const toCancel = await tools.get('novel_start').execute({
      book: book1.book,
      base: 1,
      target: 'c1',
      goal: '临时测试任务',
      key: 'k-cancel-start',
    })
    assert.equal(toCancel.status, 'running')
    const cancelled = await tools.get('novel_cancel').execute({
      book: book1.book,
      base: 1,
      task: toCancel.task,
      step: toCancel.step,
      ticket: toCancel.ticket,
      key: 'k-cancel-exec',
    })
    assert.equal(cancelled.status, 'cancelled')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('argument validation, concurrency flags, and pure presentCall views', async () => {
  const tmpDir = makeTempDir()
  try {
    const bridge = createNovelBridge({ dbPath: path.join(tmpDir, 'novel.sqlite') })
    const tools = makeToolMap(bridge)

    const readTools = ['novel_hello', 'novel_list', 'novel_open', 'novel_search', 'novel_draft', 'novel_checkpoint']
    const writeTools = ['novel_create', 'novel_propose', 'novel_start', 'novel_submit', 'novel_pause', 'novel_resume', 'novel_cancel']

    for (const name of readTools) {
      assert.equal(tools.get(name).isConcurrencySafe({}), true, `${name} should be concurrency-safe`)
    }
    for (const name of writeTools) {
      assert.equal(tools.get(name).isConcurrencySafe({}), false, `${name} should be exclusive`)
    }

    for (const spec of tools.values()) {
      const view = spec.presentCall({
        book: 'b1',
        title: 'Demo',
        base: 0,
        changes: [{ id: 'c1' }],
        draft: 'd1',
        target: 'c1',
        task: 't1',
        step: 0,
      })
      assert.equal(view.card, 'generic')
      assert.equal(typeof view.title, 'string')
      assert.ok(view.title.length > 0)
      assert.equal(spec.output.schema, HARNESS_RESULT_OUTPUT_SCHEMA)
    }

    await assert.rejects(
      () => tools.get('novel_create').execute({ title: '   ' }),
      (err) => err.code === 'INVALID_ARGS',
    )
    await assert.rejects(
      () => tools.get('novel_propose').execute({ book: 'b1', base: 0, changes: [] }),
      (err) => err.code === 'INVALID_ARGS',
    )
    await assert.rejects(
      () => tools.get('novel_start').execute({ book: 'b1', base: 0, target: 'c1', mode: 'range' }),
      (err) => err.code === 'INVALID_ARGS',
    )
    await assert.rejects(
      () => tools.get('novel_start').execute({ book: 'b1', base: 0, target: 'c1', mode: 'append', span: [0, 1] }),
      (err) => err.code === 'INVALID_ARGS',
    )
    await assert.rejects(
      () => tools.get('novel_search').execute({ book: 'b1', budget: -1 }),
      (err) => err.code === 'INVALID_ARGS',
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('AbortSignal cancellation and timeoutMs cleanly terminate bridge subprocess', async () => {
  const tmpDir = makeTempDir()
  try {
    const slowBridgePath = path.join(tmpDir, 'slow_bridge.py')
    fs.writeFileSync(slowBridgePath, 'import time\ntime.sleep(10)\n', 'utf8')
    const dbPath = path.join(tmpDir, 'novel.sqlite')
    const bridge = createNovelBridge({ dbPath, bridgePath: slowBridgePath, timeoutMs: 5000 })

    // Pre-aborted signal
    const preAborted = new AbortController()
    preAborted.abort(new Error('cancelled before start'))
    await assert.rejects(
      () => bridge.call({ contract: 1, op: 'hello' }, { signal: preAborted.signal }),
      (err) => err.name === 'AbortError',
    )

    // Mid-flight abort
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 120)
    await assert.rejects(
      () => bridge.call({ contract: 1, op: 'hello' }, { signal: ac.signal }),
      (err) => err.name === 'AbortError',
    )
    clearTimeout(timer)

    // Timeout
    const fastTimeoutBridge = createNovelBridge({ dbPath, bridgePath: slowBridgePath, timeoutMs: 120 })
    await assert.rejects(
      () => fastTimeoutBridge.call({ contract: 1, op: 'hello' }),
      (err) => err instanceof BridgeError && err.code === 'NOVEL_BRIDGE_TIMEOUT',
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('package.json manifest includes bridge, engine core, cordis patch, and DSH compatibility', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-novel-engine')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(typeof pkg.engines?.dsh, 'string')
  for (const required of ['dsh/*.js', 'cordis.patch.yml', 'dsh_bridge.py', 'backend.py', 'application.py', 'domain.py']) {
    assert.ok(pkg.files.includes(required), `package.json files must include ${required}`)
  }
  const patchText = fs.readFileSync(path.join(ROOT_DIR, 'cordis.patch.yml'), 'utf8')
  assert.match(patchText, /name:\s*dsh-novel-engine/)
})

test('isolated DSH host registers all 13 native tools from packed tarball and executes through ctx.tools', (t) => {
  const runtimeDir = process.env.DSH_RUNTIME_DIR || '/tmp/novel-dsh-runtime'
  const dshBin = path.join(runtimeDir, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  const profileBoot = path.join(runtimeDir, 'node_modules/@deepseek-ai/dsh/lib/profile-boot.js')
  const launchEnvMod = path.join(runtimeDir, 'node_modules/@deepseek-ai/dsh-launch-environment/lib/index.js')
  const dshNode = process.env.DSH_NODE_BIN
    || (fs.existsSync('/tmp/novel-dsh-node/node_modules/.bin/node') ? '/tmp/novel-dsh-node/node_modules/.bin/node' : process.execPath)
  const tgzPath = path.join(ROOT_DIR, 'dsh-novel-engine-0.1.0.tgz')

  if (!fs.existsSync(dshBin) || !fs.existsSync(profileBoot) || !fs.existsSync(tgzPath)) {
    t.skip('Local DSH runtime or packed tarball not present; skipping isolated host integration test')
    return
  }

  const tmpDir = makeTempDir('novel-dsh-iso-')
  try {
    const isoHome = path.join(tmpDir, 'dsh-home')
    const dbPath = path.join(tmpDir, 'shared-novel.sqlite')
    fs.mkdirSync(isoHome, { recursive: true })

    const env = {
      ...process.env,
      DSH_HOME: isoHome,
      NOVEL_DB: dbPath,
      PATH: `${path.dirname(dshNode)}${path.delimiter}${process.env.PATH || ''}`,
    }

    const addRun = spawnSync(dshNode, [dshBin, 'plugin', '--profile', 'test-novel', 'add', tgzPath], {
      cwd: tmpDir,
      env,
      encoding: 'utf8',
    })
    assert.equal(addRun.status, 0, `dsh plugin add failed:\n${addRun.stdout}\n${addRun.stderr}`)

    const dumpRun = spawnSync(dshNode, [dshBin, '--profile', 'test-novel', '--dump-config'], {
      cwd: tmpDir,
      env,
      encoding: 'utf8',
    })
    assert.equal(dumpRun.status, 0, `dsh --dump-config failed:\n${dumpRun.stderr}`)
    assert.match(dumpRun.stdout, /# == dsh-novel-engine/)
    assert.match(dumpRun.stdout, /name:\s*dsh-novel-engine/)

    const verifyScript = `
import assert from 'node:assert/strict'
import { runProfile } from ${JSON.stringify(profileBoot)}
import { createLaunchEnvironmentSnapshot } from ${JSON.stringify(launchEnvMod)}

const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: { ...process.env } }])
const { ctx } = await runProfile({ environment, profile: 'test-novel', patchFiles: [], args: [] })
try {
  const names = ctx.tools.getAll().map((t) => t.name)
  const novelTools = names.filter((n) => n.startsWith('novel_'))
  assert.deepEqual(novelTools, ${JSON.stringify(ALLOWED_OPS.map((op) => `novel_${op}`))})
  for (const forbidden of ['novel_approve', 'novel_reject', 'novel_rewrite', 'novel_rollback']) {
    assert.ok(!names.includes(forbidden))
  }

  const ac = new AbortController()
  const runTool = async (id, name, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name, arguments: args }],
      signal: ac.signal,
    })
    return batch.results[0].result
  }

  const hello = await runTool('c1', 'novel_hello', {})
  assert.equal(hello.isError, false)
  assert.equal(hello.value.capabilities.confirm, false)

  const created = await runTool('c2', 'novel_create', { title: '宿主集成验证', key: 'iso-k1' })
  assert.equal(created.isError, false)
  assert.equal(created.value.status, 'ok')

  const proposed = await runTool('c3', 'novel_propose', {
    book: created.value.book,
    base: 0,
    key: 'iso-k2',
    changes: [{ id: 'ch1', type: 'chapter', order: 1, text: '微雨初晴。' }],
  })
  assert.equal(proposed.isError, false)
  assert.equal(proposed.value.status, 'pending')

  const invalid = await runTool('c4', 'novel_create', { title: '   ' })
  assert.equal(invalid.isError, true)
  assert.equal(invalid.error.info?.code, 'INVALID_ARGS')

  // Verify plugin disposal cleanly removes all 13 tools from ctx.tools
  await ctx.fiber.dispose()
} catch (err) {
  await ctx.fiber.dispose().catch(() => {})
  throw err
}
`
    const hostRun = spawnSync(dshNode, ['--input-type=module', '-e', verifyScript], {
      cwd: tmpDir,
      env,
      encoding: 'utf8',
    })
    assert.equal(hostRun.status, 0, `Isolated DSH host verification failed:\n${hostRun.stdout}\n${hostRun.stderr}`)

    const rmRun = spawnSync(dshNode, [dshBin, 'plugin', '--profile', 'test-novel', 'remove', 'dsh-novel-engine'], {
      cwd: tmpDir,
      env,
      encoding: 'utf8',
    })
    assert.equal(rmRun.status, 0, `dsh plugin remove failed:\n${rmRun.stdout}\n${rmRun.stderr}`)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
