# pi-remote-exec

让 pi 的内置工具在远端真实执行，agent 完全无感。

## 是什么

pi 会话（大脑 / system / 上下文）留在本地，但 `bash` / `read` / `write` / `edit`（以及可选启用的 `ls` / `find` / `grep`）的**真实执行**落到远端机器：真实 fork/exec、真实文件系统与网络。

agent 以为自己在调本地工具，实际每条命令都落在远端的 CPU 上。

## 验收标准

agent 敲的命令，是不是真的在远端 CPU 上跑。

## 机制（已在 pi 源码中逐点验证）

pi 的每个文件/命令工具都暴露一层**可插拔的 Operations 接口**，官方注释原文就是：

> *"Pluggable operations for the bash tool. Override these to delegate command execution to **remote systems (for example SSH)**."*

`read` / `write` / `edit` 的注释一字不差。也就是说，**"把执行委派到远端"是 pi 官方预留的缝**，不是 hack。

于是本扩展只做一件事：**用 pi 自己的工厂函数重建工具，但注入远端 Operations**——

```ts
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";

const bash = createBashToolDefinition(cwd, { operations: remoteBashOperations });
pi.registerTool(bash);   // 同名注册 → 整体顶掉内置 bash
```

因为 schema、prompt snippet、guidelines、TUI 渲染器、execute 逻辑全部来自 pi 自家 `createBashToolDefinition`，**与内置工具逐字节一致，零漂移、零重写**；唯一变化是底层 I/O 经 SSH 落到远端。pi 的工具注册表按工具名用扩展定义覆盖内置定义（`agent-session.ts` 的 `_refreshToolRegistry`），所以 agent 看到的还是那个熟悉的 `bash`。

### 数据流

```
pi execute ──> resolveSpawnContext(ctx.cwd) ──> ops.exec(command, cwd, {onData, signal, timeout})
                                                      │  (本扩展的远端实现)
                                                      ▼
                                     ssh <host> "cd <cwd> && <command>"
                                                      │  stdout/stderr 流式 → onData
                                                      ▼
                                          { exitCode } 回传 pi 内置逻辑
```

`abort` / `timeout` 以 pi 内置约定的 `Error("aborted")` / `Error("timeout:<s>")` 抛出，信号终止按 `128+signal` 上报，与本地实现语义对齐。

## 配置（环境变量；可选，也可由 `/remote-exec on` / `--remote-exec` 提供 host）

