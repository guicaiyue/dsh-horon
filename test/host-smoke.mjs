// Smoke test for the dsh-horon host half, no dsh needed: a fake cordis context drives apply()
// and the settings endpoints, so a wiring change that would only fail inside a live session
// fails here first.
//
//   node test/host-smoke.mjs
//
// Covers: both import paths, the registered hooks and route, the guard chain's fail-open
// behaviour (counted, not thrown), the degraded banner, the /status payload, and — when this
// machine has a Horon service on 8710 — the healthy path (nothing denied, nothing failed).
import assert from 'node:assert'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const LIVE = 'http://127.0.0.1:8710'

// Every apply() seeds the bundled tag plugins, so it must be pointed at a throwaway dataDir:
// a smoke run may not write into the real ~/.horon.
const SEED_DATA_DIR = await mkdtemp(path.join(os.tmpdir(), 'horon-smoke-'))
const SEEDED = { dataDir: SEED_DATA_DIR }

function makeCtx() {
  const handlers = new Map() // event -> [fn]
  const routes = []
  const sections = []
  const ctx = {
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    tools: { register: (def) => assert.equal(def.name, 'horon') },
    systemPrompt: {
      section: (section) => {
        assert.ok(section.name)
        sections.push(section)
      },
    },
    skills: { registerProvider: () => {} },
    webServer: { register: (route) => routes.push(route) },
    connection: { requestRejection: () => undefined },
    effect: (run) => {
      const stop = run()
      return () => stop?.()
    },
    inject: (_deps, run) => run(ctx),
    get: () => undefined,
    on: (event, fn) => {
      handlers.set(event, [...(handlers.get(event) ?? []), fn])
    },
    fiber: { entry: { options: { id: 'dsh-horon' } } },
  }
  return { ctx, handlers, routes, sections }
}

// A headless-shaped context: no webServer, no connection, no skills, no fiber — that is what the
// `headless` profile mounts (agent-autoloop drives dsh this way), and apply() has to survive it.
function makeHeadlessCtx() {
  const handlers = new Map()
  const registered = []
  const asks = []
  const ctx = {
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    tools: { register: (def) => registered.push(def.name) },
    systemPrompt: { section: (section) => registered.push('prompt:' + section.name) },
    effect: (run) => {
      const stop = run()
      return () => stop?.()
    },
    // cordis only runs an inject() callback when every dependency exists; this context provides
    // tools and systemPrompt (dsh-base does) but not webServer / connection / skills.
    inject: (deps, run) => {
      asks.push(deps.join('+'))
      const available = new Set(['tools', 'systemPrompt'])
      if (!deps.every((dep) => available.has(dep))) return
      run(ctx)
    },
    get: () => undefined,
    on: (event, fn) => {
      handlers.set(event, [...(handlers.get(event) ?? []), fn])
    },
  }
  return { ctx, handlers, registered, asks }
}

function fakeRes() {
  return {
    headersSent: false,
    statusCode: 0,
    writeHead(status) {
      this.statusCode = status
      this.headersSent = true
    },
    end(body) {
      this.body = body
    },
    destroy() {},
    pipe() {},
  }
}

async function status(routes) {
  const res = fakeRes()
  // dsh 0.3 起准入在 WebServer 层完成，handler 的第三个参数是准入 Peer；这里模拟“已准入”。
  const peer = { id: 'peer-smoke' }
  await routes[0].handler({ method: 'GET', url: '/dsh-horon/_dsh/status', headers: {}, on() {} }, res, peer)
  assert.equal(res.statusCode, 200, `status answered ${res.statusCode}: ${res.body}`)
  return JSON.parse(res.body)
}

const mod = await import('../index.js')
assert.equal(mod.name, 'dsh-horon')

