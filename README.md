# dsh-horon

把 [Horon](https://github.com/Dataojitori/horon) 记忆图谱接进 **DeepSeek Harness（dsh）** 的插件：一个包同时提供宿主侧（`horon` 工具、生命周期钩子、控制台反向代理、设置页接口）和客户端侧（侧栏面板、设置页区块）。

> 本仓库原名 `horon-web`（包名 `@local/horon-web`），2026-11-06 改名为 `dsh-horon`。改名只改插件的标识、路由和包名；`horon` 工具名与 `horon-cli` / `horon-circuit` / `horon-plugin` 三个 skill 保持不变，已有记忆里的调用方式不受影响。

> **与上游自带的 `horon-harness` 插件的关系**：上游那个是宿主适配层（自带 uv 管 Python、无控制台），本仓库是带运行时的发行版（构建物/镜像 + 控制台）。两者都注册 `horon` 工具，**不要同时装**。逐项对比与选型判据见 [docs/vs-horon-harness.md](docs/vs-horon-harness.md)。

## 它做了什么

一行 loader 配置（`dsh-horon`）挂四件事：

1. **`horon` 工具**（`harness.js`）—— 参数就是 Horon CLI 的参数列表，等价于在 Horon 仓库根目录跑 `python frontend/cli.py <args>`。命令和开关写在 `horon-cli` skill 里，这里不重复一遍 schema。
2. **生命周期钩子** —— dsh 事件转成 Horon 的 `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `Stop`。**这里带的是通道，不是规则**：工具拦不拦由 Horon 库里的 guard 电路决定，见下面「拦截（guard）随安装生效吗」。
3. **控制台**（`index.js` + `client.js`）—— dsh web 服务器上的 `/dsh-horon/` 反向代理，把 Horon 控制台塞进侧栏 iframe；它和 dsh 自己的路由走同一道 Host/Origin + 登录栅栏，所以跨机器打开 dsh 也能用。`/dsh-horon/_dsh/*` 是设置页用的状态、配置、预览、部署、日志接口。
4. **skills 注册**（可选）—— 宿主读不到 Horon 仓库时（`artifact` / `docker` / `url` 模式），从本包的 `skills/` 注册 `horon-cli` / `horon-circuit` / `horon-plugin`；`artifact` 模式解包后也有 `app/.agents/skills`，两处内容同源（都来自锁定的 commit）。

## 两种运行方式

面板上只有两个选择（`config.mode`）：

| mode | 做法 |
| --- | --- |
| `artifact`（面板显示「正常启动」） | **默认**。从 GitHub Release 下载 CI 打包好的 Horon（后端 + 打包好的控制台 + 依赖轮子），走 `proxy`，校验 sha256，解包到 `<dataDir>/runtime/` 并离线装好运行时，然后当本机进程跑。只要 Python 3.12，不需要 Docker / git / npm / Horon 仓库 |
| `docker`（面板显示「Docker 启动」） | 拉 CI 发布的镜像并作为本机容器运行（`127.0.0.1:8710`，容器名 `horon`，镜像固定取自 `horon.lock.json`），`<dataDir>` 挂到 `/data`。本机不构建 |

两者共用同一个数据目录，所以随时切换都不丢记忆；容器地址、镜像名、容器名都不需要用户填。

`spawn`（跑本机克隆）与 `url`（接已有远端服务）仍在代码里，供开发使用，不在面板上出现。

`docker` 模式下 `login` 打印的手册路径是**容器里**的 `/app/.agents/skills/horon-cli/SKILL.md`：上游
`cli.py` 按"跑它的那个进程"所在文件系统拼路径，宿主读不到。插件在注入启动清单（和 `horon ["login"]`
的输出）之前把这一行改写成本机那份 `skills/horon-cli/SKILL.md`，`spawn` / `artifact` 下路径本来就在本机，
原样不动。镜像里也**不设**任何手册变量：上游只认 `HORON_MANUAL_FILE`（一份文件的全文，会替掉整行指针），
不认 `HORON_MANUAL_LOCATION`。

**首次安装没有 `mode`**：插件不启动任何东西，Horon 面板会先问「构建物 / Docker」。
本机已有 `~/horon` 克隆的机器视为已选择 `spawn`，升级不会被重新询问。

## 安装

上架后走市场或 npm：

```bash
dsh plugin add dsh-horon        # 或在 Web 插件市场里点安装
```

开发时仍可挂本地目录（`link:` 依赖，不进 npm）：

```jsonc
// ~/.dsh/profiles/web/package.json
{
  "dependencies": {
    "dsh-horon": "link:D:/projects/blog/dsh-plugins/dsh-horon"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-horon"]   // 必须列出，才会作为 bundle 加载
    }
  }
}
```

`cordis.patch.yml` 里这一行不必写 `mode`（面板会问）；想直接定死就写（设置页「设置 → Horon 服务」写的是同一个位置）：

```yaml
- id: dsh-horon
  name: 'dsh-horon'
  config:
    mode: artifact      # 或 docker / spawn / url
    autostart: true
    hooks: true
```

改完 profile 配置 dsh 会热重载；改本仓库的宿主侧代码（`index.js` / `harness.js` / `docker.js` / `artifact.js`）需要重启 dsh。

`artifact` 模式下的 `root` / `python` 不用写：解包目录和它自己的 venv 由插件决定。
`spawn` 模式的 `root` 默认 `~/horon`，解释器默认取 `<root>/.venv/...`。

## 拦截（guard）随安装生效吗

**不。装上的是通道，不是策略。**

- 插件这一侧（`harness.js` 的 `tools/pre-execute`）只做一件事：把每次工具调用的名字和参数交给 Horon 的 `PreToolUse`，Horon 回 `deny` 才拦。
- 拦不拦由**数据库**决定：`tool_guards` 表里的规则（`tool` 正则 + `args_pattern` + `adapter`）指向一个 `guard` 概念，guard 的输入电路通电才放行，未通电或被抑制就拦。这些行是使用者在自己的库里一条条 `set <guard> tool_guard ...` 建出来的，**不在代码里、也不随包发布**。
- 同类还有一件也不随包走：任何 `*.db` 都不进 git、不进镜像、不进构建物。tag 插件分两类——包自带的默认插件（`tag_plugins/记忆入库.py`，由 `seed.js` 在首启复制并注册）随 npm 包走；用户自己写的放在 `tagPluginsDir` 里，组装器（`scripts/assemble.mjs`）只从 Horon 仓库带 `state.py / action.py / result.py / exit.py` 四个系统插件。
- 所以别人装完的默认状态是：hooks 开着，每次工具调用都问一次 Horon，库里没有规则 → `guard()` 直接放行，**零拦截**。工具名还是 dsh 的原样（`pwsh`、`edit`、`read`、`horon`），照着 Claude Code 写的规则在这里不匹配。

**想让规则跟着走**，把库里的东西显式带过去（读 `horon-circuit` / `horon-plugin` 说明书）：

```bash
horon list_concepts | grep -E '\((guard|logic|sensor)'   # 看这个库里到底有几条电路
horon read_hook <guard 名或 ID>                            # 看它的 tool_guard 规则、on_fire 文本
horon set <guard 名> tool_guard 'pwsh' --args-pattern 'git\s+push'   # 在目标库里重建同一条规则
```

电路之间的依赖（`AND` / `OR` / `CHAIN` / 抑制边）不会被一条 `tool_guard` 带过来，得按 `compile --target <guard>` 的依赖树逐个补；tag 插件放在 `<dataDir>/tag_plugins`，两种运行方式共用一个目录，不需要往构建物里手工拷（`artifact` 模式每次启动会自动镜像进去）。包还自带一枚默认插件 `记忆入库`：首次启动时 `seed.js` 把它复制进 `<dataDir>/tag_plugins/`（已有则不覆盖）并在库里注册这个 Tag，所以新装的库不是一张裸图。

**怎么当场确认它在不在跑**：设置页「Horon 服务」那行现在多一个「拦截链」读数——`已挂载 · 本次共拒绝 N · 网关失败 M`，鼠标悬停看说明；`/dsh-horon/_dsh/status` 的 `hooks` 字段是同一份数据。

**唯一无条件生效的**是系统提示里那段记忆策略（`MEMORY_POLICY`，`harness.js`，主会话注入、子代理不注入）。它分两半：**先查再答**（什么时候该查、两个检索命令怎么分工）和**怎么写**（节点粒度、书腰、Tag、电路），另附 dsh 的键名对照，避免按 Claude Code 的写法配置电路。它不拦工具。

除提示词外，插件还做三件「保证发生」的事，它们不依赖模型自觉：

1. **会话第一次进消息时自动跑一次 `login`**，把 boot 节点与最近改动作为上下文注入（网关自己的 `SessionStart` banner 只有一句 "Horon is ready"，不含 boot 节点）。
2. **Stop 时补查一次**：这一轮问了像「本机 X 是怎么配的」「上次那个」这类问题、却一次检索命令都没调用，就 steer 一句让它先查再收尾。每轮最多一次。
3. **`read_concept` 超过 8 KB 时附一句提醒**：与 Horon 自己的 `OVERSIZE_BYTES` 同线，文案也用它那套口径（装了两件事就拆，只有一件事就读完再删）。阈值自己定会跟库的提示打架。

用户按停止键时插件会给 Horon 发 `Interrupt`，熄掉本会话 turn 级传感器，避免下一轮带着上一轮的脏状态开始。

拦截链是 **fail-open** 的：Horon 服务不可达时插件不会卡住工具（否则一次服务崩溃就把 dsh 锁死），但会把这次会话标记为降级，在会话里播一条「拦截链未生效」的 banner 并计入上面的「网关失败」，不让「没拦」被误读成「规则放行」。

## 在 autoloop / headless 里用

agent-autoloop 这类编排器不用 Web UI，它拉起的每一轮都是 `dsh --profile headless "任务"`。这个模式
**不挂 web server、connection 和 skills 服务**，所以控制台面板没有；但 `horon` 工具、记忆策略那段
system-prompt、以及全部生命周期钩子都照常挂载——记忆照读照写，门禁照拦。

装上（一次）：

```bash
dsh plugin --profile headless add dsh-horon
```

再往 `~/.dsh/profiles/headless/cordis.patch.yml` 末尾加一条，让它连到同一个库：

```yaml
- insert:
    - id: dsh-horon
      name: 'dsh-horon'
      config:
        mode: docker            # 或 artifact / url
        autostart: true
        hooks: true
        dataDir: '/home/you/.horon'
```

自测（跑完应当能看见它调 `horon` 工具，并且违反门禁时被拦）：

```bash
dsh --profile headless --permission-mode workspace-write --approval-policy never \
  "用 horon 工具跑一次 login，一句话说明看到几个启动节点。"
```

两个只在 headless 下会遇到的坑：

- **`--permission-mode` 的点名必须是这个 profile 真有的 preset**。编排器常把权限档位写成
  `read` / `edit` / `full`，而 headless 补丁里配的是 `read-only`、`read-only-never`、
  `workspace-write`、`workspace-write-never`、`danger-full-access`；写错会直接
  `permission: unknown preset "edit"`，插件根本没机会加载。
- **每一轮都是新进程**。会话号由编排器用 `--session-id` 续，插件按同一个会话号跟 Horon 说话，
  所以 turn 级传感器会随轮次正常复位；但如果编排器每轮换新会话号，`turn` 级的前置条件就攒不起来
  （像「本回合先用 pgrep」这类门禁前置会一直是断电状态）。

### 从 horon-web 迁移

1. 目录 `horon-web/` → `dsh-horon/`，包名 `@local/horon-web` → `dsh-horon`。
2. profile `package.json`：依赖键和 `bundles` 里的 `@local/horon-web` 换成 `dsh-horon`，重装一次 `link:`。
3. profile `cordis.patch.yml`：`- id: horon-web` 那一行改成 `- id: dsh-horon`，`name` 改成 `'dsh-horon'`（`config` 整段照抄）。
4. 控制台路由从 `/horon-web/` 变成 `/dsh-horon/`，旧书签失效。

## 目录结构

```
index.js          宿主侧入口：四种模式的服务生命周期、/dsh-horon/ 路由与设置页接口
harness.js        horon 工具、记忆策略提示词段落、dsh 生命周期钩子（含工具门禁通道）
artifact.js       构建物模式：下载 → 校验 sha256 → 解包 → bootstrap → 交给同一个 spawn 路径
docker.js         docker 模式的配置解析、compose/命令渲染、pull + run 部署与日志
horon.lock.json   唯一事实源：锁定 commit、镜像名与 tag、构建物 URL 与期望摘要
scripts/assemble.mjs 组装器：从一个 Horon 检出生成镜像上下文或某平台的构建物（CI 与本地共用）
scripts/bootstrap.py 构建物内的运行时安装器：建 venv + 离线装轮子（幂等）
test/host-smoke.mjs  宿主侧冒烟测试（假 cordis 上下文，不需要 dsh：node test/host-smoke.mjs）
test/artifact-smoke.mjs  构建物端到端冒烟：本地起静态服务 → 下载 → 安装 → 起服务 → 打两个接口
client.js         客户端 bundle：侧栏面板（含首次选择运行方式的引导）+ 设置页区块
cordis.patch.yml  本包自带的 loader 行（id/name/config 默认值，不带 mode）
horon_web_app.py  容器/本机进程里的 FastAPI 入口：/api 路由 + 打包好的前端
locale/           zh/en 文案
skills/           三份说明书；生成物，不进 git，发布前由组装器从锁定 commit 同步到 tarball
docker/           Dockerfile（按 SHA 自取源库）、入口脚本、锁定依赖、compose、patch-llm.py（模型路由补丁）
market/dsh-horon.json  插件市场条目，由 `node scripts/market-entry.mjs` 生成，版本须与 package.json 一致
docs/deployment.md  发布链路、构建物内容与升级流程
docs/vs-horon-harness.md  与上游 horon-harness 的逐项对比与选型判据
docs/dev-profile.md  宿主侧 `horon-dev` profile（历史路线，现用 dsh-dev 容器）
```

## 发布与部署（维护者）

用户不克隆源库、不构建：`artifact` 模式下载 GitHub Release 里的构建物，`docker` 模式拉 Docker Hub
上的镜像，两者都由 CI 从 `horon.lock.json` 里锁定的同一个 commit 生成。

```bash
# 本地先自检（等价于 CI 做的事）
node scripts/assemble.mjs --repo ~/horon --out .build/a2 --platform win-x64 --wheels
node test/host-smoke.mjs && node test/artifact-smoke.mjs      # 只跑纯函数检查
```

完整链路（镜像工作流、构建物工作流、npm 发布、升级步骤、许可义务）见 [docs/deployment.md](docs/deployment.md)。

## 配置项一览

| key | 默认 | 说明 |
| --- | --- | --- |
| `mode` | 首次安装面板会问 | **面板只给两种**：`artifact` 显示为「正常启动（不用 Docker）」，`docker` 显示为「Docker 启动」。`spawn` / `url` 仍在代码里，供开发和接已有远端服务，不在面板上 |
| `dataDir` | `~/.horon` | **唯一的路径设置**。数据库、`.env`、构建物、tag 插件全部由它派生；两种运行方式共用 |
| `proxy` | `https://gh-proxy.com` | 下载代理，只作用于**构建物下载**（GitHub Release 取包）与 `docker pull` 命令本身。留空表示直连。**不会写进 `~/.docker/config.json`**：那份配置会被 Docker CLI 复制成每个容器的 `HTTP(S)_PROXY`，把容器自己的 API 流量也送去镜像站 |
| `autostart` | `true` | `false` 只挂插件，不拉起服务/容器 |
| `hooks` | `true` | `false` 只留 `horon` 工具，不挂钩子（也可用环境变量 `HORON_HOOKS=off`） |
| `skills` | `spawn` 模式外默认开 | 是否注册三个 horon skill |

由 `dataDir` 派生、**不需要手写**：

| 路径 | 用途 |
| --- | --- |
| `<dataDir>/horon.db` | SQLite 库；docker 模式下整个 `<dataDir>` 挂到容器 `/data`，所以两边是同一个文件 |
| `<dataDir>/.env` | API key / 代理。旧布局的 `<dataDir>/docker/.env` 在没有新文件时仍会被读取 |
| `<dataDir>/runtime/<commit8>-<platform>/` | 构建物解包目录，换版本解包到新目录，旧的可回滚 |
| `<dataDir>/tag_plugins/` | tag 插件；artifact 模式每次启动镜像进构建物的 `app/backend/tag_plugins`，docker 模式直接挂载。包自带的 `记忆入库` 由 `seed.js` 首启复制进来，用户自己的插件也放这里 |

开发/接入已有服务时才用：`root`（`~/horon`）、`python`、`url`、`host` / `port`（`127.0.0.1:8710`）。

## 模型路由与兜底

Horon 服务只调三个模型。默认值写死在上游 `backend/llm.py`，本插件通过 `docker/patch-llm.py` 把它们改成读环境变量（docker 模式的 `entrypoint` 与 spawn/artifact 模式的 `apply()` 都会打这个补丁，幂等）。设置页「设置 → Horon 服务」的「模型」与「兜底端点」两段写的就是这些值，**留空即用上游默认**，所以不配置时行为与上游完全一致。

| 用途 | 主用变量 | 端点变量 | 兜底变量 | 兜底默认 |
| --- | --- | --- | --- | --- |
| 起名 / 名字检查 | `HORON_NAMER_MODEL` | `HORON_CHAT_ENDPOINT` | `HORON_NAMER_FALLBACK_{BASE,MODEL,KEY}` | 无 |
| Jev 复筛（返回概率） | `HORON_JEV_MODEL` | `HORON_DECISIONS_ENDPOINT` | `HORON_JEV_FALLBACK_{BASE,MODEL,KEY}` | 无 |
| 书腰 / 节点名向量 | `HORON_EMBEDDING_MODEL` | `HORON_EMBEDDINGS_ENDPOINT` | **无** | — |

**兜底只在主用抛错时走**，主用正常时不产生额外调用。三条链路里只有嵌入刻意没有兜底：不同模型的向量维度可以相同而语义空间不同，静默切换会让 `search_semantic` 返回看似正常实则错误的结果。

**换嵌入模型必须重建全库向量。** 设置页「模型」段那个按钮调的是 `POST /api/embeddings/rebuild`，`GET /api/embeddings` 给出覆盖率、当前模型与进度。指向非 `openrouter.ai` 的端点（例如局域网 Ollama）时代码会去掉 OpenRouter 的零留存 `provider` 块、不强制要密钥（`HORON_LOCAL_API_KEY` 可选）；Ollama 的 `/v1/embeddings` 与 OpenRouter 同协议，换 URL 即可，不用适配器。

## License

插件本身 MIT。它下载的 Horon 服务是 Apache-2.0 **加一条附加条件**：向组织以外的人提供产品或服务
时必须显眼展示

```
This product uses Horon (https://github.com/Dataojitori/horon)
```

镜像与构建物里带 `app/NOTICE`，别删。
