// Horon Harness half of the dsh-horon plugin: the `horon` tool, the memory-policy prompt section,
// and the Horon lifecycle hooks.
//
// Tool: `horon` takes the CLI argument list and runs `python frontend/cli.py <args>` from the
// Horon repository root. Commands and flags are documented in the Horon CLI skill
// (.agents/skills/horon-cli/SKILL.md), not in this schema, so every host follows the same manual.
// The process is spawned by the dsh host, not through ctx.sandbox: Horon writes its database on
// every call (audit log, attention transitions), which a workspace-write shell sandbox would
// refuse when the database lives outside the session workspace.
//
// Hooks: dsh events are turned into the same lifecycle events the opencode plugin sends and
// handed, as JSON on stdin, to `python run_gateway.py <Event> --adapter dsh`. All Horon logic
// stays in Python (backend/harness/adapters/opencode.py documents the payloads and replies).
// Tool names and arguments reach Horon as dsh has them (pwsh, edit, horon {args: [...]}), so
// only rules written for those names apply here, not the ones written for Claude Code's tools.
//   agent/pre-step        -> UserPromptSubmit when the step admits a message she typed
//                            (source kind 'user'); SessionStart(source=compact) on the first
//                            step after a compaction that no user message starts. The banner
//                            enters the step as one more user message with source kind 'horon'.
//   tools/pre-execute     -> PreToolUse        (deny -> {kind:'deny', reason})
//   tools/post-execute    -> PostToolUse       (banner -> additionalContexts, after the result)
//   agent/turn-stopping   -> Stop              (block -> agent.steer(reason), the turn runs one
//                                               more step; the Stop after it does not block).
//                                               Stop is called on every turn: its handler is what
//                                               ends the turn on Horon's side, so a steer decided
//                                               before the call would skip it.
//   session/event compaction/end, agent/created source compact|clear
//                         -> marks the session compacted; the next UserPromptSubmit carries reset
//
// Applied by index.js from the same `dsh-horon` row (config: root, python, url, hooks).
// config.hooks: false (or env HORON_HOOKS=off) keeps only the tool.
//
// Two ways to reach Horon:
//   - spawn (no `url`): python runs locally from `root`, as described above.
//   - service (`url` set, e.g. the Docker image in docker/): the tool posts to `<url>/api/cli` and
//     each hook to `<url>/api/hook/<Event>`; the service runs the same two scripts next to its own
//     database. The service has no auth, so `url` should only point inside a trusted network.
//     Files named by the CLI's file flags live on this machine, not on the service, so the tool
//     reads or writes them here: --content-file/--old-file/--new-file/--append-file are sent as
//     their text, `batch --file` as stdin, and `read_memory --out` is written here. Relative paths
//     resolve against the session's working directory. File flags written inside a batch file
//     still resolve on the service.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Defaults must not carry anybody's absolute path: a clone on another machine has to work with
// no `root`/`python` at all. The Horon repository is `~/horon` unless the profile says otherwise.
export function defaultRoot() {
  return path.join(os.homedir(), 'horon')
}