// ---- 1. wiring ------------------------------------------------------------------------------
const dead = makeCtx()
// url mode pointed at a closed port: nothing is spawned, and every gateway call fails.
mod.apply(dead.ctx, { mode: 'url', url: 'http://127.0.0.1:9', ...SEEDED })
assert.equal(dead.handlers.get('tools/pre-execute')?.length, 1, 'the guard hook is registered')
assert.equal(dead.handlers.get('agent/pre-step')?.length, 1, 'the prompt hook is registered')
assert.equal(dead.routes.length, 1, 'the console route is registered')
assert.equal(dead.routes[0].path, '/dsh-horon')

// ---- 2. fail-open, and it is counted --------------------------------------------------------
const preExecute = dead.handlers.get('tools/pre-execute')[0]
let nextCalled = 0
const decision = await preExecute(
  { name: 'pwsh', arguments: {}, agent: { id: 'smoke-dead' } },
  async () => {
    nextCalled++
    return { kind: 'allow' }
  },
)
assert.deepEqual(decision, { kind: 'allow' }, 'a dead gateway must not block the tool')
assert.equal(nextCalled, 1, 'next() still runs')

const deadStatus = await status(dead.routes)
assert.equal(deadStatus.mode, 'url')
assert.equal(deadStatus.hooks.enabled, true)
assert.equal(deadStatus.hooks.calls, 1, JSON.stringify(deadStatus.hooks))
assert.equal(deadStatus.hooks.failed, 1, JSON.stringify(deadStatus.hooks))
assert.equal(deadStatus.hooks.degraded, true)
assert.match(String(deadStatus.hooks.lastError), /PreToolUse/)

// ---- 3. the degraded session is told once ---------------------------------------------------
const preStep = dead.handlers.get('agent/pre-step')[0]
const step = await preStep(
  { agent: { id: 'smoke-dead' }, messages: [] },
  async () => ({
    kind: 'enter',
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
  }),
)
const banners = (step.messages ?? []).map((m) => m.content?.[0]?.text ?? '')
assert.ok(banners.some((text) => text.includes('拦截链未生效')), JSON.stringify(banners))

// ---- 4. healthy path (needs a Horon service on this machine) ---------------------------------
// Opt-in: the live path calls the real gateway, which creates a Horon session and audit rows.
// Off by default so a routine `node test/host-smoke.mjs` never writes memory; release checks run
// with HORON_SMOKE_LIVE=1.
const LIVE_OPT_IN = process.env.HORON_SMOKE_LIVE === '1'
const serving = LIVE_OPT_IN && await fetch(`${LIVE}/api/sessions`, { signal: AbortSignal.timeout(1200) })
  .then((response) => response.ok)
  .catch(() => false)
if (!serving) {
  console.log(`skip: live path off (set HORON_SMOKE_LIVE=1 to exercise ${LIVE})`)
} else {
  const live = makeCtx()
  mod.apply(live.ctx, { mode: 'url', url: LIVE, ...SEEDED })
  const liveDecision = await live.handlers.get('tools/pre-execute')[0](
    { name: 'pwsh', arguments: { command: 'echo hi' }, agent: { id: 'smoke-live' } },
    async () => ({ kind: 'allow' }),
  )
  assert.deepEqual(liveDecision, { kind: 'allow' }, 'a healthy gateway passes the call through')
  const liveStatus = await status(live.routes)
  assert.equal(liveStatus.hooks.failed, 0, JSON.stringify(liveStatus.hooks))
  assert.ok(liveStatus.hooks.calls >= 1, JSON.stringify(liveStatus.hooks))
  console.log('healthy service:', JSON.stringify(liveStatus.hooks))
}

// ---- 5. recall nudge: fires once per turn, and only when nothing was looked up ----------------
// `Stop` is called on every turn, steered or not: Horon's `end_turn` lives in the Stop handler, so
// skipping the call (as the nudge used to) leaves turn-scoped sensors lit. Each case below also
// proves the gateway saw the Stop before anything was steered.
const gatewayCalls = async (routes) => (await status(routes)).hooks.calls

