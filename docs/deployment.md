# 部署方式：用户不碰源库、不构建

dsh-horon 把 Horon 服务当成**已发布的产物**来取用，而不是让用户克隆源库、装 venv、构建前端。
两种受管方式，产物都由 CI 从同一个锁定 commit 生成：

| 方式 | 用户侧前置 | 取什么 | 数据目录 |
| --- | --- | --- | --- |
| `artifact` | Python 3.12 | GitHub Release 里的 `horon-app-<platform>-<commit8>.tar.gz`，走 `proxy`（默认 `https://gh-proxy.com`） | `<dataDir>`，默认 `~/.horon` |
| `docker` | Docker | Docker Hub 上 `<image.name>:<tag>` | `<dataDir>`，挂到容器 `/data` |

`proxy` 只用于构建物下载与 `docker pull` 命令本身，**不写 `~/.docker/config.json`**。那份文件里的
`proxies.default` 会被 Docker CLI 复制成每个容器的 `HTTP(S)_PROXY`，把容器里的模型请求也送去镜像站，
表现为所有出网调用报 `Tunnel connection failed: 400`。需要代理的 pull 属于引擎：Linux 写 docker 服务
单元，Docker Desktop 用它自己的设置页。1.6.3 起插件发现残留的 `proxies.default` 会备份后删掉。
| `spawn`（开发用，不在面板上） | 本机 Horon 克隆 | 直接跑 `root/frontend/cli.py` | 克隆目录 |
| `url`（不在面板上） | 一个跑着的服务 | 只记地址 | — |

`<dataDir>` 是唯一要填的路径，其余全部由它派生：`horon.db`、`.env`、`runtime/<commit8>-<platform>/`、
`tag_plugins/`。这个目录里混着两种插件：

- **包自带的默认插件**（目前是 `记忆入库`，见 `tag_plugins/` 与 `seed.js`）：安装后第一次启动时，
  插件把文件从包里复制到 `<dataDir>/tag_plugins/`（已存在就不覆盖，用户改过的版本保留），
  再在库里 `create_concept` + `create_tag` 注册这个 Tag。两步都幂等，每次启动都跑一遍也不会变。
- **用户自己写的插件**：直接放进 `<dataDir>/tag_plugins/`。artifact 模式每次启动会把它镜像进
  构建物的 `app/backend/tag_plugins`，docker 模式则直接挂载同一目录。

所以 tag 插件既不在包外、也不在包内自动生效：**文件在包里，生效靠 `<dataDir>`**。

`artifact` 与 `docker` 共用同一个数据目录，所以随时换方式、换版本都不会丢记忆库；
`artifact` 的每个版本解包到 `~/.horon/runtime/<commit8>-<platform>/`，回滚就是把
`horon.lock.json` 的 commit 改回去。

## 唯一事实源：`horon.lock.json`

```jsonc
{
  "horon":    { "repo": "…", "branch": "master", "commit": "<40 位 SHA>" },
  "image":    { "name": "<命名空间>/horon-service", "tag": "1.0.0", "digest": "" },
  "artifact": { "release": "horon-<commit8>", "baseUrl": "…/releases/download/horon-<commit8>",
                "asset": "horon-app-{platform}-<commit8>.tar.gz", "sha256": { "win-x64": "…" } },
  "platforms": ["win-x64", "linux-x64", "linux-arm64", "macos-x64", "macos-arm64"]
}
```

插件在运行时读它：默认镜像名、构建物 URL、期望的 sha256 都来自这里。**运行时不联网查版本**，
也不会自动升级——升级是一次锁文件改动 + 一次发布。

## CI 四段

| 工作流 | 触发（`paths` 过滤） | 产物 |
| --- | --- | --- |
| `.github/workflows/ci.yml` | push main / PR | 语法、`horon.lock.json` 断言、市场条目版本一致、`test/host-smoke.mjs`、包内容 |
| `.github/workflows/image.yml` | `horon.lock.json` / `docker/**` / `scripts/**` / `horon_web_app.py` / `artifact.js` | 多架构镜像推 Docker Hub，然后拉下来跑 `/api/cli` 与 `/api/hook/Stop` 的契约冒烟 |
| `.github/workflows/release.yml` | `horon.lock.json` / `scripts/**` / `horon_web_app.py` / `docker/requirements.lock.txt` | 五个平台的 `horon-app-*.tar.gz` + `.sha256`，发 GitHub Release，并把 sha256 汇总到 job summary |
| `.github/workflows/publish.yml` | 推 `v*` 标签（或手动派发到 tag ref） | 从锁定 commit 同步 `skills/` 后 `npm publish`（带 provenance） |

**只改插件 js 时 image 与 release 不该触发**，那是正确的路径过滤；改了 `horon_web_app.py` 或 `docker/**`
则必须同时 bump `horon.lock.json` 的 `image.tag`，否则镜像不重建、docker 模式仍跑旧代码。

四段都不在插件仓库里存源库代码：`release` 与 `image` 都用 `actions/checkout` 或
`git fetch --depth 1 origin <SHA>` 把锁定 commit 取进构建环境。`scripts/assemble.mjs` 是唯一的
组装器，镜像和构建物因此看到同一棵树。

## 构建物里有什么

```
horon-app-<platform>-<commit8>.tar.gz
  manifest.json             plugin 版本、horon commit、平台、文件数
  app/                      HORON_ROOT
    backend/  frontend/  .agents/skills/{horon-cli,horon-circuit,horon-plugin}
    horon_web_app.py        /api/cli 与 /api/hook/* 的桥（跟插件版本走）
    run_gateway.py  requirements.txt  LICENSE  NOTICE  opencode.json
    web/dist/               打包好的控制台
  wheels/                   该平台的 python 轮子（离线安装用）
  requirements.lock.txt     锁定的依赖版本
  bootstrap.py              建 venv + 离线装依赖 + 写 .ready.json
```