// The interpreter that has fastapi + uvicorn: the repository venv when it exists, else PATH python.
export function defaultPython(root) {
  const venv =
    process.platform === 'win32'
      ? path.join(root, '.venv', 'Scripts', 'python.exe')
      : path.join(root, '.venv', 'bin', 'python')
  return existsSync(venv) ? venv : 'python'
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GATEWAY_TIMEOUT_MS = 45_000 // Jev alone may take 20 s

// Service-mode CLI calls are not hook calls: an `audit` over the whole graph or a slow
// `search_semantic` routinely outlives the Node global agent's 5 s socket timeout (NAS measured a
// 15.9 s audit and a 4.3-4.7 s semantic search). When that timeout fires the request is torn down
// but the service keeps executing, so a write can land while the model sees "failed" and retries.
// Align with the service-side HORON_CLI_TIMEOUT (default 900 s) and make the failure say so.
const CLI_TIMEOUT_MS = Number(process.env.HORON_CLI_TIMEOUT_MS) || 900_000
const SOURCE_KIND = 'horon'
const UTF8_ENV = { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
// CLI flags whose value is a file on the caller's machine, mapped to the flag that takes the text.
const TEXT_FILE_FLAGS = {
  '--content-file': '--content',
  '--content_file': '--content',
  '--old-file': '--old',
  '--new-file': '--new',
  '--append-file': '--append',
}

function settings(config) {
  const root = config.root ?? defaultRoot()
  const url = typeof config.url === 'string' && config.url.trim() ? config.url.trim().replace(/\/+$/, '') : undefined
  return { root, python: config.python ?? defaultPython(root), url }
}

// `login` opens with a pointer to the manual, and it names the file as the process running the
// CLI sees it. Under `url` that process is the Horon container, so the pointer reads
// /app/.agents/skills/horon-cli/SKILL.md — a path this machine cannot open, and a model that
// follows it loses a turn to ENOENT. Only this side knows where the manual is here, so rewrite
// that one path to the copy that ships with the package. `spawn` and `artifact` run the CLI on
// this machine, where the printed path already exists and the text is left alone; a node body
// that happens to mention the same path is never touched, because only the first line — the
// pointer — is inspected.
const MANUAL_POINTER = /[^\s"'()（）]*[\\/]\.agents[\\/]skills[\\/]horon-cli[\\/]SKILL\.md/

// Exported for the smoke test; not part of the plugin surface.
export function localizeManualPointer(text) {
  const lineEnd = text.indexOf('\n')
  const first = lineEnd === -1 ? text : text.slice(0, lineEnd)
  const match = MANUAL_POINTER.exec(first)
  if (!match || existsSync(match[0])) return text
  const bundled = path.join(HERE, 'skills', 'horon-cli', 'SKILL.md')
  const target = existsSync(bundled) ? bundled : 'the horon-cli skill'
  return first.replace(MANUAL_POINTER, target) + (lineEnd === -1 ? '' : text.slice(lineEnd))
}

// `login` and every `read_concept` end with a `[ YOU MAY ALSO NEED ]` block: the `#N [id] title`
// rows carry the rank and the id that `place`/`cut` need, and each row is followed by an indented
// `    ↳ When: …` line that is about two thirds of the block's bytes. The id is the handle, the
// when-prose is not, so drop only the When lines and keep the header and the `#N` rows. A first
// line is never a When line, so this does not overlap localizeManualPointer's pointer rewrite.
const SUGGESTION_WHEN = /^[ \t]{2,}↳ When:[^\n]*(?:\n|$)/gm

// Exported for the smoke test; not part of the plugin surface.
export function stripSuggestionWhen(text) {
  return typeof text === 'string' ? text.replace(SUGGESTION_WHEN, '') : text
}

// Run `python <script> <args>` in the Horon root, feeding `stdin`; resolve {code, out, err}.
function runPython(config, script, args, { stdin, env, signal, timeoutMs } = {}) {
  const { root, python } = settings(config)
  return new Promise((resolve, reject) => {
    const child = spawn(python, [path.join(root, script), ...args], {
      cwd: root,
      env: { ...process.env, ...UTF8_ENV, ...env },
      shell: false,
      windowsHide: true,
      signal,
    })
    const out = []
    const err = []
    const timer = timeoutMs ? setTimeout(() => child.kill(), timeoutMs) : undefined
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(stdin ?? '')
  })
}

// POST `body` (a string is sent as is) to the Horon service; resolve {code, out, err} like
// runPython. node:http rather than fetch: undici gives up on a response after 300 s, and an
// `audit` over the whole graph can take longer (the service caps it, see horon_web_app.py).
export function postService(base, route, body, { signal, timeoutMs } = {}) {
  const target = new URL(base + route)
  const client = target.protocol === 'https:' ? https : http
  const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return new Promise((resolve, reject) => {
    const req = client.request(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length },
      signal,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode !== 200) {
          reject(new Error(`Horon service ${target.pathname} answered HTTP ${res.statusCode}: ${text.slice(0, 500)}`))
          return
        }
        try {
          const reply = JSON.parse(text)
          resolve({ code: reply.code, out: reply.stdout ?? '', err: reply.stderr ?? '' })
        } catch {
          reject(new Error(`Horon service ${target.pathname} did not answer JSON: ${text.slice(0, 200)}`))
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error(`Horon service ${target.pathname} timed out after ${timeoutMs} ms`)))
    req.on('error', reject)
    req.end(data)
  })
}

// Service mode: the CLI arguments with every local file flag resolved here (see the header
// comment). Returns {args, stdin, outFile}; outFile is the `read_memory --out` target to write.
async function localizeArgs(argv, cwd) {
  const [command, ...rest] = argv
  const args = command === undefined ? [] : [command]
  const fromFile = new Map() // text flag -> file flag it came from
  const explicit = new Set() // text flags given directly
  let stdin
  let outFile
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    if (token === '--') {
      args.push(...rest.slice(i)) // argparse: everything after `--` is positional
      break
    }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1
    const flag = eq === -1 ? token : token.slice(0, eq)
    const takeValue = () => (eq === -1 ? rest[++i] : token.slice(eq + 1))
    const textFlag = TEXT_FILE_FLAGS[flag]
    if (textFlag !== undefined || (command === 'batch' && flag === '--file') || (command === 'read_memory' && flag === '--out')) {
      const value = takeValue()
      if (value === undefined) {
        args.push(token) // let argparse report the missing value
        continue
      }
      const file = path.resolve(cwd, value)
      if (textFlag !== undefined) {
        // `=` keeps text that starts with "-" from being read as another option.
        args.push(`${textFlag}=${(await fs.readFile(file, 'utf8')).trimEnd()}`)
        fromFile.set(textFlag, flag)
      } else if (flag === '--file') {
        stdin = await fs.readFile(file, 'utf8')
      } else {
        outFile = { file, shown: value }
      }
      continue
    }
    if (Object.values(TEXT_FILE_FLAGS).includes(flag)) explicit.add(flag)
    args.push(token)
  }
  // Same conflicts the CLI refuses when it reads the files itself.
  for (const [textFlag, fileFlag] of fromFile) {
    if (explicit.has(textFlag)) throw new Error(`Fail. Cannot use both ${textFlag} and ${fileFlag}`)
  }
  return { args, stdin, outFile }
}