// A turn whose prompt reads like a recall question, with no retrieval call, gets steered once.
{
  const nudge = makeCtx()
  mod.apply(nudge.ctx, { mode: 'url', url: 'http://127.0.0.1:9', ...SEEDED })
  const preStepN = nudge.handlers.get('agent/pre-step')[0]
  const stopN = nudge.handlers.get('agent/turn-stopping')[0]
  const steered = []
  const agent = { id: 'smoke-nudge', steer: (m) => steered.push(m), session: { header: {} } }

  await preStepN({ agent, messages: [] }, async () => ({
    kind: 'enter',
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '本机的截图快捷键是怎么配的' }] }],
  }))
  const beforeNudge = await gatewayCalls(nudge.routes)
  await stopN({ agent, signal: undefined })
  assert.equal(steered.length, 1, 'one nudge for a recall-shaped prompt that did not search')
  const nudgeText = String(steered[0].content?.[0]?.text ?? steered[0])
  assert.ok(nudgeText.includes('查'), 'the nudge says to search')
  assert.ok(nudgeText.includes('原样重发'), 'the nudge says to resend an earlier receipt verbatim')
  assert.ok(
    (await gatewayCalls(nudge.routes)) > beforeNudge,
    'Stop reached the gateway, not just the steer',
  )

  // A second Stop in the same turn must not steer again, and still talks to the gateway.
  const beforeSecond = await gatewayCalls(nudge.routes)
  await stopN({ agent, signal: undefined })
  assert.equal(steered.length, 1, 'the nudge is once per turn')
  assert.ok((await gatewayCalls(nudge.routes)) > beforeSecond, 'the second Stop still reached the gateway')
}

// A turn that did search gets no nudge — through the `horon` tool, or through a shell command that
// drives the CLI (most Horon reads on a host go through bash/pwsh, not through the tool).
for (const call of [
  { name: 'horon', arguments: { args: ['search_keyword', '截图'] } },
  { name: 'bash', arguments: { command: 'docker exec horon python /app/frontend/cli.py read_concept 12' } },
]) {
  const quiet = makeCtx()
  mod.apply(quiet.ctx, { mode: 'url', url: 'http://127.0.0.1:9', ...SEEDED })
  const preStepQ = quiet.handlers.get('agent/pre-step')[0]
  const preExecQ = quiet.handlers.get('tools/pre-execute')[0]
  const stopQ = quiet.handlers.get('agent/turn-stopping')[0]
  const steered = []
  const agent = { id: `smoke-quiet-${call.name}`, steer: (m) => steered.push(m), session: { header: {} } }

  await preStepQ({ agent, messages: [] }, async () => ({
    kind: 'enter',
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '本机的截图快捷键是怎么配的' }] }],
  }))
  await preExecQ({ ...call, agent }, async () => ({ kind: 'allow' }))
  await stopQ({ agent, signal: undefined })
  assert.equal(steered.length, 0, `a turn that already looked it up is not nudged (${call.name})`)
}

// A fenced block in the last assistant message means the model already wrote what it hands over —
// a report, a diff, an agent-autoloop receipt. Steering would bury it under a second final message,
// so Stop leaves the turn alone (and still calls the gateway).
{
  const receipt = makeCtx()
  mod.apply(receipt.ctx, { mode: 'url', url: 'http://127.0.0.1:9', ...SEEDED })
  const preStepR = receipt.handlers.get('agent/pre-step')[0]
  const sessionEvent = receipt.handlers.get('session/event')[0]
  const stopR = receipt.handlers.get('agent/turn-stopping')[0]
  const steered = []
  const agent = { id: 'smoke-receipt', steer: (m) => steered.push(m), session: { header: {} } }

  await preStepR({ agent, messages: [] }, async () => ({
    kind: 'enter',
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '本机的截图快捷键是怎么配的' }] }],
  }))
  sessionEvent({ id: 'smoke-receipt' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '写完了，回执如下。\n```\nstatus: ok\nevents: 1\n```' }] } },
  })
  const beforeReceipt = await gatewayCalls(receipt.routes)
  await stopR({ agent, signal: undefined })
  assert.equal(steered.length, 0, 'a last message with a fenced block is not nudged')
  assert.ok((await gatewayCalls(receipt.routes)) > beforeReceipt, 'Stop was still called')
}