`bootstrap.py` 是幂等的：第二次启动只看 `.ready.json` 的指纹就跳过。没有 `venv` 模块的机器
（某些精简 Debian）会退到 `app/vendor`，插件把该目录放进 `PYTHONPATH`。

平台要求：`wheels/` 按平台预下（Windows x64、Linux x64/arm64、macOS x64/arm64）。Linux 包里的
numpy 只提供 `manylinux_2_28` 轮子，所以 Linux 构建物要求 **glibc ≥ 2.28**（Debian 10+ /
Ubuntu 20.04+ / 主流发行版）；Python 3.12 本身已经隐含这个下限。`pip download` 一旦指定
`--platform` 就不再走兼容列表，因此每个平台都得把可接受的标签列全，否则会出现「某个包突然
找不到匹配版本」。

## 插件侧执行顺序

1. 挂载时若 `mode` 为空且本机没有 `~/horon` 克隆 → **不启动任何东西**，面板显示「先选一种运行方式」。
2. 选 `artifact`：`POST /dsh-horon/_dsh/provision` → 下载 → 校验 sha256 → 解包 → bootstrap；
   日志走 `/provision-log`，与 docker 部署的日志同一个查看器。
3. 选 `docker`：`POST /dsh-horon/_dsh/deploy` → `docker pull` → 替换同名容器 → 等 `/api/sessions` 就绪。
4. 保存 `mode` 会改写 profile patch 并重挂插件，重挂时 artifact 已就绪 → 直接 spawn。

## 升级流程（维护者）

```bash
# 1. 选新的上游 commit
git -C ~/horon fetch && git -C ~/horon log --oneline -5

# 2. 改 horon.lock.json 的 commit（release / baseUrl / asset 里的 {commit8} 会自动跟着变）
# 3. 本地先自检一遍再推
node scripts/assemble.mjs --repo ~/horon --out .build/artifact --platform win-x64 --wheels --build-web
node test/host-smoke.mjs
#   只想验证前端复制/目录布局时可以跳过 npm：--web-dist <已构建的 dist 目录>
# 4. 改版本号（有新功能走 minor），再 node scripts/market-entry.mjs 重生成市场条目
# 5. 推 main：image 与 release 两个工作流分别出镜像与构建物
# 6. 打标签发 npm：git tag -a vX.Y.Z && git push origin vX.Y.Z
#    打之前先 git log -1 --format=%s 确认 HEAD 不是 chore(lock) 那类 [skip ci] 提交，
#    否则 tag push 会被整份跳过、publish 不触发（救法：gh workflow run publish.yml --ref vX.Y.Z）
```

**sha256 不用手填**：`release.yml` 的 `record digests in the lock file` 跑 `lock-sync.mjs digests`，
有变化就自己 `git commit -m "chore(lock): record artifact digests [skip ci]"` 推回 main；
`image.yml` 同款记镜像名。两个 workflow 的 build job 都带
`if: !startsWith(head_commit.message, 'chore(lock)')`，回写的那次不会再触发一轮。

`docker/requirements.lock.txt` 直接用上游仓库根目录那份（uv compile、universal、py3.12）；
换 commit 时重下一份，`image.yml` 的冒烟会替你把「装不上/起不来」挡在发布之前。

## 上架市场

市场索引是静态 JSON（例如 `awesome-dsh-plugin.com/plugins.json`），格式由
`@deepseek-ai/dsh-plugin-market-index` 校验：条目要给 `name`、`versions[]`（每个版本带
`registry` 版本号或固定提交的 `git+https`）、`engines.dsh`、以及中英文描述与分类。
**别手写这份 JSON**：先用 `parseMarketIndex` 校验，再提 PR 或让索引生成器跑一遍。
npm 已发布是前提——市场里点「安装」最终就是 `pnpm add <name>@<version>`。

`package.json` 这边要成立的条件：`private` 已去掉、`files` 只列运行时必需文件、
`engines.dsh` 覆盖目标版本。`npm pack --dry-run` 现在是 26 个文件 / 约 108 kB，构建上下文与上游源码都不在里面。
**新增运行时文件必须同时加进 `files`**：`docker/patch-llm.py` 就漏过一次——代码写了、测试过了，但没进包，
`npm pack --dry-run` 的文件数才露出来。

## 许可

上游 Horon 是 Apache-2.0 **加一条附加条件**：把它（或衍生作品）用在给组织以外的人使用的产品或
服务里，必须在显眼位置显示

```
This product uses Horon (https://github.com/Dataojitori/horon)
```

镜像与构建物都带 `app/NOTICE`；插件 README、npm 页面和市场条目也写了这句。分发镜像即触发该条件，
不要删。

## 在 headless（autoloop）下

`mode` 的四种取值与 Web 无关：`url` 和 `docker` 在 headless 里最好用，因为服务和库都在插件进程之外，
每一轮新起的 dsh 进程只负责读写。

插件在 headless 下少挂两样东西——控制台路由（`/dsh-horon/`）与 skills provider——它们都是通过
`ctx.inject` 申请的，headless 不提供 `webServer` / `connection` / `skills`，于是自动跳过。剩下三样照常：
`horon` 工具、记忆策略的 system-prompt 段、以及 `agent/pre-step` 等生命周期钩子。`test/host-smoke.mjs`
第 9 段就是拿一个没有这三个服务的 ctx 跑 `apply()`，锁住这个不变量。

编排器侧的注意点只有一条值得写进部署文档：**每轮都是新进程**，Horon 的会话状态靠编排器传同样的
`--session-id` 才连续；换号就意味着 turn 级传感器每轮从零开始。