// Service mode: one CLI call, with the files it names read and written on this machine.
async function runRemoteCli(url, argv, { sessionId, cwd, signal }) {
  const { args, stdin, outFile } = await localizeArgs(argv, cwd)
  let reply
  try {
    reply = await postService(url, '/api/cli', {
      args,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(stdin !== undefined ? { stdin } : {}),
    }, { signal, timeoutMs: CLI_TIMEOUT_MS })
  } catch (e) {
    // A timed-out write may already have landed: the service does not cancel work when the client
    // hangs up. Say that explicitly instead of the old "timed out after undefined ms".
    if (/timed out after/.test(String(e?.message))) {
      throw new Error(
        `Horon service CLI timed out after ${CLI_TIMEOUT_MS} ms. The command may have already completed on the service: `
        + 'read the node or run `recent` before retrying a write; retry only reads.',
      )
    }
    throw e
  }
  if (outFile === undefined || reply.code !== 0) return reply
  // The CLI prints the memory with one "\n" appended; write what it would have written.
  const content = reply.out.endsWith('\n') ? reply.out.slice(0, -1) : reply.out
  await fs.writeFile(outFile.file, content, 'utf8')
  return { ...reply, out: `Success. Wrote ${[...content].length} chars to ${outFile.shown}\n` }
}

// One user-role message carrying a Horon banner, shaped like dsh's own createUserMessage.
function bannerMessage(text, summary) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, form: 'notice', summary },
  })
}

// Text blocks of a message content or a tool result content, joined.
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content)
  return content
    .map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

// Retrieval commands: any of these means the model actually looked something up this turn.
const RETRIEVAL_COMMANDS = new Set(['search_keyword', 'search_semantic', 'read_concept', 'recent', 'read_hook'])

// The same commands as they show up in a shell command line (`python frontend/cli.py read_concept
// 12`, `docker exec horon … search_keyword 端口`) or in the inline lines of `horon batch`. Most
// Horon reads on a host go through bash/pwsh rather than the `horon` tool, so watching the tool
// call alone under-reports "looked it up" and the Stop nudge fires after a real lookup.
const RETRIEVAL_WORD = /(?:search_keyword|search_semantic|read_concept|recent|read_hook)/

// Did this tool call consult memory? Three shapes count: the `horon` tool running a retrieval
// command, `horon batch` carrying retrieval lines, and a shell command that drives cli.py.
function ranRetrieval(exec) {
  const name = exec?.name
  const argv = exec?.arguments?.args
  if (name === 'horon') {
    if (!Array.isArray(argv) || argv.length === 0) return false
    if (RETRIEVAL_COMMANDS.has(argv[0])) return true
    // `batch` reads its lines from an argument or from `--file`; when the file is the source the
    // arguments only hold the path, so this is a floor, not a proof of absence.
    return argv[0] === 'batch' && argv.some((token) => RETRIEVAL_WORD.test(String(token)))
  }
  if (name === 'bash' || name === 'pwsh') {
    const command = exec?.arguments?.command
    return typeof command === 'string' && command.includes('cli.py') && RETRIEVAL_WORD.test(command)
  }
  return false
}