// A deliverable handed over with `present` this turn: the second message would read as a revision.
{
  const handed = makeCtx()
  mod.apply(handed.ctx, { mode: 'url', url: 'http://127.0.0.1:9', ...SEEDED })
  const preStepH = handed.handlers.get('agent/pre-step')[0]
  const preExecH = handed.handlers.get('tools/pre-execute')[0]
  const stopH = handed.handlers.get('agent/turn-stopping')[0]
  const steered = []
  const agent = { id: 'smoke-present', steer: (m) => steered.push(m), session: { header: {} } }

  await preStepH({ agent, messages: [] }, async () => ({
    kind: 'enter',
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '本机的截图快捷键是怎么配的' }] }],
  }))
  await preExecH({ name: 'present', arguments: { files: [{ path: 'report.md' }] }, agent }, async () => ({ kind: 'allow' }))
  const beforePresent = await gatewayCalls(handed.routes)
  await stopH({ agent, signal: undefined })
  assert.equal(steered.length, 0, 'a turn that presented a deliverable is not nudged')
  assert.ok((await gatewayCalls(handed.routes)) > beforePresent, 'Stop was still called')
}

// ---- 5b. policy text and the suggestion block: the three static contracts --------------------
// S1: the key names are the ones dsh's file tools actually take (dsh-tool-fs/src/edit.ts).
// S2: with hooks on, the boot nodes already arrived, so the policy must not ask for `login`;
//     with hooks off nothing was injected and that sentence has to stay.
// S6: only the `↳ When:` lines go — the block header and the `#N [id]` rows stay, because
//     `place`/`cut` address nodes by that rank and id.
{
  const policyText = async (config) => {
    const c = makeCtx()
    mod.apply(c.ctx, { mode: 'url', url: 'http://127.0.0.1:9', ...SEEDED, ...config })
    const section = c.sections.find((s) => s.name === 'horon:memory-policy')
    assert.ok(section, 'the policy section is mounted')
    return section.text({ agent: { session: { header: {} } } })
  }

  const hooked = await policyText({})
  assert.ok(hooked.includes('old_string') && hooked.includes('new_string'), 'edit takes old_string/new_string')
  assert.ok(hooked.includes('`file_path`'), 'read/write take file_path')
  assert.ok(!/`edit` 是 `path`/.test(hooked), 'the path/old/new wording is gone')
  assert.ok(hooked.includes('已由宿主注入'), 'with hooks on the policy says the boot nodes arrived')
  assert.ok(!hooked.includes('会话开始时先运行 login'), 'the manual login sentence is replaced')

  const byHand = await policyText({ hooks: false })
  assert.ok(byHand.includes('会话开始时先运行 login'), 'with hooks off the policy still asks for a login')
  assert.ok(!byHand.includes('已由宿主注入'), 'hooks off injected nothing, so nothing may say it did')

  const { stripSuggestionWhen } = await import('../harness.js')
  const block = [
    '[ YOU MAY ALSO NEED ] (move: place <id> --in 2 --at <rank> | remove: cut <id...> --from 2)',
    '  #1 [21] 在无 DRAM 的 NVMe 上大量顺序读取前先小批量拷关键文件',
    '    ↳ When: 当要在 DRAM-less NVMe 上跑 du/find/rg 遍历或整盘克隆时',
    '  #2 [3] 改 NextKDE 前先分清部署树与用户数据',
    '    ↳ When: 要改 NextKDE 的外观、配置或服务时',
    '',
  ].join('\n')
  const stripped = stripSuggestionWhen(block)
  assert.ok(!stripped.includes('↳ When:'), 'every When line is gone: ' + JSON.stringify(stripped))
  assert.ok(stripped.includes('[ YOU MAY ALSO NEED ]'), 'the block header stays (it names place/cut)')
  assert.ok(stripped.includes('#1 [21]') && stripped.includes('#2 [3]'), 'the ranked ids stay')
  assert.ok(stripped.includes('改 NextKDE 前先分清部署树与用户数据'), 'the node titles stay')
  assert.equal(stripped.split('\n').length, 4, 'only the When lines were removed')

  const atEof = '  #1 [21] title\n    ↳ When: no trailing newline'
  assert.equal(stripSuggestionWhen(atEof), '  #1 [21] title\n', 'a When line at EOF is removed too')
  const plain = 'no suggestion block here'
  assert.equal(stripSuggestionWhen(plain), plain, 'text without a block passes through')
}