| 变量 | 说明 | 示例 |
|---|---|---|
| `PI_REMOTE_EXEC_HOST` | **必填**。SSH 目标：`user@host` 或 ssh config 别名 | `dev@192.168.1.50` |
| `PI_REMOTE_EXEC_SSH_ARGS` | 可选。追加的 ssh 参数（支持单/双引号与反斜杠转义，可含空格） | `-i "/my keys/id" -o "ProxyCommand=ssh -W %h:%p jump"` |
| `PI_REMOTE_EXEC_PATH_MAP` | 可选。A/B 机路径前缀映射（用于 cwd **和文件路径**；支持 `/` 与 `\` 混用并自动规范化，如 `C:\work=/work`） | `/home/a=/home/dev,/data=/mnt/data` |
| `PI_REMOTE_EXEC_SHELL` | 可选。远端执行命令所用的 shell；`login` = 强制用登录 shell（关闭自动探测）（见下方 musl 说明）。Windows B 装了 Git Bash 会**自动探测、无需设置**；显式设置则覆盖自动探测。**注意：env 是全局的**——按机器区分用 `~/.pi/pi-remote-exec/config.json`（见下） | `bash` |
| `PI_REMOTE_EXEC_BACKEND` | 可选。文件操作后端：`auto`（默认，探测）\|`posix`\|`powershell` | `powershell` |
| `PI_REMOTE_EXEC_POWERSHELL` | 可选。远端 PowerShell 可执行名/路径（默认 `powershell`） | `powershell.exe` |
| `PI_REMOTE_EXEC_PI_ENV` | 可选。是否转发 pi 的会话契约变量（默认开）；`0`/`false`/`off` 关闭 | `0` |
| `PI_REMOTE_EXEC_ENV` | 可选。额外显式传给远端命令的环境变量：`KEY=value` 直接设，裸 `KEY` 表示从 pi 进程环境转发（不存在则不设），逗号分隔 | `NODE_ENV=development,HTTP_PROXY,GIT_AUTHOR_NAME` |
| `PI_REMOTE_EXEC_SSH_CONFIG` | 可选。`/remote-exec ls` 读取的 ssh config 路径（默认 `~/.ssh/config`；仅影响别名列表，不影响 ssh 实际解析） | `~/.ssh/config` |

默认（未设 `PI_REMOTE_EXEC_HOST`、未传 `--remote-exec`、未执行 `/remote-exec on`）扩展不注册任何工具，保持内置本地行为——**默认惰性、手动开启**。

### 目标管理器：命名目标 + 档案（tmux 式）

**核心：目标 = 命名实体，不是临时敲的 host 串。** 你的 ssh config（`~/.ssh/config` 的 `Host` 别名）是**传输层地址本**（win11 怎么到达：IP/端口/密钥/代理）；扩展的**档案**（`~/.pi/pi-remote-exec/config.json`）是 **pi 行为层**（pi 在该目标上怎么干活：工作目录/shell/后端/路径映射）。一个别名串两层，**日常只需一个词**：

```bash
pi --remote-exec win11        # 一个词。无 env、无 pathMap、无转义（全局装了扩展时连 -e 都不用）
pi --remote-exec win11 -c     # 续 win11 的会话
# 会话内：
/remote-exec ls               # 列全部目标：ssh 别名 + 到达方式(HostName/User/Port) + 档案(backend/shell/cwd，标显式/自动)
/remote-exec setup win11 backend=powershell remoteCwd=C:/Users/a1/pire-work   # 一次性配置落盘（键=值）
/remote-exec win11            # 裸别名 = on win11（开启）
/remote-exec off              # 回本地
```

**档案文件**：`~/.pi/pi-remote-exec/config.json`（`PI_REMOTE_EXEC_HOME` 可覆盖目录）。这是扩展专属目录（`~/.pi/` 下、pi 原生 `agent/` 的兄弟目录）——**不往 `~/.pi/agent/` 撒任何文件**（pi 官方无「扩展数据目录」约定，故自建）。背景详见 git 历史；简言之：env 是全局的（给一台设会污染其他），档案是按目标的：

```json
{
  "hosts": {
    "win11":  { "remoteCwd": "C:/Users/a1/pire-work", "shell": "auto" },
    "debian": { "pathMap": { "/data": "/mnt/data" }, "backend": "auto" },
    "pve":    { "sshArgs": "-p 2222", "shell": "login" }
  }
}
```

- **键** = 你原样输入的别名/host 串（`/remote-exec` 、`--remote-exec`、`PI_REMOTE_EXEC_HOST` 里写什么就是什么）。
- **字段**：
  - `remoteCwd`：B 上的工作目录——激活时把会话 cwd 映射到它（**替代那一坨 `PI_REMOTE_EXEC_PATH_MAP` env**；最常用）。
  - `pathMap`：`{ "A前缀": "B前缀" }` 多项目映射（与 env 的 pathMap 合并，同前缀档案胜）。
  - `shell`（`login`/`auto`/路径）、`backend`（`auto|posix|powershell`）、`powershell`（数据面 PS 可执行名）、`sshArgs`（同 env 语法）。
- **优先级：档案 > 全局 env > 自动探测**（按字段覆盖；`pathMap` 是合并）。
- `shell: "auto"` 选择顺序：POSIX → 登录 shell `command -v bash`；Windows → Git 标准安装路径 → PATH 里的 `bash`（**排除 WSL 启动器** `System32\bash.exe`）。
- **首次使用**：`/remote-exec <别名>` 无档案也能开（默认值）；若会话 cwd 在 B 上不存在，bash 会报错并提示 `/remote-exec setup <host> remoteCwd=<remote-path>`——设一次就落盘，下次一个词。
- `/remote-exec ls` 读 `~/.ssh/config`（`PI_REMOTE_EXEC_SSH_CONFIG` 可覆盖）列**全部目标**：别名 + 到达方式（HostName/User/Port）+ 档案（backend/shell/cwd，各标显式/自动）；激活时 `pi.appendEntry` 给会话打目标标签（会话可追溯，不发模型）。
- 文件坏了只警告不中断；`status`/激活报告显示 shell 来源 `(host-config)`/`(env)`/无后缀=自动。
- 真机验证（win11）：档案指向不存在路径 → 命令打到该路径（覆盖生效）；显式 Git Bash → 正常；裸别名/`ls`/`setup` 均在 smoke-extension 覆盖。

### 无痕提示词（把 pi 原版提示词的机器输入换成 B 的）

不新增 section、不改措辞——只把 pi 原版 `buildSystemPromptSections()` 里「从本机派生」的输入，用 SSH 从 B 取回等价物，通过 `before_agent_start` 修改 `event.systemPromptOptions` 的**原版字段**：

| 原版字段 / section | 来源（改为 B） | 实现 |
|---|---|---|
| `cwd` → `<cwd>` | pathMap 后的远端会话 cwd | `opts.cwd = mapPath(...)` |
| `contextFiles` → `<project_context>` | 按 pi 原版规则在 B 上找 AGENTS.override.md / AGENTS.md / AGENTS.MD / CLAUDE.md / CLAUDE.MD（B 的 agent dir 全局 + 从 cwd 向上，外层→内层），内容与 B 路径原样带回 | `src/remote-profile.ts` |
| `skills` → `<skills>` | 按 pi 原版 skills 发现规则在 B 上找（`$AGENT_DIR/skills`、`~/.agents/skills`、`<cwd>/.pi/skills`、`<cwd>/.agents/skills`；目录含 SKILL.md 即视为 skill root 不再递归；frontmatter 解析复用 pi 的 `parseFrontmatter`），`<location>` 是 B 路径 | 同上 |
| `docs` / `rules` / `tools` / `model` | 原样不动 | 工具工厂保证逐字节一致；`PI_*` 已转发 |

- 采集时机：激活时（`/remote-exec on` / `--remote-exec` / env）走一次 SSH 拉取 profile；`before_agent_start` 里按当前会话 cwd 校验/懒取；失败则降级不覆盖并警告。
- 尊重 pi 自己的开关：`--no-context-files`（`-nc`）时不注入远端 context，`--no-skills`（`-ns`）时不注入远端 skills。
- 效果（真实 pi 端到端断言）：prompt 里 `<cwd>` = 映射后的 B 路径、`<project_context path="B/...">` 是 B 的 AGENTS.md、`<skills>` 是 B 的 skill 且 location 是 B 路径、A 的 skills/全局 AGENTS.md 不出现；工具仍落到 B。
- 双后端支持：POSIX（base64 行协议）与 PowerShell（同一行协议）。

### MCP 远端化（MCP 服务器也跑在 B 上）

激活时通过 SSH 把 B 的 MCP 配置取回并用官方 `pi.registerMcpServer()` 注册（不自造工具、不造 prompt 段落）：

- **配置来源**：B 的用户级 `$PI_CODING_AGENT_DIR/mcp.json`（或 `~/.pi/agent/mcp.json`）+ 项目级 `<cwd>/.pi/mcp.json`，按 pi 原版规则合并（项目同名条目整体替换；只含 enabled/exposure/toolExposure 的条目仅覆盖这三项）。
- **stdio 条目** → 重写为 `ssh <host> "cd <B 的 cwd> && exec <command> <args...>"`：服务器进程真正在 B 上拉起（e2e 断言进程在 B 写了 proof 文件）。`~/` 展开为 B 的 `$HOME`；`env` 在 B 上 export（`$VAR`/`$(...)` 留给 B 的 shell 展开）；包装连接不用 ControlMaster（长连接不能被 mux master 退出带走），带 `BatchMode=yes`。
- **http 条目**：url 指向 B 的 loopback（localhost/127.0.0.1/::1）时自动开 `ssh -N -L` 隧道并把 url 改写到本地端口；LAN/公网 url 原样注册（连接进程仍在 A，但服务在 B——属网络拓扑，扩展不越俎代庖）。
- **A 优先**：pi 中 mcp.json 同名服务器优先于扩展注册的，名字与 A 本地 mcp.json 冲突的条目直接跳过（注册了也是死代码）。想让 MCP 全部来自 B：pi 启动加 `--no-mcp`（此时 A 不加载任何 MCP，B 的成为唯一来源）。
- 失败降级为警告（不影响其他工具）；`/remote-exec off` 与 `session_shutdown` 时注销服务器并关隧道。
- 测试：`smoke:mcp` 37 项（合并/规划规则 + SSH 集成：A 优先跳过、隧道连通、stdio 进程确在 B 运行）；e2e 场景 7 用真实 pi 断言 `mcp__*` 工具可见且调用落 B。POSIX/PowerShell 双后端全绿。

### 边界：哪些在 B，哪些在 A

远程执行覆盖的是**机器环境**（命令、文件、工具链），不是**大脑**。分清楚就不算漏：

- **在 B（真远程）**：7 个机器工具 `bash/read/write/edit/ls/find/grep`（Operations 全部走 SSH，命令在 B 的 CPU 上跑）；B 自己的 `mcp.json` 服务器（经 ssh 包装，进程在 B）。
- **在 A（大脑侧，正常）**：模型与 pi 本体；`codemode` 的 QuickJS 沙箱（文档明确：无 Node/fs/网络/计时器，只能通过 `tools.*` 调工具）——它写代码在 A，但实际动作仍走上面那 7 个远程工具；A 自己的 `~/.pi/agent/mcp.json` 服务器（外部能力订阅，如搜索/文档/浏览器/agentlink，属于 A 的工具配置而非目标机器的环境）。
- **唯一要认账的边界**：A 的 MCP 用的是 A 的网络/本地（playwright 用 A 的 Chrome 与 profile、loopback http 指向 A 的 localhost）。要让某个服务在 B 侧跑（例如用 B 的浏览器或 B 的 localhost 服务），就在 B 的 `mcp.json` 里配同款，扩展会把它包装到 B 上。
- 「敲的命令真在 B 的 CPU 上跑」这条验收标准不受影响：机器工具全在 B；codemode 只是个调工具的外壳；MCP 是外部服务订阅。

### 环境变量政策（只在明确契约上转发，绝不透传 A 的 env）

- **B 自己的登录环境是权威**：远端命令天然继承 sshd 登录 shell 的环境（`PATH`/`HOME`/`USER`/`LANG`/`TMPDIR`…都是 B 的）。不探测、不枚举、不镜像 A 的 env。
- **A 的 `process.env` 绝不整包转发**：A 的 `PATH`、`SSH_AUTH_SOCK`、云凭证/API key、本地路径在 B 上没有意义且会泄露。
- **转发 pi 会话契约变量**（默认开，`PI_REMOTE_EXEC_PI_ENV=0` 关）：`PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL`。取值来自 pi 传给 `exec` 的 `env` 参数（因此尊重 `exposeSessionEnvironment: false` 与 `spawnHook`），`PI_SESSION_FILE` 走 `pathMap` 映射。原因：pi 的 bash guideline 原文承诺模型可以读 `PI_*`，不转发就是零感知漏洞。
- **显式白名单** `PI_REMOTE_EXEC_ENV`：`KEY=value` 直接设；裸 `KEY` 表示“A 有就转发、没有就不设”。优先级：`envSet` > `envForward` > pi 会话变量。
- 其他一概不传（包括 `PI_REMOTE_EXEC_*` 自身配置变量）。

### 能力探测（对 agent 不可见）

首次调用时扩展会在远端跑一次探测（`uname -s`、`$SHELL`、`command -v bash`、`command -v rg`；Windows 侧用 PowerShell 标记探针）并缓存结果；`session_start` 时会把结果报告给用户（`[os=… shell=… backend=… rg/no-rg]`），远端缺 `rg` 时给警告：
- 远端有 `bash` → 自动以 `bash -c '<command>'` 执行 `bash` 工具命令（拿到完整 bash 语义）；
- 没有 `bash`（如 Alpine 未装）→ 回落到登录 shell；
- 设 `PI_REMOTE_EXEC_SHELL=<path>` 可显式指定，`PI_REMOTE_EXEC_SHELL=login` 关闭自动探测。

### 连接复用（ControlMaster）

默认给 ssh 加 `ControlMaster=auto` + `ControlPersist=60`（socket 在 `$TMPDIR/pire-<hash>.sock`），
第一次调用建立连接，之后每次工具调用跳过 TCP/认证握手：实测容器上 **0.15–0.19s → 0.01–0.02s/次**。
`PI_REMOTE_EXEC_SSH_ARGS` 里自带 `-o ControlMaster=...` 时以用户参数为准（OpenSSH 先出现的选项生效）。
扩展在 `session_shutdown` 时会 `ssh -O exit` 关闭 master 并移除 socket（不留下 lingering ssh 进程）。

### 文件操作（read / write / edit）

`read` / `write` / `edit` 同样用 pi 自家工厂重建 + 注入远端 Operations，全部只用 **POSIX 可移植原语**
（`cat`、`mkdir -p`、`test -r/-w/-e`、`head -c`），busybox 自带 → 远端零部署：
- 读：`cat <path>` 直接捕获原始字节（无 PTY，字节不转换）
- 写：本地经 stdin 管道送入，远端 `cat > <path>`（字节精确，含 CRLF / 二进制）
- 存在性/权限：`test -e/-r/-w`，失败按 Node 语义抛带 `.code` 的错（`ENOENT`/`EACCES`/`EISDIR`），
  `edit` 工具据此显示 `Error code: ENOENT`
- 路径：`PI_REMOTE_EXEC_PATH_MAP` 同时作用于文件路径与 cwd
- 注：`createReadStream` 未实现（pi 自动退回 `readFile`，输出一致，仅少流式内存优化）；
  `detectImageMimeType` 仅对图片扩展名做远端嗅探以省掉每次文本读的额外往返

### Windows / PowerShell 后端（数据面）

原生 Windows 的 OpenSSH 默认登录 shell 是 cmd/PowerShell，没有 POSIX userland；因此 `read`/`write`/`edit`/`ls` 有第二套后端：

- **触发**：能力探测的 POSIX 探针拿不到 `uname` 时，再发一条 PowerShell 标记探针（`powershell -NoProfile -NonInteractive -EncodedCommand <b64>`）；命中则 `os="Windows"`、`backend="powershell"`。也可用 `PI_REMOTE_EXEC_BACKEND=posix|powershell` 强制。
- **`-EncodedCommand` 传 base64(UTF-16LE)**：整条脚本只有 `[A-Za-z0-9+/=]`，无论远端登录 shell 是 cmd.exe、PowerShell 还是 Git Bash 都能原样执行，绕开引号与换行地狱。
- **脚本全用 Windows 自带 .NET API**：`[IO.File]::ReadAllBytes/WriteAllBytes`、`[IO.Directory]::CreateDirectory/GetFileSystemEntries`、`Test-Path -LiteralPath`；文件字节以 base64 走 stdout/stdin，不受控制台代码页影响。零部署（Windows 自带 PowerShell 5.1+，只需开 OpenSSH Server 可选功能）。
- **已验证范围**：PowerShell 脚本经 `ssh localhost` → `powershell -EncodedCommand`（Linux 上的 pwsh 7.7.1）跑完整 19 项文件检查 + 43 项扩展检查全绿（`PIREMOTE_TEST_BACKEND=powershell PIREMOTE_TEST_PWSH=/tmp/pwsh-portable/pwsh node test/smoke-file-ops.ts`，53 项）。**尚未在真机 Windows 上跑过**——自动探测 Windows 的分支、Windows ACL/路径分隔符/盘符与 OpenSSH-for-Windows 的默认 shell 行为仍待真机验收。
- **命令面 `bash` 在原生 Windows 仍不可用**（没有 bash；除非装 WSL/Git Bash）。数据面已通，命令面要等 POSIX 层或平台配对方案。

### musl / 精简镜像（Alpine 等）注意

在 Alpine/musl 这类精简镜像上，登录 shell 是 busybox `ash`，
**不支持 bash 专有语法**（数组 `a=(...)`、`[[ ]]`、进程替换 `<(...)`、`{1..3}` 展开等），pi 的 `bash`
工具若敲出这类语法会报 `syntax error`。常用 POSIX 工具（ls/grep/find/sed/awk/tar…）busybox 都自带，不受影响。

解法：**远端装 bash**（Alpine：`apk add bash`），扩展会自动探测到并改用 `bash -c '<command>'`；
`read`/`write`/`edit` 的 shell 脚本是纯 POSIX，无 bash 也能工作（已在卸掉 bash 的容器上验证）。

已在 `alpine:3.20`（musl）容器实测：装有 bash 时自动使用 bash（数组/`[[ ]]`/`${v//x/Z}` 全过）；
卸掉 bash 后探测到 `hasBash=false` 并回落到 ash，文件操作检查仍全绿。

## 使用（默认不启用，手动开启）

远端机器只需跑着 `sshd`（`read`/`write`/`edit`/`ls`/`find`），**无需安装任何 daemon / 运行时**。
扩展装好后**默认完全惰性**：不注册任何工具、不改动任何行为、不打扰会话；只有手动开启才会接管。

pi 扩展的加载形式（都支持）：

| 形式 | 说明 |
|---|---|
| 全局自动发现 | 把 `package.json` + `src/` 放进 `~/.pi/agent/extensions/pi-remote-exec/`（`package.json` 的 `pi.extensions` manifest + `/reload` 热重载） |
| 项目本地 | `.pi/extensions/pi-remote-exec/`（只在该项目生效） |
| 单次加载 | `pi -e /path/to/pi-remote-exec/src/index.ts`（不改任何配置） |
| 包安装 | `pi install ./pi-remote-exec`（或 git/npm 源），`pi config` 里可按包开关 |

**开启远程执行的几种手动方式**（任选其一，按会话生效、不写盘）：

```bash
# 1) 会话内随时开关（推荐交互使用）
/remote-exec on user@host [ssh args...]     # 立即接管 7 个工具并探测报告
/remote-exec status                          # 查看当前状态（含 os/shell/backend/rg）
/remote-exec off                             # 恢复本地内置工具 + 关闭 ssh master

# 2) 仅本次启动开启（命令行 flag，替换 env 的 HOST）
pi --remote-exec user@host

# 3) 环境变量启动时开启（适合脚本/测试）
PI_REMOTE_EXEC_HOST=user@host pi
PI_REMOTE_EXEC_HOST=user@host pi -e /path/to/pi-remote-exec/src/index.ts
```

`/remote-exec on <host> [ssh args...]` 里的额外参数会作为 ssh 参数（覆盖 `PI_REMOTE_EXEC_SSH_ARGS`），
其余设置（`PI_REMOTE_EXEC_PATH_MAP` / `_SHELL` / `_BACKEND` / `_POWERSHELL`）仍从环境读取。
`off` 会用 pi 自家工厂重新注册不带远端 operations 的同名定义，工具行为与内置完全一致，并 `ssh -O exit` 关闭连接复用。

### 日常怎么分发 / 怎么用（操作指南）

**核心原则：默认全本地，按会话显式开启。** 扩展装好后什么都不做；哪个会话要落到哪台 B，由你在那个会话里说了算——
没有全局开关、没有自动猜测、不会误连。

```bash
# 今天的日常：
pi                          # 普通本地会话（扩展惰性，零影响）
pi --remote-exec win11      # 这个会话的 7 个工具 + prompt 输入 + MCP 全部落 win11
pi --remote-exec debian     # 另一个会话落 debian——两个会话互不干扰，可同时开

# 会话中途切换：
/remote-exec on win11       # 接管
/remote-exec status         # 我在跟哪台机器说话？[os/shell/backend/rg]
/remote-exec off            # 回本地

# 脚本/CI：
PI_REMOTE_EXEC_HOST=win11 pi --print "..."
```

**路由表就是你现有的 ssh config**：`win11`/`debian`/`pve` 这些别名直接当 host 用——HostName/端口/用户/密钥全部复用
`~/.ssh/config`，不需要第二套配置。需要额外 ssh 参数时 `/remote-exec on <host> -p 2222 ...` 直接追加。

**谁看得见、谁看不见**：
- **用户看得见**：激活时的能力报告通知（`→ win11 [os=Windows shell=gitbash backend=powershell no-rg]`）+ `/remote-exec status`。
- **agent 看不见**（零感知）：工具 schema/prompt/渲染器与 pi 本地逐字节一致，模型不知道自己跑在远端，也不需要知道。

**每台 B 自动适配，无需逐台配置**：
| B 机类型 | 数据面 | 命令面 |
|---|---|---|
| Linux/macOS（有 bash） | POSIX 原语 | 自动 `bash -c` |
| Alpine/musl（无 bash） | POSIX 原语（busybox） | 自动回落登录 shell（ash）；装 bash 后自动升级 |
| **Windows（装了 Git Bash）** | PowerShell 后端（自动） | **自动探测 Git Bash**（标准安装路径 + PATH，排除 WSL 启动器），零配置 |
| Windows（无任何 POSIX shell） | PowerShell 后端（自动） | 抛清晰指引错误（装 Git Bash/WSL 或设 `PI_REMOTE_EXEC_SHELL`） |

全局 env（`PI_REMOTE_EXEC_SHELL` 等）只在需要覆盖自动探测时才设——多目标环境（win11+debian 混用）下**不要**设全局 shell，
让每台 B 自己探测；真要按机器指定（比如多个 bash 选哪个），用扩展专属目录里的 `~/.pi/pi-remote-exec/config.json`（见上面「Per-host 配置」；`/remote-exec status` 关闭时也会显示这个路径）。

### `grep` 远端化（execute 覆盖，按 pi 文档指引）

pi 的 grep 工具**搜索进程本身没有 Operations seam**（`GrepOperations` 只有 `isDirectory`），pi 源码注释明确写着 *"to search a remote system, override the tool's execute()"*。本扩展照此办理：

- 保留 pi 官方 `createGrepToolDefinition` 的**全部元数据**（schema/description/promptSnippet/guidelines/渲染器逐字节一致），**只替换 `execute()`**；
- 远端通过 SSH 执行真正的 `ripgrep`（`rg --json …`），本地按 pi 的解析/格式化逻辑（`src/remote-grep.ts`，与 pi `grep.ts` 一致：JSON 事件解析、match/context 行、match limit、行长截断、50KB 截断提示、details）；
- **要求远端有 `rg`**（ripgrep 是单文件静态二进制，容易装；缺失时明确报错 `pi-remote-exec: ripgrep (rg) not found on the remote host`）；
- **双后端支持**：POSIX 后端把 `rg` 作为 SSH 子进程流式读取、触发 match limit 时立刻 kill；PowerShell 后端用 `-EncodedCommand` 调 `& rg @a`（数组字面量参数，无引号问题），一次性取回输出再按同一套逻辑格式化（结果一致，只是少了提前终止）；两边缺 `rg` 都明确报错 `pi-remote-exec: ripgrep (rg) not found on the remote host`；
- 同样 `defaultActive: false`（opt-in）。测试与 pi 本地 grep 逐行对比：8 组查询（literal / ignoreCase / glob / context / 子目录 / 单文件 / 无匹配）输出与 details 完全一致（仅 rg 并行遍历顺序不确定，按排序后比较）；POSIX 与 PowerShell 双后端均通过。

### `codemode` 无需额外代码即可远端执行（已验证）

pi 的 `codemode` 工具把模型写的 JS 跑在**本地 QuickJS 沙盒**里，脚本通过 `tools.bash(...)` / `tools.read(...)` / `tools.write(...)` / `tools.edit(...)` 调工具——这些调用走的是 pi 的工具注册表，也就是本扩展注册的远端定义。因此 codemode 脚本里的工具调用**自动落到远端**，不需要我们改 codemode：

- 真实验证：`pi --print --tools +codemode` + mock LLM 发出一个 codemode 调用，脚本内 `tools.write` → `tools.read` → `tools.bash` 全部在 B（alpine musl 容器）执行：结果含容器 hostname、`CODE_READ=CODE_WRITE_OK`，ssh 影子校验 B 上 `codemode-written.txt` 落盘（见 `test/integration-pi-e2e.ts` 场景 2）。

## 已知边界（pi 自身 seam 的限制）

- **中止/超时在 ControlMaster 下曾「假死」**（真机 Win11 发现，已修）：杀掉 ssh 客户端后，fork 出的 mux 常驻进程会继续持有 stdio 管道与远程通道直到远程命令自然结束——`close` 事件因此挂起几分钟，表现为「按 Esc 中止不了回合」。修复：强制终止（abort/timeout）改在 `exit` 事件收敛（不等管道 EOF），并顺手 `ssh -O exit` 拆掉 mux master。回归断言：abort 必须 <2.5s 返回（旧测试不计时，bug 潜伏了很久）。
- **Windows 远端孤儿进程**（OpenSSH-for-Windows 限制，未修）：连接断开/中止后，win11 的 sshd **不回收进程树**（实测 cmd→powershell→bash→find 链在连接死后存活 35+ 分钟）。本端已做到极限（杀 ssh + 拆 master），但远程树只有 Windows 侧能杀。缓解：中止后在 B 上 `tasklist` 检查；根治等 M3 持久 helper（远程侧原生管进程树）。POSIX 远端无此问题（sshd 断连即杀）。

- **`find` 已远端化**（走 `FindOperations.glob` seam）：不依赖远端 fd。与本地 fd 的行为差异：不解析 `.gitignore`（工具在自定义 glob 路径下只传固定 ignore `**/node_modules/**`、`**/.git/**`），结果顺序为远端遍历顺序（工具输出不再排序）。
- **Windows 原生远端**：数据面已**真机验收**（Windows 11 24H2 / build 26100，OpenSSH for Windows，默认 shell cmd.exe，GBK 代码页，PowerShell 5.1 + pwsh 7.6.7）：能力探测自动选 PowerShell 后端；write/read 字节精确（中文+emoji，base64 传输免疫代码页）、edit、ls、find、pathMap（Linux 路径→盘符）、ENOENT/EISDIR 错误保真全部通过。验收中修复两个真机独有 bug（PowerShell `WriteLine` 的 CRLF 污染 readdir 条目名；.NET `DirectoryNotFoundException` 误报 EACCES 而非 ENOENT）。**命令面 `bash`（Git Bash 已真机验收）**：设 `PI_REMOTE_EXEC_SHELL` 指向 POSIX shell（如 `C:\Program Files\Git\bin\bash.exe`）即启用——命令经 PowerShell `-EncodedCommand`（base64 UTF-16LE）包装，cmd.exe 登录 shell 完全不碰我们的语法，PS 单引号把命令原样递给 bash；退出码显式传播（`exit $LASTEXITCODE`，PS 原生命令退出码默认不传播）；`$ProgressPreference=SilentlyContinue` 压掉 5.1 的 CLIXML 进度噪声。实测：bash 5.3（MINGW64）语义全过（多行 for 循环/单引号/中文+emoji/stderr 流/exit 42/cwd 不存在→126）。B 无任何 POSIX shell 时抛清晰指引错误（不让 cmd.exe 吐乱码）；或按平台配对（Windows 脑→pi 的 `powershell` 工具）。数据面 shell 可选：默认 `powershell`（5.1，零部署），`PI_REMOTE_EXEC_POWERSHELL=pwsh` 切 PowerShell 7（真机 7.6.7 验收过）。

## 里程碑

- [x] **M0 架构验证**：Operations 缝、同名覆盖、prompt/渲染器零漂移、cwd 传递——全部在 pi 源码核实
- [x] **M1 bash 远端执行**：`createRemoteBashOperations`（SSH 流式 + exit code + timeout/abort），独立冒烟测试通过
- [x] **musl 容器验收**：`alpine:3.20` 临时容器（sshd，端口映射，tmpfs）实测命令落在容器 CPU；补 `remoteShell` 选项解决 busybox ash 不兼容 bash 语法的问题
- [x] **M2 `read` / `write` / `edit` 远端 Operations**：纯 POSIX 原语零部署实现、字节精确、带 `.code` 的错误、路径映射、能力探测自动选 bash、ControlMaster 连接复用；25 项文件操作端到端检查（含 pathMap） + 64 项零感知元数据一致性检查在 musl 容器通过
- [x] **ls 远端 Operations**（opt-in，`defaultActive: false`）：`test -e`/`test -d`/`ls -1Ap` + 条目类型缓存
- [x] **find 远端 Operations**（opt-in，走 `FindOperations.glob` seam）：远端 `find . -print` / PowerShell 递归枚举 + 本地 fd 风格 glob 匹配；40 项文件检查 + 51 项扩展检查在 POSIX 与 PowerShell 双后端全绿
- [x] **Windows/PowerShell 数据面后端**：`powershell -EncodedCommand` + .NET API 实现 read/write/edit/ls；自动探测 Windows 或 `PI_REMOTE_EXEC_BACKEND=powershell` 强制；脚本经 ssh→pwsh 7.7.1 跑通全部 62 项检查（真机验收见下条）
- [x] **grep 远端化**（execute 覆盖，保持元数据零漂移）：远端 `rg --json` + pi 同款解析/格式化；POSIX（流式 + 提前 kill）与 PowerShell（`& rg @a`）双后端均可用；文件检查 53 项 + 扩展检查 64 项双后端全绿
- [x] **自动发现加载验证**：扩展拷进 `<agent-dir>/extensions/pi-remote-exec/`（package.json manifest），pi 不传 `-e` 自动加载并远端执行成功（场景 ③）
- [x] **手动开关**：默认惰性；`/remote-exec on <host> / off / status` 运行时切换（RPC 实测真实 pi 进程内生效）；`--remote-exec <host>` CLI flag（真实 pi 实测）；`off` 恢复本地工具；env 选项在 flag/command 提供 host 时仍生效
- [x] **无痕提示词回灌**：激活时 SSH 采集 B 的 cwd/AGENTS.md/skills（按 pi 原版规则）→ `before_agent_start` 覆盖原版 `systemPromptOptions.cwd/contextFiles/skills`，不造新 section；profile 测试 14 项双后端 + e2e 场景 6（真实 pi prompt 断言）全绿
- [x] **MCP 远端化**：SSH 取 B 的 mcp.json（用户级+项目级按 pi 规则合并）→ 官方 `pi.registerMcpServer()`；stdio 经 ssh 包装进程落 B，loopback http 自动 `ssh -L` 隧道，A 同名优先跳过；`smoke:mcp` 37 项 + e2e 场景 7（真实 pi 调用落 B）POSIX/PowerShell/musl 容器全绿
- [x] **真机 Windows 验收（数据面）**：Windows 11 24H2 真机（192.168.31.12，cmd.exe 默认 shell + GBK 代码页 + PS 5.1/pwsh 7.6.7，无 bash/rg/fd）——能力探测自动选 PowerShell 后端；write/read 字节精确（含中文+emoji）、edit、ls、find、pathMap、ENOENT 全过；修复两个真机独有 bug（readdir CRLF 污染、DirectoryNotFoundException 误报 EACCES）；新增命令面护栏（无 POSIX shell 时抛指引错误而非 cmd 乱码）；回归：smoke:file 56 项双后端 + 54 项 musl + e2e 47 项全绿
- [x] **真机 Windows 命令面（Git Bash，零配置）**：探测自动发现 Git Bash（标准安装路径 + PATH，排除 WSL 启动器）→ 命令经 PowerShell `-EncodedCommand` 包装落 Git Bash（cmd 登录 shell 不碰语法）；退出码显式传播 + CLIXML 噪声抑制；真机实测 bash 5.3 语义（多行循环/引号/中文/stderr/exit code/cwd 错误/零配置）全过；顺带修复 Windows 上 rg 探测恒 false 的 bug（PS 双引号 `\n` 是字面反斜杠 n，改 `[char]10`）；localhost 可复现同路径（PS 后端 + remoteShell=bash，smoke 加 2 项断言）
- [x] **目标管理器（tmux 式，命名目标+档案+裸别名）**：ssh config 别名 = 传输层地址本，`~/.pi/pi-remote-exec/config.json` = pi 行为层档案（remoteCwd/pathMap/shell/backend/powershell/sshArgs）；`/remote-exec ls`（列全部目标：别名+到达方式+档案，标显式/自动）、`setup <别名> 键=值…`（落盘，backend/shell/remoteCwd/pathMap/sshArgs/powershell）、裸别名 `/remote-exec win11` = on；`pi.appendEntry` 打会话目标标签；优先级 档案>env>自动。日常从一坨 env 缩成一个词 `pi --remote-exec win11`；smoke:ssh-config 20 + config 55 + ext 102 覆盖
- [x] **中止/超时修复（真机 Win11 用户报告「Esc 中止不了」）**：强制终止改在 `exit` 收敛 + `ssh -O exit` 拆 mux master；实测 abort 30.7s→2.0s；smoke 加 <2.5s 计时断言；顺带清掉了用户会话遗留的 win11 孤儿进程（find / 跑了 35+ 分钟）
- [x] **Per-host 配置文件（扩展专属目录）**：`~/.pi/pi-remote-exec/config.json`（`hosts.<host>.{shell,backend,powershell}`，`PI_REMOTE_EXEC_HOME` 可覆盖）——按机器覆盖（如 Windows 多 bash 并存时指定用哪个），优先级 文件>env>自动；不往 `~/.pi/agent/` 撒文件（pi 官方无扩展数据目录约定，自建专属目录）；`/remote-exec status` 与激活报告显示 shell 来源 `(host-config)/(env)/auto` + 配置路径；smoke-config 新增 12 项单测 + win11 真机双向证明（配置→不存在路径命中该路径、配置→Git Bash 正常）
- [ ] **M3** 持久 helper 协议（可选长线）；WSL 发行版场景待验收（当前 B 机 WSL 无发行版）
- [ ] **TODO（暂不做）远端 powershell 命令面**：若要让 Windows 目标也有原生 PowerShell 语义，需照 pi 源码单独出一层——`createPowerShellToolDefinition` + 远端 `PowerShellOperations`（定义照搬 pi 的 wrapper：name `powershell`、`PS>`、snippet/guidelines、`getPowerShellConfig()` 的 pwsh 优先解析、UTF-8 输出前缀、PS 5.1 退出码后缀）。属于**新工具**（改工具表/提示词），非当前“零感知=与 A 上 pi 内置一致”口径；当前 Windows 的 PowerShell 只作数据面，命令面靠 Git Bash，模型要 PS 可在 bash 里嵌套 `powershell -Command`（真机验证过）。
- [ ] **TODO（小）**：Git Bash 探测补 `git var GIT_SHELL_PATH`（覆盖非标准盘符安装）；若做 adb transport，补 `head -c` 能力位（旧 Android toolbox 不支持，图像嗅探需 `dd` 兼容）。
- [x] **真实 pi 进程端到端验收**：mock LLM + `pi --print --mode json` 驱动 bash/write/read 三个工具调用经扩展落到 alpine musl 容器 B；输出含容器 hostname，ssh 影子校验 B 上文件落盘（9 项检查）
- [x] **codemode 远端验证**：`--tools +codemode` + mock LLM，quickjs 脚本内 `tools.write/read/bash` 全部落到 B（9 项检查）；**无需改 codemode**（它经 pi 工具注册表调工具）
- [x] **实测漏马脚修复 + musl 全量回归**：Windows PowerShell 5.1 原生 argv 不转义内嵌双引号 → 命令改走 UTF-8 临时文件执行（`& bash <tmp>`，免疫引号/`$()`）；文件工具报错显示映射后的 B 侧路径（不泄 A 路径）；`mapPath` 解包模型写的 `C:/…` 绝对路径被 POSIX 解析成 `<cwd>/C:/…` 的双重拼接。alpine:3.20 容器（root@localhost:2222）回归：file 57（有/无 bash 均绿）、remote-ops ✓、profile 14 ✓、mcp 33+1skip、ext 102 ✓、e2e 48 ✓
- [ ] 真机 B 验收：物理第二台机器（当前用容器/本机 sshd 代 B）

## 开发

```bash
npm install          # 仅装 typescript / @types/node（运行期零依赖）
npm run typecheck    # tsc --noEmit
npm run smoke        # bash 工具远端冒烟测试（含 abort / ControlMaster 关闭）
npm run smoke:config # 纯单元测试：env 配置解析与引号分词
npm run smoke:profile -- root@localhost 2222  # 远端 prompt 输入采集（AGENTS.md/skills，B 路径）
npm run smoke:file   # read/write/edit/ls/find/grep 端到端冒烟（走 pi 真实工具定义）
npm run smoke:ext    # 扩展注册 + 零感知元数据一致性检查 + 端到端执行
npm run smoke:mcp    # MCP 远端化：mcp.json 合并/规划规则 + SSH 集成（隧道、stdio 进程落 B）
npm run smoke:e2e -- root@localhost 2222   # 真实 pi 进程（--print + mock LLM）端到端：全部能力落到 B
```

`test/integration-pi-e2e.ts` 会起一个 mock OpenAI 兼容服务，让真实 `pi --print` 进程按 mock 模型发出的
tool call 执行 7 个场景：① 依次调 `bash` / `write` / `read`（含 env 不透传断言）；② `--tools +codemode`
下由 codemode 脚本调用 `tools.write` / `tools.read` / `tools.bash`；③ 把扩展按用户方式装进
`<agent-dir>/extensions/pi-remote-exec/`（`package.json` 的 `pi.extensions` manifest + `src/`），**不传 `-e`**
靠自动发现加载；④ `--remote-exec <host>` CLI flag；⑤ RPC 模式 `/remote-exec on` 运行时切换（含 PI_MODEL/
PI_PROVIDER 转发断言）；⑥ 无痕提示词——prompt 里 `<cwd>`/`<project_context>`/`<skills>` 全部是 B 的；
⑦ MCP——B 的 mcp.json 服务器被注册且 `mcp__*` 工具调用真正落 B。断言工具结果里带回 B 的 hostname 与命令
输出，并用 ssh 影子校验 B 上的文件确实被写入（共 47–48 项检查，随 A/B 是否同机略有增减）。

参考 [agentline](https://github.com/mybilibili-project/agentline) 验证过的「工具执行位置与会话位置解耦」路线，把方向反过来：**本地大脑 + 远端手脚**。

---

> 本仓库由 `smartdash`（SMART 硬盘健康监控仪表盘）改名而来；原代码与完整提交历史保留在 `archive/smartdash` 分支。