// A prompt that reads like "recall something" rather than "do something". Used only to decide
// whether to nudge once at Stop, so keep it narrow: a false positive costs one extra step.
const RECALL_SIGNAL =
  /(上次|之前|以前|早先|刚才|本机|这台|为什么|怎么配|怎么设|是不是|有没有|还记得|你记的|我记得|上次说)/

// The login sentence forks on the hooks switch. With hooks on, `runBoot` already injected this
// session's boot nodes, which is exactly what `login` prints (~35 KB); telling the model to run
// `login` anyway buys a second copy of the same 35 KB in the same context. With hooks off nothing
// was injected, so the model still has to run it. MEMORY_POLICY keeps the hooks-off wording and
// the hooks-on branch swaps that one clause, so the rest of the text is written once.
const LOGIN_BY_HAND = '会话开始时先运行 login，手册'
const LOGIN_AFTER_BOOT = '启动清单（boot 节点）已由宿主注入（没看到就运行 login）；手册'

// Shown in every system prompt, so the storage contract travels with the plugin instead of
// depending on a per-host AGENTS.md. Keep it in sync with the horon-cli manual (§2–3): this is a
// summary for the moment a model decides what to write, not a second source of truth.
const MEMORY_POLICY = [
  'Horon 是可执行的记忆图谱，不是会话记录库。它有两半：读（什么时候该查）和写（怎么写）。',
  '',
  '【先查再答】出现下面任一情况，先查记忆再动手，不要凭印象答：',
  '- 用户提到一个没在本会话展开过的专有名词、路径、版本号或历史约定（「上次那个」「你之前说的」）。',
  '- 准备做高危或非标准操作：改系统配置、动服务、删/移目录、改发布链路。',
  '- 用户纠偏（「不对」「不是这样」「你又忘了」）或话题漂移，说明手上的上下文可能缺前提。',
  '- 要回答「本机/这台机器上 X 是怎么配的」这类事实问题。',
  '怎么查：知道确切词（命令名、包名、路径、端口）用 `["search_keyword", "词"]`；说不出名字、只有场景，用 `["search_semantic", "大白话描述场景"]`。',
  '两个命令的分工不能混：`search_keyword` 按空格分词、每个词都要在名字+别名+书腰+正文里出现（2026-11-15 起，词可分散在不同字段），所以查一个词最可靠，多个词是 AND；',
  '`search_semantic` 只对书腰（when_to_read）建向量，所以它匹配的是「什么情况下该打开」，不是正文里的术语。',
  '查完再 `read_concept <id>` 取正文。查不到就明说查不到，不要编。',
  '',
  '【怎么写】',
  '- 一个节点只装一个可复用的概念：能改变下次做法的判断、状态、事实及其依据；不要把整段对话、工具输出或会话日志塞进节点。',
  '- 原始观察只作为 bullet 追加到对应情境节点的「原始记录」；「当前判断」只在自省时改写，被批评的当场不写解释；自省时，新判断已概括的旧记录可以合并成一行（写清时间范围、次数、结果），跟新判断不符的保留原样。',
  '- 同一概念只用一个规范节点，新建时写清 when_to_read（什么情况下需要打开它），相关观察汇入正文；需要共同检索或维护时再建 Tag。',
  '- 写入前先 list_tags：有写时门禁 Tag（如「记忆入库」）时，新建节点后立刻挂上；被拒就按提示改正文再挂。',
  '- 下次那个时刻不会主动想起来查笔记的做法，做成 sensor/logic/guard 电路，而不是只写 plain。',
  '- 第一次写入前先读 horon-cli 说明书；会话开始时先运行 login，手册整篇读完（别用 head/tail 或字节上限截断——后面几节才决定你怎么工作）。',
  '',
  '【写电路时的 dsh 键名】规则里的工具名和参数按 dsh 原样匹配，不是 Claude Code 的：',
  '- 工具名：shell 是 `pwsh` 或 `bash`（跨宿主写成 `pwsh|bash`），读文件 `read`，改文件 `edit`，搜索 `grep`/`glob`。',
  '- `--args-pattern` 是对序列化参数的整串正则（不是按 JSON 键匹配），所以写裸子串最稳：',
  '  拦 git push 写 `--args-pattern "git push"`，不要写 `{"CommandLine": "^git push"}`（那是 Claude Code 的键名，在 dsh 上永远匹配不到、规则静默失效）。',
  '- 参数键：`pwsh`/`bash` 是 `command`（另需 `description`）；`edit` 是 `file_path`/`old_string`/`new_string`（`replace_all` 可选）；`read`/`write` 是 `file_path`（`read` 另有 `offset`/`limit`）；`grep`/`glob` 才是 `path`（+`pattern`）。要按键定位就写成 `"command":\\s*"git push`。',
].join('\n')