// ---- 5c. a slow service CLI call must use an explicit timeout, not the agent's 5 s default ----
{
  const http = await import('node:http')
  const server = http.createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"code":0,"stdout":"ok"}')
    }, 300)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { postService } = await import('../harness.js')
    await assert.rejects(
      postService(`http://127.0.0.1:${server.address().port}`, '/api/cli', '{}', { timeoutMs: 50 }),
      /timed out after 50 ms/,
      'the explicit timeout wins over the agent default',
    )
  } finally {
    server.close()
  }
}

// ---- 6. abort tells Horon to end the turn ---------------------------------------------------
{
  const aborted = makeCtx()
  mod.apply(aborted.ctx, { mode: 'url', url: 'http://127.0.0.1:9', ...SEEDED })
  const stopA = aborted.handlers.get('agent/turn-stopping')[0]
  const steered = []
  const agent = { id: 'smoke-abort', steer: (m) => steered.push(m), session: { header: {} } }
  const signal = { aborted: true }
  await stopA({ agent, signal })
  assert.equal(steered.length, 0, 'an aborted turn is not steered')
  const st = await status(aborted.routes)
  assert.ok(st.hooks.calls >= 1, 'abort still reached the gateway (Interrupt): ' + JSON.stringify(st.hooks))
}

// ---- 7. boot nodes are injected on the first turn (needs the live service) -------------------
if (serving) {
  const boot = makeCtx()
  mod.apply(boot.ctx, { mode: 'url', url: LIVE, ...SEEDED })
  const step = await boot.handlers.get('agent/pre-step')[0](
    { agent: { id: `smoke-boot-${Date.now()}`, session: { header: {} } }, messages: [] },
    async () => ({
      kind: 'enter',
      messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }),
  )
  const texts = (step.messages ?? []).map((m) => m.content?.[0]?.text ?? '')
  assert.ok(
    texts.some((text) => text.includes('启动清单')),
    'the first turn carries the boot nodes: ' + JSON.stringify(texts.map((t) => t.slice(0, 60))),
  )
}

// ---- 7b. the login pointer names a path this machine can read -------------------------------
// Under `url` the CLI runs inside the Horon container and prints /app/.agents/skills/horon-cli/
// SKILL.md, which the host cannot open. spawn/artifact run the CLI here, where the printed path
// exists and must be left alone. A node body that mentions such a path is not a pointer.
{
  const { localizeManualPointer } = await import('../harness.js')
  const pointer = (file) =>
    'The Horon manual (how to read and write memories) is not part of the login output. If you ' +
    `have not read it this session, read it before doing anything else, all of it: ${file} ` +
    '(hosts with the horon-cli skill installed can invoke it directly)'
  const rest = '\n════════ [1/2] Startup nodes (Tag boot, 4 total) ════════\nbody'

  const container = localizeManualPointer(pointer('/app/.agents/skills/horon-cli/SKILL.md') + rest)
  assert.ok(!container.includes('/app/'), 'the container path is rewritten: ' + container.slice(0, 160))
  assert.match(container, /horon-cli/, 'the rewritten pointer still names the manual')
  assert.ok(container.endsWith(rest), 'only the pointer line is touched')

  const room = await mkdtemp(path.join(os.tmpdir(), 'horon-manual-'))
  const readable = path.join(room, '.agents', 'skills', 'horon-cli', 'SKILL.md')
  await mkdir(path.dirname(readable), { recursive: true })
  await writeFile(readable, '# manual\n')
  const local = pointer(readable) + rest
  assert.equal(localizeManualPointer(local), local, 'a path that exists on this machine is left alone')
  await rm(room, { recursive: true, force: true })

  const body = 'header\n/app/.agents/skills/horon-cli/SKILL.md is what the container prints'
  assert.equal(localizeManualPointer(body), body, 'a node body is not a pointer')
}