// The policy text for this host: hooks on means the boot nodes already arrived with the first
// step, so the one clause that tells the model to run `login` says not to instead.
function memoryPolicy(hooksOn) {
  return hooksOn ? MEMORY_POLICY.replace(LOGIN_BY_HAND, LOGIN_AFTER_BOOT) : MEMORY_POLICY
}

// The guard chain is fail-open by design (a dead service must not brick every tool call), so a
// failure has to be audible: without it, "nothing was blocked" is indistinguishable from
// "the guard never ran".
const GUARD_DOWN_SUMMARY = 'Horon guard chain degraded'
const GUARD_DOWN = [
  '【Horon Harness】拦截链未生效：本会话里 Horon 网关调用失败（原因见 dsh 日志中 dsh-horon 的行）。',
  '在服务恢复之前，工具调用不会被 Horon 的 guard 电路拦截，sensor 提醒也不会送达。',
  '这不是「没有规则」，而是「规则没跑」——修好 Horon 服务（设置 → Horon 服务 看连通性）后新会话即恢复。',
].join('\n')

// Hooks off (`config.hooks: false` or HORON_HOOKS=off) keeps only the tool: nothing injects the
// boot nodes, and the guard chain is not mounted, so the policy keeps the manual `login` sentence.
export function hooksEnabled(config) {
  return !(config?.hooks === false || /^(0|off|false|no)$/i.test(process.env.HORON_HOOKS ?? ''))
}

function registerPolicy(ctx, config) {
  const policy = memoryPolicy(hooksEnabled(config))
  ctx.systemPrompt.section({
    name: 'horon:memory-policy',
    order: 1800,
    // Sub-agents get a restricted tool set without `horon`; the policy would only add noise there.
    text: (context) => {
      if (context.agent === undefined) return ''
      return context.agent.session?.header?.parentSession === undefined ? policy : ''
    },
  })
}

function registerTool(ctx, config) {
  const { root, url } = settings(config)
  const where = url
    ? `on the Horon service at ${url}. File arguments (--content-file, batch --file, read_memory --out, ...) ` +
      `are files on this machine, relative to the session's working directory. `
    : `from the Horon repository root. `
  const manual = url
    ? `the horon-cli skill`
    : path.join(root, '.agents', 'skills', 'horon-cli', 'SKILL.md')
  ctx.tools.register({
    name: 'horon',
    description:
      `Run the Horon CLI: python frontend/cli.py <args>, ${where}` +
      `Pass each CLI argument as one array item; no shell quoting is applied. ` +
      `Horon is a concept graph for reusable judgments and state, not a store for chat transcripts. ` +
      `Two search commands, not interchangeable: ["search_keyword", "<word> <word>"] splits the query ` +
      `on spaces and every word must appear somewhere in name/alias/when_to_read/content (terms may ` +
      `land in different fields; a single word is the most reliable query); ` +
      `["search_semantic", "<plain-language scene>"] matches only the when_to_read blurb by ` +
      `vector (finds "when should I open this", not terms inside the body). Then ["read_concept", "<id>"]. ` +
      `Read the manual before first use: ${manual}`,
    parameters: {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'CLI arguments, e.g. ["read_concept", "42"].',
        },
      },
      required: ['args'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      // The CLI records reads and audit entries under the dsh session the call came from.
      const sessionId = exec?.agent?.id == null ? undefined : String(exec.agent.id)
      const { code, out, err } = url
        ? await runRemoteCli(url, args.args, {
            sessionId,
            cwd: exec?.agent?.session?.header?.cwd ?? process.cwd(),
            signal: exec?.signal,
          })
        : await runPython(config, path.join('frontend', 'cli.py'), args.args, {
            env: sessionId ? { HORON_DSH_SESSION_ID: sessionId } : {},
            signal: exec?.signal,
          })
      // `horon ["login"]` prints the same pointer the boot hook injects; rewrite it here too, so
      // the model sees a readable path whichever way login runs. The suggestion block is trimmed
      // after that rewrite, so the pointer line stays exactly as localizeManualPointer left it.
      const text = stripSuggestionWhen(
        args.args[0] === 'login' ? localizeManualPointer(out + err) : out + err,
      )
      if (code !== 0) throw new Error(`horon exited with code ${code}\n${text}`)
      // No oversize note of our own: the CLI already prints OVERSIZE_READ_NOTE per node
      // (`cli.py` OVERSIZE_BYTES) and judges one node at a time. Here `text` is the whole batch,
      // so `read_concept 93 125` (two ordinary nodes) would always look over the line.
      return text
    },
  })
}