// ---- 8. the bundled tag plugins ship with the package and seed without a network -------------
{
  const seed = await import('../seed.js')
  const { mkdtemp, readdir, rm, readFile } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')

  assert.ok(seed.BUNDLED_TAG_PLUGINS.length >= 1, 'at least one tag plugin ships with the package')
  for (const spec of seed.BUNDLED_TAG_PLUGINS) {
    assert.ok(spec.tag && spec.file && spec.content && spec.whenToRead, 'a bundled spec is complete: ' + spec.tag)
    // The bundled file has to be the one the service would load, so it must exist and be compilable.
    const text = await readFile(path.join(seed.bundledTagPluginsDir, spec.file), 'utf8')
    assert.ok(text.includes('DESCRIPTION'), spec.file + ' declares DESCRIPTION')
    assert.ok(text.includes('def on_mutation') && text.includes('def audit_cluster'),
      spec.file + ' defines both entry points')
  }

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'seed-smoke-'))
  // A service nobody listens on: the copy step still has to work, and the tag step has to fail
  // soft rather than take the plugin down.
  const out = await seed.seedTagPlugins({ tagPluginsDir: tmp, base: 'http://127.0.0.1:9' })
  assert.deepEqual(out.copied, seed.BUNDLED_TAG_PLUGINS.map((s) => s.file), 'files were copied')
  assert.deepEqual(await readdir(tmp), seed.BUNDLED_TAG_PLUGINS.map((s) => s.file), 'files landed')
  assert.equal(out.registered.length, 0, 'nothing registered without a service')
  assert.ok(out.failed.length >= 1, 'the missing service is reported, not thrown')
  await rm(tmp, { recursive: true, force: true })
}

await rm(SEED_DATA_DIR, { recursive: true, force: true })

// ---- 9. headless shape: autoloop drives dsh with --profile headless, which mounts no web server --
{
  // The skills directory is a build artifact (git-ignored, generated by `assemble.mjs --skills`
  // at publish time), so a clean checkout has none and the provider would bail out early. Point
  // `root` at a throwaway tree with one SKILL.md so this section exercises the real code path
  // instead of asserting on a directory that only exists on a developer's disk.
  const skillsRoot = await mkdtemp(path.join(os.tmpdir(), 'skills-smoke-'))
  await mkdir(path.join(skillsRoot, '.agents', 'skills', 'probe'), { recursive: true })
  await writeFile(
    path.join(skillsRoot, '.agents', 'skills', 'probe', 'SKILL.md'),
    '---\nname: probe\ndescription: a fixture used by the host smoke test\n---\n\nprobe\n',
    'utf8',
  )
  const head = makeHeadlessCtx()
  mod.apply(head.ctx, { mode: 'url', url: 'http://127.0.0.1:9', root: skillsRoot, ...SEEDED })
  assert.deepEqual(head.registered, ['horon', 'prompt:horon:memory-policy'], 'the tool and the policy section still mount')
  assert.ok(head.handlers.get('agent/pre-step'), 'the lifecycle hooks still mount without a web server')
  // The console route must be requested through inject() — i.e. it waits for a web server that
  // headless never mounts — instead of being registered (or assumed) unconditionally.
  assert.ok(
    head.asks.includes('webServer+connection'),
    'the console route asked for webServer+connection: ' + JSON.stringify(head.asks),
  )
  assert.ok(
    head.asks.includes('skills'),
    'the skills provider asked for the skills service: ' + JSON.stringify(head.asks),
  )
  await rm(skillsRoot, { recursive: true, force: true })
}

console.log('smoke ok')