function registerHooks(ctx, config) {
  const log = (message) => ctx.logger?.warn?.(`horon: ${message}`)
  const { url } = settings(config)
  // Shared with index.js: the settings page shows whether the guard chain is actually live.
  // Interception is fail-open (a dead service must not brick every tool), so a silent failure
  // would look exactly like "no guard rules": count it, and say so once per session.
  const stats = config.stats ?? {}
  const bump = (key, message) => {
    stats[key] = (stats[key] ?? 0) + 1
    if (message !== undefined) stats.lastError = message
  }
  const degraded = new Set() // sessions whose guard chain already failed and was announced

  // `signal` is the hook's cancellation: stopping the turn kills the gateway child (or drops the
  // service request) instead of waiting it out.
  const callGateway = async (event, payload, signal) => {
    if (signal?.aborted) return null
    stats.calls = (stats.calls ?? 0) + 1
    try {
      const stdin = JSON.stringify(payload)
      const { code, out, err } = url
        ? await postService(url, `/api/hook/${event}`, stdin, { signal, timeoutMs: GATEWAY_TIMEOUT_MS })
        : await runPython(config, 'run_gateway.py', [event, '--adapter', 'dsh'], {
            stdin,
            timeoutMs: GATEWAY_TIMEOUT_MS,
            signal,
          })
      if (signal?.aborted) return null
      if (code !== 0) {
        log(`${event} exited ${code}: ${err.trim().slice(0, 500)}`)
        bump('failed', `${event} exited ${code}: ${err.trim().slice(0, 300)}`)
        stats.degraded = true
      }
      const text = out.trim()
      if (!text) return null
      return JSON.parse(text)
    } catch (e) {
      if (!signal?.aborted) {
        log(`${event} failed: ${e}`)
        bump('failed', `${event}: ${e?.message ?? e}`)
        stats.degraded = true
      }
      return null
    }
  }

  // `login` prints the manual path, every node tagged `boot`, and the most recently changed
  // nodes. The gateway's SessionStart banner does not include them, so a session that never runs
  // `login` starts blind. Run it once per session and hand the text over as context.
  const runBoot = async (sid, signal) => {
    if (signal?.aborted) return ''
    try {
      const { code, out, err } = url
        ? await runRemoteCli(url, ['login'], { sessionId: sid, cwd: process.cwd(), signal })
        : await runPython(config, path.join('frontend', 'cli.py'), ['login'], {
            env: { HORON_DSH_SESSION_ID: sid },
            signal,
          })
      if (code !== 0) return ''
      // Pointer first (line 1 only), then the suggestion block's When lines, so the boot payload
      // keeps every `#N [id] title` row that `place`/`cut` need and loses the prose around it.
      const text = stripSuggestionWhen(localizeManualPointer(out.trim()))
      if (!text) return ''
      return `【Horon 启动清单】以下是这个会话的 boot 节点与最近改动，已替你跑过 login，不必再跑：\n${text}`
    } catch (e) {
      log(`login failed: ${e}`)
      return ''
    }
  }

  const compacted = new Set() // sessions whose context was compacted or cleared, awaiting reset + banner
  const continuing = new Set() // sessions whose current step runs on our Stop steering
  const lastText = new Map() // sessionId -> text of the latest assistant message
  const queues = new Map() // sessionId -> tail of that session's gateway calls
  const pendingPrompt = new Map() // sessionId -> the user prompt that started the current turn
  const looked = new Set() // sessions that ran a retrieval command in the current turn
  const nudged = new Set() // sessions already reminded to search this turn (one nudge per turn)
  const presented = new Set() // sessions that handed the user a deliverable in the current turn
  const booted = new Set() // sessions whose boot nodes were already injected

  // Parallel tool calls of one step run their pre/post-execute concurrently; gateway calls of one
  // session run one at a time, in arrival order, so sensing and draining do not interleave.
  const inOrder = (sid, fn) => {
    const run = (queues.get(sid) ?? Promise.resolve()).then(fn)
    queues.set(sid, run.catch(() => {}))
    return run
  }
  const sidOf = (agent) => (agent?.id == null ? null : String(agent.id))
  const isChild = (agent) => Boolean(agent?.session?.header?.parentSession)

  ctx.on('agent/created', ({ agent, source }) => {
    if (source === 'compact' || source === 'clear') {
      const sid = sidOf(agent)
      if (sid) compacted.add(sid)
    }
  })

  ctx.on('session/event', (session, event) => {
    const sid = session?.id == null ? null : String(session.id)
    if (!sid || !event) return
    if (event.type === 'assistant/message') {
      const text = contentText(event.data?.message?.content)
      if (text.trim()) lastText.set(sid, text)
    } else if (event.type === 'compaction/end' && !event.data?.error) {
      compacted.add(sid)
      lastText.delete(sid)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const sid = sidOf(agent)
    for (const m of [lastText, queues, pendingPrompt]) m.delete(sid)
    for (const s of [compacted, continuing, looked, nudged, presented, booted]) s.delete(sid)
  })

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next()
    const sid = sidOf(agent)
    if (!sid || decision?.kind !== 'enter') return decision
    const typed = (decision.messages ?? messages ?? []).filter((m) => m?.source?.kind === 'user')
    const failedBefore = stats.failed ?? 0
    let res = null
    if (typed.length > 0) {
      // A message she typed starts a new user turn; our Stop continuation no longer applies.
      continuing.delete(sid)
      const prompt = typed.map((m) => contentText(m.content)).filter(Boolean).join('\n')
      // A new turn resets "did she look anything up": the nudge is per turn, not per session. The
      // present flag is per turn for the same reason — a deliverable handed over last turn says
      // nothing about this one.
      pendingPrompt.set(sid, prompt)
      looked.delete(sid)
      nudged.delete(sid)
      presented.delete(sid)
      const reset = compacted.delete(sid)
      res = await inOrder(sid, () =>
        callGateway('UserPromptSubmit', { session_id: sid, prompt, ...(reset ? { reset: true } : {}) }, signal),
      )
      // The gateway's own SessionStart banner is just "Horon is ready"; the boot nodes only come
      // from `login`. On the first turn of a session, pull them in so the model does not have to
      // remember to run it — the policy says to, but a rule nobody enforces is not a rule.
      if (!booted.has(sid) && !isChild(agent)) {
        booted.add(sid)
        const boot = await inOrder(sid, () => runBoot(sid, signal))
        if (boot) res = { ...(res ?? {}), context: [res?.context, boot].filter(Boolean).join('\n\n') }
      }
    } else if (compacted.delete(sid)) {
      res = await inOrder(sid, () => callGateway('SessionStart', { session_id: sid, source: 'compact' }, signal))
    }
    const extra = []
    // The guard chain failed here or during an earlier tool call of this session: say it once.
    if (degraded.delete(sid) || (stats.failed ?? 0) > failedBefore) extra.push(bannerMessage(GUARD_DOWN, GUARD_DOWN_SUMMARY))
    if (res?.context) extra.push(bannerMessage(res.context, 'Horon Harness'))
    if (extra.length === 0) return decision
    return { ...decision, messages: [...decision.messages, ...extra] }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const sid = sidOf(exec?.agent)
    if (sid) {
      // Mark the turn as "looked something up" before the call runs, so a failed search still
      // counts: the model did consult memory, the nudge has nothing to add.
      if (ranRetrieval(exec)) looked.add(sid)
      const reset = compacted.delete(sid)
      const failedBefore = stats.failed ?? 0
      const res = await inOrder(sid, () =>
        callGateway('PreToolUse', {
          session_id: sid,
          tool_name: exec.name,
          tool_input: exec.arguments ?? {},
          ...(reset ? { reset: true } : {}),
        }, exec.signal),
      )
      if (res?.decision === 'deny') {
        bump('denied')
        return { kind: 'deny', reason: res.reason || 'Blocked by Horon guard policy.' }
      }
      // Only an allowed `present` handed the deliverable over; a denied one must not suppress the
      // recall nudge later in the turn.
      if (exec.name === 'present') presented.add(sid)
      if ((stats.failed ?? 0) > failedBefore) degraded.add(sid)
    }
    return next()
  }, { prepend: true }) // ahead of permission presets, which may answer without calling next()

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    const sid = sidOf(exec?.agent)
    if (!sid) return downstream
    // A downstream block replaces the content the model sees with its feedback.
    const shown = downstream?.kind === 'block' ? downstream.feedback : (downstream?.content ?? result?.content)
    const res = await inOrder(sid, () =>
      callGateway('PostToolUse', {
        session_id: sid,
        tool_name: exec.name,
        tool_output: contentText(shown),
        // The upstream gateway uses this to recognise its own CLI introspection (`cli.py read_hook`
        // / `audit`) and skip tool_result sensing, so a sensor that prints its own rule cannot
        // re-fire on the bash output. Without it the filter has no command to look at.
        tool_input: exec.arguments ?? {},
      }, exec.signal),
    )
    if (!res?.context) return downstream
    return {
      ...downstream,
      additionalContexts: [bannerMessage(res.context, `Horon Harness · ${exec.name}`), ...(downstream.additionalContexts ?? [])],
    }
  })

  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const sid = sidOf(agent)
    if (!sid) return
    // The user pressed stop: this turn is over, so turn-scoped sensors must go dark. Without this
    // they stay lit until the next prompt and the next turn starts with dirty state.
    if (signal?.aborted) {
      pendingPrompt.delete(sid)
      looked.delete(sid)
      nudged.delete(sid)
      presented.delete(sid)
      await inOrder(sid, () => callGateway('Interrupt', { session_id: sid }))
      return
    }
    const wasContinuing = continuing.delete(sid)
    const last = lastText.get(sid) ?? ''
    lastText.delete(sid)

    // `Stop` runs for every turn, including one that will be steered. The gateway's Stop handler is
    // what ends the turn on Horon's side (`end_turn`: turn-scoped sensors go dark, model_message
    // sensors evaluate), so steering before it returned skipped that and left the sensors lit.
    const res = await inOrder(sid, () =>
      callGateway('Stop', {
        session_id: sid,
        last_assistant_message: last,
        stop_hook_active: wasContinuing || isChild(agent),
      }, signal),
    )
    if (signal?.aborted) return
    // A blocked Stop is Horon's own continuation and outranks the nudge: the turn already gets one
    // more step, and a second steer in the same breath would race it.
    if (res?.decision === 'block' && res.reason) {
      continuing.add(sid)
      try {
        agent.steer(bannerMessage(res.reason, 'Horon Harness · Stop'))
      } catch (e) {
        continuing.delete(sid)
        log(`Stop continuation failed: ${e}`)
        await inOrder(sid, () => callGateway('Requeue', { session_id: sid, context: res.reason }))
      }
      return
    }

    // Nudge once per turn: the prompt asked for something the memory may already know, and nothing
    // was looked up. Cheaper than a wrong answer, and the model can still say "nothing there".
    // Two receipts say the answer is already finished, so one more step only costs budget:
    //   - a fenced code block in the last assistant message. Which block it is does not matter
    //     (diff, report, agent-autoloop receipt): the model wrote raw text it means to hand over,
    //     and a steer pushes a second final message that buries it.
    //   - a `present` earlier in the turn: the deliverable already reached the user, so a second
    //     final message reads as a revision of it.
    const prompt = pendingPrompt.get(sid) ?? ''
    const finished = presented.has(sid) || last.includes('```')
    if (!finished && !looked.has(sid) && !nudged.has(sid) && !isChild(agent) && prompt && RECALL_SIGNAL.test(prompt)) {
      nudged.add(sid)
      continuing.add(sid)
      try {
        agent.steer(
          bannerMessage(
            [
              '这一轮没有查过记忆，但问题像是记忆里可能已经有答案。',
              '先查一次再收尾：知道确切词用 ["search_keyword", "<词>"]，只有场景用 ["search_semantic", "<大白话>"]；',
              '查到就 read_concept 取正文并据此修正答案，确实没有就说明「记忆里没有」，然后正常结束。',
              '如果你前面已经写过 agent-autoloop 回执（events/later/resolve/notice 的代码块），把整份原样重发，一个字都不要省。',
            ].join('\n'),
            'Horon Harness · 先查再答',
          ),
        )
      } catch (e) {
        continuing.delete(sid)
        log(`recall nudge failed: ${e}`)
      }
    }
  })
}

export function applyHarness(ctx, config = {}) {
  ctx.inject(['tools'], (toolsCtx) => registerTool(toolsCtx, config))
  ctx.inject(['systemPrompt'], (promptCtx) => registerPolicy(promptCtx, config))
  if (hooksEnabled(config)) registerHooks(ctx, config)
}
