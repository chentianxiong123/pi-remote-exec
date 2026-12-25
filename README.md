# pi-remote-exec

[![CI](https://github.com/chentianxiong123/pi-remote-exec/actions/workflows/ci.yml/badge.svg)](https://github.com/chentianxiong123/pi-remote-exec/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> **大脑在本地，手脚在远端。** 让 pi 的内置工具真实地跑在另一台机器上，而 agent 全程无感。

**pi-remote-exec** 是 [pi](https://github.com/earendil-works/pi)（以及 pi-rust）的扩展：会话、模型、上下文留在本机 A，`bash` / `read` / `write` / `edit`（可选 `ls` / `find` / `grep`）的真实执行落到远端机器 B——工具 schema、prompt、TUI 渲染器与 pi 内置逐字节一致，agent 不知道自己不在本机。

pi 的会话、模型、上下文和 UI 留在本地；但 `bash` / `read` / `write` / `edit`（以及可选启用 `ls` / `find` / `grep`）的**真实执行**落到远端机器：真实的 fork/exec、真实的文件系统、真实的网络。

对模型来说，它看到的仍然是 pi 内置的那几个工具——工具 schema、prompt snippet、guidelines、TUI 渲染器与本地**逐字节一致**；系统提示里的 cwd / AGENTS.md / skills 也换成远端那台机器的。**它不知道自己在操作哪台机器，也不需要知道。**

**验收标准只有一条：agent 敲的命令，是不是真的在远端 CPU 上跑。**

---

## 目录

- [功能一览](#功能一览)
- [怎么做到「agent 无感」](#怎么做到agent-无感)
- [安装与分发](#安装与分发)
- [快速开始](#快速开始)
- [目标管理器：一个词切换机器](#目标管理器一个词切换机器)
- [适配矩阵（每台 B 自动适配，零配置）](#适配矩阵每台-b-自动适配零配置)
- [pi-rust 兼容](#pi-rust-兼容)
- [pi-web / RPC / 其他宿主](#pi-web--rpc--其他宿主)
- [配置](#配置)
- [无痕提示词（把 prompt 的机器输入换成 B 的）](#无痕提示词把-prompt-的机器输入换成-b-的)
- [MCP 直接用本地的](#mcp直接用本地的)
- [边界：哪些在 B，哪些在 A](#边界哪些在-b哪些在-a)
- [零感知围栏（自动守卫清单）](#零感知围栏自动守卫清单)
- [环境变量政策](#环境变量政策)
- [Windows / PowerShell 与 Git Bash](#windows--powershell-与-git-bash)
- [musl / 精简镜像](#musl--精简镜像)
- [连接复用与中止](#连接复用与中止)
- [已知边界与 TODO](#已知边界与-todo)
- [Windows 已知问题与踩坑记录](docs/windows-known-issues.md)
- [里程碑](#里程碑)
- [开发与测试](#开发与测试)

---

## 功能一览

| 能力 | 说明 |
|---|---|
| **7 个内置工具远端执行** | `bash` / `read` / `write` / `edit`（默认启用）+ `ls` / `find` / `grep`（opt-in，保持 `defaultActive: false`，不改变 agent 可见工具表） |
| **真执行，不伪造** | 命令真在 B 的 CPU 上跑、文件真读写 B 的磁盘——不是截图、不是转发、不是模拟 |
| **agent 无感** | 用 pi 官方 Operations 接缝重建内置工具（同名覆盖）；schema / prompt / guidelines / renderer 逐字节一致；prompt 的 cwd/AGENTS.md/skills 从 B 拉取 |
| **零部署** | B 只需跑着 `sshd`：POSIX userland（Linux/macOS/BSD/Alpine…）或 Windows 自带 PowerShell；**不装 daemon / 运行时 / helper**（`grep` 需 B 上有 `rg`） |
| **自动适配** | 能力探测自动选后端（POSIX / PowerShell）与命令 shell（bash / Git Bash / 登录 shell）；每台机器独立探测，全局 env 只在需要覆盖时才设 |
| **跨平台** | B：Linux / macOS / Alpine(musl) / Windows 11（PowerShell + Git Bash）/ Android（adb，无需 sshd）；A：Linux / macOS / Windows 11（pi-rust 0.13.9–0.13.11 真机验收）——见[适配矩阵](#适配矩阵每台-b-自动适配零配置) |
| **目标管理器** | ssh config 别名 = 传输层地址本；扩展档案（`~/.pi/pi-remote-exec/config.json`）= 行为层（工作目录/后端/shell/路径映射）；日常一个词 `pi --remote-exec win11` |
| **无痕提示词** | 只替换 pi 原版 prompt builder 的机器派生输入（`cwd` / `contextFiles` / `skills`），不新增 section、不改措辞 |
| **MCP 用本地的** | MCP 服务器一律来自 **A** 的 `~/.pi/agent/mcp.json`（pi 原样加载）；B 的 `mcp.json` 不接管、不包装 | 
| **默认惰性** | 不显式开启时**完全惰性**：不注册工具、不改任何行为；手动开启（`--remote-exec` / `/remote-exec` / env） |
| **安全 env 策略** | 绝不整包透传 A 的 `process.env`；只转发 pi 的 5 个会话变量 + 显式白名单；B 的登录环境是权威 |
| **连接复用 + 可中止** | ControlMaster 复用（实测 0.15–0.19s → 0.01–0.02s/次）；abort/timeout 在 2s 内收敛（不再「按 Esc 没反应」） |

## 工具范围：为什么只做这 7 个，不再扩展

本项目的目标场景是**运维**：让 agent 以为自己活在另一台机器上，用**文件操作 + 命令执行**这两件事覆盖绝大多数运维任务，同时把嵌套成本压到最低。

- **只做 7 个**：`bash` / `read` / `write` / `edit`（默认启用）+ `ls` / `find` / `grep`（opt-in）。这 7 个是 pi 的内置机器工具，schema / prompt / renderer 逐字节一致，agent 完全无感。
- **不再扩展更多工具**（`glob`、`task`、`todo`、`web`、`notebook` 等）：运维场景用不到；每多一个工具就要多维护一套远端实现 + 一套 prompt/renderer 对齐，成本远大于收益。
- **为什么不做 MCP 远端化**：MCP 属于外部能力订阅，走 A 自己的网络与本地资源（playwright 用 A 的 Chrome、loopback 指向 A 的 localhost）。把它远端化会让 agent 同时面对两套网络面，既省不下嵌套 ssh，也增加 token 与配置面——**MCP 一律用 A 本地的**（见[MCP 直接用本地的](#mcp直接用本地的)）。
- **省嵌套 ssh / token 的取舍**：每个工具调用都是一次 ssh 往返；把工具面收敛到 7 个内置工具，agent 的工具表与本地 pi 完全一致，不会因为工具变多而膨胀上下文、也不会诱导模型去「探索」不存在的远端工具。
- **codemode 留在 A**：它是 QuickJS 沙箱（无 Node/fs/网络），只是调工具的外壳，实际动作仍走那 7 个远端工具，不需要远端化。

## 怎么做到「agent 无感」

pi 的每个文件/命令工具都暴露一层**可插拔的 Operations 接口**，官方注释原文：

> *"Pluggable operations for the bash tool. Override these to delegate command execution to **remote systems (for example SSH)**."*

`read` / `write` / `edit` 的注释一字不差。也就是说，「把执行委派到远端」是 pi **官方预留的缝**，不是 hack。

本扩展只做一件事：**用 pi 自己的工厂函数重建工具，但注入远端 Operations**——

```ts
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";

const bash = createBashToolDefinition(cwd, { operations: remoteBashOperations });
pi.registerTool(bash);   // 同名注册 → 整体顶掉内置 bash
```

由此得到：

- **工具面零漂移**：schema、description、prompt snippet、guidelines、TUI 渲染器、execute 逻辑全部来自 pi 自家的 `createBashToolDefinition` / `createReadToolDefinition` / …；注册表按同名覆盖内置定义，agent 看到的还是那个熟悉的工具。
- **提示词零新增**：不改写、不新增 prompt section；只在 `before_agent_start` 里把原版 `systemPromptOptions` 的 `cwd` / `contextFiles` / `skills` 换成从 B 取回的等价物（见[无痕提示词](#无痕提示词把-prompt-的机器输入换成-b-的)）。
- **默认惰性**：没显式开启时扩展不注册任何工具，pi 保持原本的本地行为。
- **唯一特例是 `grep`**：它没有搜索 seam（`GrepOperations` 只有 `isDirectory`），pi 文档明确说 *"to search a remote system, override the tool's execute()"*——本扩展照此办理，保留全部元数据只替换 `execute()`，在 B 上跑真正的 `rg --json`。

### 数据流

```text
pi execute ──> resolveSpawnContext(ctx.cwd) ──> ops.exec(command, cwd, {onData, signal, timeout})
                                                      │  (本扩展的远端实现)
                                                      ▼
                            remoteCommand(config, script)  ← 传输层抽象
                        ┌───────────────────────┴───────────────────────┐
              ssh <host> "<脚本>"                          adb -s <serial> shell "<脚本>"
                        │                                        │
                        └────────────── stdout/stderr 流式 → onData ──┘
                                                      ▼
                                          { exitCode } 回传 pi 内置逻辑
```

`abort` / `timeout` 按 pi 内置约定抛 `Error("aborted")` / `Error("timeout:<s>")`，信号终止按 `128+signal` 上报，与本地实现语义对齐。

---

## 快速开始

**A 机前提**：Node（pi 宿主）。**Windows A 额外要求 Git for Windows**（提供正常的 ssh 客户端；见[适配矩阵](#适配矩阵每台-b-自动适配零配置)）。

**B 机前提**：二选一——
- **ssh 传输（默认）**：B 跑着 `sshd`。
- **adb 传输**：B 是 Android 设备（`adb devices` 可见），**不需要 sshd**。`PI_REMOTE_EXEC_TRANSPORT=adb`（+ 可选 `PI_REMOTE_EXEC_ADB_SERIAL`），或档案里 `transport=adb`。

有 POSIX userland（Linux/macOS/Alpine…）就用 POSIX 原语；Windows 用自带的 PowerShell；`grep` 另需 B 上有 `rg`（ripgrep 单文件二进制）。

---

## 安装与分发

**推荐：直接从 git tag 安装（pi 原生包管理）**

```bash
pi install git:github.com/chentianxiong123/pi-remote-exec@v1.0.0
# 之后可用 pi 包管理开关： pi config / pi list / pi update
```

**从 Release tarball 安装**

到 [Releases](https://github.com/chentianxiong123/pi-remote-exec/releases) 下载 `pi-remote-exec-1.0.0.tgz`：

```bash
pi install ./pi-remote-exec-1.0.0.tgz
```

**npm（可选，发布后）**

```bash
pi install npm:pi-remote-exec@1.0.0
```

**手动安装**（不经过包管理；几种位置都支持）：

| 形式 | 说明 |
|---|---|
| 全局自动发现 | 把 `package.json` + `src/` 放进 `~/.pi/agent/extensions/pi-remote-exec/`（`package.json` 的 `pi.extensions` manifest） |
| 项目本地 | `.pi/extensions/pi-remote-exec/`（只在该项目生效） |
| 单次加载 | `pi -e /path/to/pi-remote-exec/src/index.ts`（不改任何配置） |
| 本地包安装 | `pi install ./pi-remote-exec`（克隆后的本地目录） |

**版本与发布流程（维护者）**

- 版本号遵循 `vMAJOR.MINOR.PATCH`（如 `v1.0.0`），与 `package.json` 同步。
- `git tag v1.0.0 && git push origin v1.0.0` 触发 `.github/workflows/release.yml`：跑 typecheck + 单元测试 → `npm pack` 生成 `pi-remote-exec-1.0.0.tgz` → 自动创建 GitHub Release 并附上 tarball。
- 若仓库 Secrets 里配置了 `NPM_TOKEN`，同一 workflow 会额外执行 `npm publish --access public`；没配则跳过（git tag + GitHub Release 已足够分发）。
- **CI**（`.github/workflows/ci.yml`，push main / PR 触发）：
  - `unit`：Ubuntu Node 22/24 + Windows Node 24，跑 `typecheck` + `smoke:config` + `smoke:ssh-config`（纯单测，无需 SSH；含 Windows 路径/ssh/CLIXML 守卫断言）。
  - `integration`：起 `alpine:3.20` 容器跑完整 `test/musl-suite.sh`（有 bash + 卸掉 bash 的 busybox ash 两轮，覆盖 smoke:readonly / remote-ops / file / profile / extension / e2e）。

---

**开启远程执行**（默认惰性，任选其一，按会话生效）：

```bash
# 日常：一个词（ssh config 别名直接当目标）
pi --remote-exec win11
pi --remote-exec win11=C:/Users/a1/pire-work    # 同时指定 B 的工作区目录
pi --remote-exec "win11 C:/Users/a1/pire-work"  # 等价写法（带空格的引号形式）
pi --remote-exec win11 --remote-cwd C:/Users/a1/pire-work   # 等价写法（独立 flag）
pi --remote-exec win11 -c              # 续该目标的会话

# 会话内随时开关
/remote-exec ls                        # 看有哪些目标、怎么到达、各配了什么
/remote-exec win11                     # 裸别名 = on win11（开启）
/remote-exec status                    # 当前状态 [os=… shell=… backend=… rg]
/remote-exec off                       # 回本地（恢复内置工具 + 关 ssh master）

# 脚本 / CI
PI_REMOTE_EXEC_HOST=win11 pi --print "..."

# adb 传输（Android 设备，无 sshd）
PI_REMOTE_EXEC_HOST=192.168.31.124:5555 PI_REMOTE_EXEC_TRANSPORT=adb pi --print "..."
# 或建档案：/remote-exec setup phone transport=adb adbSerial=192.168.31.124:5555 remoteCwd=/sdcard/pi-work
```

激活时会弹一条**只给用户看的**能力报告：

```text
pi-remote-exec: bash/read/write/edit/ls/find/grep → win11 [transport=ssh os=Windows shell=gitbash backend=powershell no-rg]
```

---

## 目标管理器：一个词切换机器

**目标 = 命名实体，不是临时敲的 host 串。** 两层配置各司其职：

- **`~/.ssh/config` 的 `Host` 别名** = 传输层地址本（怎么到达：IP/端口/用户/密钥/代理）
- **`~/.pi/pi-remote-exec/config.json`** = pi 行为层档案（怎么干活：工作目录/后端/shell/路径映射）

一个别名串两层，日常只需一个词：

```bash
/remote-exec ls
# ✓ win11    a1@192.168.31.12:2201   transport=ssh  backend=powershell(显式)  shell=gitbash(显式)  cwd=C:/Users/a1/pire-work
# · debian   192.168.31.144:22       transport=ssh  backend=auto              shell=auto           (no profile — defaults apply)

/remote-exec setup win11 backend=powershell remoteCwd=C:/Users/a1/pire-work
/remote-exec setup phone transport=adb adbSerial=192.168.31.124:5555 remoteCwd=/sdcard/pi-work
```

**档案文件**：`~/.pi/pi-remote-exec/config.json`（`PI_REMOTE_EXEC_HOME` 可覆盖目录）。

- 这是扩展**专属目录**（`~/.pi/` 下、pi 原生 `agent/` 的兄弟目录）——**不往 `~/.pi/agent/` 撒任何文件**（pi 官方没有「扩展数据目录」约定，故自建）。
- **键** = 你原样输入的别名/host 串（`/remote-exec`、`--remote-exec`、`PI_REMOTE_EXEC_HOST` 里写什么就是什么）。
- **字段**：
  - `remoteCwd`：B 上的工作目录——激活时把会话 cwd 映射到它（最常用，替代一大串 pathMap）。
  - `pathMap`：`{ "A前缀": "B前缀" }` 多项目映射（与 env 的 pathMap 合并，同前缀档案胜）。
  - `shell`：`auto` / `login` / 路径；`backend`：`auto | posix | powershell`；`powershell`：数据面 PS 可执行名；`sshArgs`：同 env 语法。
  - `transport`：`ssh`（默认）或 `adb`；`adbSerial`：adb 设备序列号（`transport=adb` 时默认用别名/host 本身）。
- **优先级：档案 > 全局 env > 自动探测**（按字段覆盖；`pathMap` 合并）。
- 设置命令是严格 `key=value`（`backend|shell|remoteCwd|pathMap|sshArgs|powershell|transport|adbSerial`）。
- 文件解析失败只警告不中断；激活报告显示 shell 来源 `(host-config)` / `(env)` / 无后缀=自动。
- 激活时 `pi.appendEntry("pi-remote-exec", { host })` 给会话打目标标签（只在本地会话落盘，不发模型）。
- 切换目标（会话内 `/remote-exec <另一个别名>`）会先清理上一个目标的 ssh master。

---

## 适配矩阵（每台 B 自动适配，零配置）

**只按「执行面能力」分，不按 OS 品牌枚举**——Linux / macOS / Termux / Alpine 走的是同一条 POSIX 车道，差异由能力探测解决。

| B 机类型 | 数据面（read/write/edit/ls/find/grep） | 命令面（bash 工具） |
|---|---|---|
| Linux / macOS / Termux（POSIX） | POSIX 原语（`cat` / `test` / `ls -1Ap` / `find`） | 自动 `bash -c`；无 bash 时回落登录 shell（语义跟随该 shell） |
| Alpine / musl（busybox） | POSIX 原语，有无 bash 都通过 | 同上；装 bash 后自动升级（`apk add bash`） |
| Windows（PowerShell） | PowerShell `-EncodedCommand` + .NET API（零依赖，系统自带 5.1 即可） | 自动探测 Git Bash（标准安装路径 + PATH，**排除 WSL 启动器**）；命令经 PowerShell `-EncodedCommand` 包装（cmd 登录 shell 完全不碰） |
| Windows（无任何 POSIX shell） | PowerShell 后端正常 | 抛清晰指引错误（装 Git Bash / WSL 或设 shell），绝不吐 GBK 乱码 |
| Android（adb 传输，无 sshd） | POSIX 原语（`sh -c` + toybox/coreutils） | 同 POSIX 行；无 bash 时回落 `/bin/sh`；图像嗅探无 `head -c` 时回落 `dd bs=1 count=N` |

- 能力探测在首次调用时跑一次并缓存：`uname -s` / `$SHELL` / `command -v bash` / `command -v rg` / `head -c`（adb 车道也走同一探针）；Windows 侧走 PowerShell 标记探针。
- **传输层可换**：`transport=ssh`（默认）或 `transport=adb`（`adb -s <serial> shell <script>`，无 ControlMaster/BatchMode；其余一切——工具定义、脚本、后端、env 政策、无痕提示词——与 ssh 车道完全一致，agent 无感）。`grep` 需要 `rg`；图像嗅探需要 `head -c`，老 Android toolbox 无 `head -c` 时自动回落 `dd bs=1 count=N`。
- 手动覆盖：全局 env（`PI_REMOTE_EXEC_SHELL` / `_BACKEND` / `_POWERSHELL`）或按机器的档案字段。
- **为什么 Windows 命令面要 Git Bash**：bash 工具的输入是 bash 语言，只有 POSIX shell 能解释；PowerShell 不能执行 bash 语法（不翻译、不伪造）。这跟 pi 自己在 Windows 上的做法一致（pi 的默认 `bash` 工具在 Windows 上同样解析到 Git Bash）。要 PowerShell 语义的话，可在 bash 里嵌套 `powershell -Command …`，或看 [TODO](#已知边界与-todo)（独立 `powershell` 工具，暂不做）。
- **跨平台（A 侧 = pi 所在机器）**：A 侧是纯 Node（`spawn` 数组、无本地 shell、`os.tmpdir()`）——Linux / macOS（pi-rust 0.13.9）/ **Windows 11（pi-rust 0.13.9，真机验收）** 均验证。
  - `win32` 自动禁用 ControlMaster（Win32 OpenSSH 不支持 mux；用户 `sshArgs` 显式设了仍尊重）。
  - **Windows A 只认 Git for Windows 的 ssh**（`resolveSshProgram`）：要求 `C:\Program Files\Git\usr\bin\ssh.exe`（或 Program Files (x86)），找不到就报「装 Git for Windows 或设 `PI_REMOTE_EXEC_SSH_BIN`」的清晰错误。原因（真机实测）：Windows 自带 `System32\OpenSSH\ssh.exe` 在 stdout 接管道时会挂死——只吐第一段输出、进程不退出，任何管道调用都会卡住；Git 的 ssh 正常。`PI_REMOTE_EXEC_SSH_BIN` 始终最优先。
  - **Windows A 路径解析**：pi 在 win32 上会把 POSIX 风格绝对路径（如 `/pi-work`）解析成 `C:\pi-work`；`mapPath` 在 `from` 是 POSIX 绝对前缀、输入带盘符时按去盘符形式匹配，映射仍生效（单测覆盖）。
  - B 侧与 A 平台无关（能力探测）。

---

## pi-rust 兼容

本扩展可以作为 **pi-rust**（Rust 版 pi，扩展跑在内嵌 QuickJS + Node 内建模块上，不需要 Node）的 A 侧扩展加载，方法与 JS pi 相同：放到 `~/.pi/agent/extensions/pi-remote-exec.ts`（或 `pi -e <repo>/src/index.ts`）。

**已实测**（pi-rust **0.13.9**，两个 A 宿主）：
- **macOS x86_64 → Linux B**：7 个工具（`bash` / `read` / `write` / `edit` + opt-in 的 `ls` / `find` / `grep`）全部远端执行成功；`before_agent_start` 无痕提示词注入生效；`pi extensions list` 自动发现 `~/.pi/agent/extensions/*.ts`；`pi --remote-exec <host>` / `--tools +ls,+find,+grep` / TUI `/remote-exec on <host>` 均可用。
- **Windows 11（x86_64）→ Linux B**：同 7 工具 + e2e 44 项全绿（`smoke:file` 65 / `smoke:readonly` 22 / `smoke:ext` 109 / `smoke:profile` 14 / `smoke:remote-ops` ✓）。Windows A 只认 Git 的 ssh（见适配矩阵）；`PI_REMOTE_EXEC_SSH_BIN` 可显式覆盖。

为兼容 pi-rust 的扩展宿主 shim（`host/coding_agent.js`）做了两处适配：
1. **`ls` / `find` / `grep` 不再向 pi 工厂传 `operations`**：pi-rust shim 对这三个工具抛 `Custom operations are not supported for the X tool`（它只在 `read/write/edit/bash/powershell` 上转发自定义 operations）。改为克隆 pi 原定义（schema / 描述 / renderers 仍逐字节一致）只覆盖 `execute()`（`grep` 本来就这样，见“怎么做到 agent 无感”）；`ls` / `find` 走 `createRemoteLsDefinition` / `createRemoteFindDefinition`，逻辑照 pi 的 ls.ts / find.ts，I/O 换成本扩展的远端 ops。
2. **timeout 归一化**：pi-rust 把缺省 timeout 传成 JSON `null`（JS pi 传 `undefined`），旧代码会误当成 0 秒超时立刻杀 ssh 并报 `timeout:null`。现统一用 `positiveTimeout()`：只有有限正数才算超时。

**注意 / 未在 pi-rust 上验证的部分**
- **MCP 不远端化**（设计决定）：MCP 服务器一律来自 A 的 `mcp.json`，pi 原样加载；本扩展不接管、不包装 B 的 MCP。
- QuickJS 的限制（原生 npm addon、极少数 `crypto` 算法、部分 `Intl` 格式化、`spawnSync` 的 Buffer stdio 差异）见 pi-rust README/GAPS；本扩展不依赖这些能力。
- pi-rust 版本可能落后于上游 JS pi（如 0.13.9 缺上游 1.10.0 的 `<model>` 系统提示段），但不影响本扩展把工具/prompt 输入换成 B 的。
- 对照：JS pi 1.10.0 上的完整测试套件（`smoke:*` / `smoke:e2e` / `musl-suite.sh`）保持全绿。

---

## pi-web / RPC / 其他宿主

- **RPC（`pi --mode rpc`）**：已由 e2e 场景 5 实测验证——通过 RPC 发送 `/remote-exec on <host>` 运行时切换后，7 个工具真实落到 B，能力报告以 `extension_ui_request` 通知返回；`PI_REMOTE_EXEC_HOST=<host>` 同样可用。
- **pi-web（`@agegr/pi-web`）**：理论兼容，无需本扩展做适配——pi-web 使用与 pi 相同的本地配置、会话文件与 extension/tool registry，`registerTool` 同名覆盖、Operations 接缝与 `before_agent_start` 无痕提示词都在 agent 核心层生效。激活方式：① 启动 pi-web 时在进程 env 设 `PI_REMOTE_EXEC_HOST=<host>`（对该进程所有会话生效）；② 在会话里用 `/remote-exec <alias>` 斜杠命令按会话切换（若 pi-web 暴露扩展命令）；③ 配合 per-host 档案。注意 pi-web 没有 `--remote-exec` / `--remote-cwd` 这类 CLI flag，工作目录用档案 `remoteCwd` 或 `/remote-exec on host` + 档案设定。
- 其他自定义宿主只要按 pi 扩展规范加载 `src/index.ts`（或包）并实现 `ExtensionAPI` 即可；本扩展不依赖 TUI 专属能力（`ctx.ui.notify` 不可用时最多丢用户提示，不影响工具执行与无痕提示词）。

---

## 配置

所有 env 都是可选的；也可由 `--remote-exec` / `/remote-exec` / 档案文件提供。

| 变量 | 说明 | 示例 |
|---|---|---|
| `PI_REMOTE_EXEC_HOST` | SSH 目标：`user@host` 或 ssh config 别名 | `dev@192.168.1.50` |
| `PI_REMOTE_EXEC_SSH_ARGS` | 追加的 ssh 参数（支持引号与反斜杠转义） | `-i "/my keys/id" -o "ProxyCommand=ssh -W %h:%p jump"` |
| `PI_REMOTE_EXEC_PATH_MAP` | A/B 路径前缀映射（cwd **和文件路径**；`/` 与 `\` 混用自动规范化） | `/home/a=/home/dev,/data=/mnt/data` |
| `PI_REMOTE_EXEC_REMOTE_CWD` | 一次性指定 B 的工作目录（覆盖档案的 `remoteCwd`；映射会话 cwd → 它） | `C:/Users/a1/pire-work` |
| `--remote-exec` 值 | `host`、`host=工作区`、`host:工作区`、`"host 工作区"`；另有独立 `--remote-cwd <路径>` | `--remote-exec win11=C:/Users/a1/pire-work` |
| `PI_REMOTE_EXEC_SHELL` | 远端命令面 shell；`login` = 强制登录 shell（关自动探测）；空 = 自动（bash / Git Bash） | `bash` |
| `PI_REMOTE_EXEC_BACKEND` | 数据面后端：`auto`（默认探测）\|`posix`\|`powershell` | `powershell` |
| `PI_REMOTE_EXEC_POWERSHELL` | 数据面 PowerShell 可执行名/路径（默认 `powershell`） | `pwsh` |
| `PI_REMOTE_EXEC_PI_ENV` | 是否转发 pi 的会话契约变量（默认开）；`0`/`false`/`off` 关闭 | `0` |
| `PI_REMOTE_EXEC_ENV` | 额外显式传给远端命令的环境变量：`KEY=value` 直接设；裸 `KEY` 从 pi 进程环境转发；逗号分隔 | `NODE_ENV=development,HTTP_PROXY,GIT_AUTHOR_NAME` |
| `PI_REMOTE_EXEC_SSH_CONFIG` | `/remote-exec ls` 读的 ssh config 路径（默认 `~/.ssh/config`；仅影响展示） | `~/.ssh/config` |
| `PI_REMOTE_EXEC_HOME` | 扩展专属配置目录（默认 `~/.pi/pi-remote-exec`） | `/tmp/pire-home` |
| `PI_REMOTE_EXEC_SSH_BIN` | 可选，**始终最优先**的 ssh 客户端。默认：POSIX `ssh`；Windows A 为 Git for Windows 的 `C:\Program Files\Git\usr\bin\ssh.exe`（找不到会报清晰错误，绝不静默回落 System32 OpenSSH） | `C:\Program Files\Git\usr\bin\ssh.exe` |

**默认（未设 HOST、未传 `--remote-exec`、未执行 `/remote-exec on`）扩展不注册任何工具，保持内置本地行为。**

---

## 无痕提示词（把 prompt 的机器输入换成 B 的）

不新增 section、不改措辞——只把 pi 原版 `buildSystemPromptSections()` 里「从本机派生」的输入，用 SSH 从 B 取回等价物，通过 `before_agent_start` 修改 `event.systemPromptOptions` 的**原版字段**：

| 原版字段 / section | 来源（改为 B） | 实现 |
|---|---|---|
| `cwd` → `<cwd>` | pathMap 后的远端会话 cwd | `opts.cwd = mapPath(...)` |
| `contextFiles` → `<project_context>` | 按 pi 原版规则在 B 上找 AGENTS.override.md / AGENTS.md / AGENTS.MD / CLAUDE.md / CLAUDE.MD（B 的 agent dir 全局 + 从 cwd 向上，外层→内层），内容与 B 路径原样带回 | `src/remote-profile.ts` |
| `skills` → `<skills>` | 按 pi 原版 skills 发现规则在 B 上找（`$AGENT_DIR/skills`、`~/.agents/skills`、`<cwd>/.pi/skills`、`<cwd>/.agents/skills`；含 SKILL.md 即视为 skill root 不再递归；frontmatter 解析复用 pi 的 `parseFrontmatter`），`<location>` 是 B 路径 | 同上 |
| `rules` / `tools` / `codemode` | 原样不动 | 工具工厂保证逐字节一致；`PI_*` 已转发 |
| `docs` | **整段删除** | `before_agent_start` 取渲染后的 system prompt，剥掉 `<docs>…</docs>` 后以 `systemPrompt` 返回（A 的 pi 安装路径在 B 不成真） |

- 采集时机：激活时走一次 SSH 拉取；`before_agent_start` 里按当前会话 cwd 校验/懒取；失败降级不覆盖并警告。
- 尊重 pi 自己的开关：`--no-context-files` / `--no-skills` 时不注入对应远端内容。
- 双后端支持：POSIX（base64 行协议）与 PowerShell（同一行协议）。

## MCP 直接用本地的

**MCP 不远端化。** 无论远程执行是否激活，MCP 服务器一律来自 **A（大脑所在机）自己的 `~/.pi/agent/mcp.json` / 项目 `.pi/mcp.json`**，由 pi 原样加载、连接、拉起——与远程执行完全无关。

- B 的 `mcp.json` **不接管、不包装、不注册**。MCP 是外部能力订阅（playwright/搜索/文档等），属于 A 的工具配置，不是目标机器 B 的「环境」。
- 因此 MCP 工具的网络/本地资源都走 A：playwright 用 A 的 Chrome 与 profile、loopback 指向 A 的 localhost。
- 远程执行覆盖的是**机器环境**（命令、文件、工具链）；MCP 是外部服务订阅，二者边界清晰。

## 边界：哪些在 B，哪些在 A

远程执行覆盖的是**机器环境**（命令、文件、工具链），不是**大脑**。分清楚就不算漏：

- **在 B（真远程）**：7 个机器工具 `bash/read/write/edit/ls/find/grep`。
- **在 A（大脑侧，正常）**：模型与 pi 本体；`codemode` 的 QuickJS 沙箱（文档明确：无 Node/fs/网络/计时器，只能通过 `tools.*` 调工具——实际动作仍走那 7 个远程工具）；**全部 MCP 服务器**（来自 A 的 `mcp.json`，pi 原样加载，不远端化）。
- **唯一要认账的边界**：MCP 用的是 A 的网络/本地（playwright 用 A 的 Chrome 与 profile、loopback 指向 A 的 localhost）。B 上跑的服务若要给 agent 用，配在 **A** 的 `mcp.json` 里（必要时经 A 能达的地址暴露）。
- 「敲的命令真在 B 的 CPU 上跑」不受影响：机器工具全在 B；codemode 只是调工具的外壳；MCP 一律在 A。

## 零感知围栏（自动守卫清单）

「agent 不知道自己在操作哪台机器」不是口号，每条都对应可复核的机制 + 自动化断言（括号内是覆盖它的测试）：

| 围栏 | 机制 | 守卫 |
|---|---|---|
| 工具 schema/描述/guidelines/renderer 与 pi 内置逐字节一致 | 用 pi 自己的 `create*ToolDefinition` 重建；ls/find/grep 克隆原定义只换 `execute()` | `smoke:ext` 无感元数据一致性断言 |
| 不新增/不改写 prompt 段 | 只替换原版 `systemPromptOptions` 的 `cwd`/`contextFiles`/`skills` | `smoke:e2e` 场景 6（`<cwd>`/`<project_context>`/`<skills>` 来自 B） |
| 删掉 A 的 `<docs>`（A 的 pi 路径在 B 不成真） | `before_agent_start` 剥 `<docs>` 后 `systemPrompt` 强制返回 | `smoke:e2e`「`<docs>` section is dropped in remote mode」 |
| A 的环境变量不外泄 | 只转发 5 个 pi 会话变量 + 显式白名单 | `smoke` 聚合（env 政策）+ `smoke:e2e`（`LEAK=none`） |
| sshd 注入的 `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` 不出现 B 上 | 所有远端执行入口先 unset / Remove-Item | `smoke` + `smoke:e2e`（`SSHENV=0`）+ 手工 `env | grep -c ^SSH_` = 0 |
| 未映射的 `PI_SESSION_FILE` 不泄露 A 路径 | pathMap 未覆盖时丢弃 | `smoke` 聚合 |
| ssh 客户端 noise 不进工具输出 | `-o LogLevel=ERROR`（host-key warning 压住） | `smoke:config` + 真机 |
| Windows B 无 CLIXML 残留 | `$ProgressPreference='SilentlyContinue'` 首行 + `stripClixml()` | `smoke:config`（脚本首行顺序断言）+ win11 真机严格用例 |
| Windows B 消息无 GBK 乱码 | `[Console]::OutputEncoding = UTF8` 首行 | `smoke:config` + win11 真机（missing-cwd 消息） |
| Windows A 不用会挂死的系统 ssh | `resolveSshProgram` 强制 Git ssh / 清晰报错 | `smoke:config`（win32 分支 + 错误文案） |
| Windows A 盘符路径解析仍正确映射 | `mapPath` 去盘符匹配 | `smoke:config` |
| 未开启时完全惰性 | 无 host/flag/命令时不注册任何工具 | `smoke:ext` inert 场景 |
| 默认工具表不变 | ls/find/grep `defaultActive: false` | `smoke:ext` |
| 测试不留痕 | 测试结束清远端 scratch + 本地临时目录 | `smoke:file` cleanup / `smoke:ext` cleanup |

---

## 环境变量政策

- **B 自己的登录环境是权威**：远端命令天然继承 sshd 登录 shell 的环境（`PATH`/`HOME`/`USER`/`LANG`/`TMPDIR`… 都是 B 的）。
- **A 的 `process.env` 绝不整包转发**：A 的 `PATH`、`SSH_AUTH_SOCK`、云凭证/API key、本地路径在 B 上没有意义且会泄露。
- **转发 pi 会话契约变量**（默认开）：`PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL`。取值来自 pi 传给 `exec` 的 `env` 参数（因此尊重 `exposeSessionEnvironment: false` 与 `spawnHook`），`PI_SESSION_FILE` 走 `pathMap` 映射。原因：pi 的 bash guideline 原文承诺模型可以读 `PI_*`，不转发就是无感漏洞。
- **显式白名单** `PI_REMOTE_EXEC_ENV`：`KEY=value` 直接设；裸 `KEY` 表示「A 有就转发、没有就不设」。优先级：`envSet` > `envForward` > pi 会话变量。
- 其他一概不传（包括 `PI_REMOTE_EXEC_*` 自身配置变量）。

---

## Windows / PowerShell 与 Git Bash

Windows 的 OpenSSH 默认登录 shell 是 cmd/PowerShell，没有 POSIX userland；因此有两条路：

**数据面（read/write/edit/ls/find/grep）→ PowerShell 后端**
- 触发：能力探测的 POSIX 探针拿不到 `uname` 时再发 PowerShell 标记探针（`powershell -NoProfile -NonInteractive -EncodedCommand <b64>`）；命中则 `os="Windows"`、`backend="powershell"`。也可 `PI_REMOTE_EXEC_BACKEND` 强制。
- `-EncodedCommand` 传 base64（UTF-16LE）：整条脚本只有 `[A-Za-z0-9+/=]`，无论登录 shell 是 cmd.exe / PowerShell / Git Bash 都能原样执行，绕开引号与换行地狱。
- 脚本全用 Windows 自带 .NET API（`[IO.File]::ReadAllBytes/WriteAllBytes`、`[IO.Directory]::…`、`Test-Path -LiteralPath`）；文件字节以 base64 走 stdout/stdin，不受控制台代码页影响。零部署（自带 PowerShell 5.1+）。
- 真机验收（Windows 11 24H2 / build 26100，GBK 代码页，PS 5.1 + pwsh 7.6.7）：读写字节精确（中文+emoji）、edit、ls、find、pathMap、ENOENT/EISDIR 全过；A=Linux→B=win11 全套（file 52 / readonly 22 / profile 14 / ext 109 / e2e 44）全绿。验收中修了一串真机独有 bug：
  - PowerShell `WriteLine` 的 CRLF 污染 readdir 条目名；
  - .NET `DirectoryNotFoundException` 误报 EACCES 而非 ENOENT；
  - **CLIXML 泄露**：PS 5.1 在 stderr 是管道时把 progress 记录序列化成 `#< CLIXML … <Objs>`；必须把 `$ProgressPreference = 'SilentlyContinue'` 放在脚本**第一条语句**（首个 cmdlet 会触发模块自动加载进度，设置晚了就会漏），Node 侧另有 `stripClixml()` 兜底；
  - **GBK 乱码**：PowerShell 控制台默认代码页是 GBK，我们消息里的 UTF-8 字符（em dash 等）会变 `??`；统一在包装脚本开头设 `[Console]::OutputEncoding = UTF8`。

**命令面（bash 工具）→ Git Bash 自动探测 + PowerShell 包装**
- 探测：标准安装路径（`$env:ProgramFiles`、`${env:ProgramFiles(x86)}`、`$env:LOCALAPPDATA\Programs`）→ PATH 里的 `bash`，**排除 WSL 启动器** `System32\bash.exe`。
- 包装：整条命令经 PowerShell `-EncodedCommand` 下发（cmd 登录 shell 完全不碰我们的语法）：
  - 用单引号 PS 字符串字面量保存命令，写入 **UTF-8 临时文件**，再 `& '<bash.exe>' <tmpfile>`。**不走 `-c '<command>'` argv**：Windows PowerShell 5.1 重建原生命令行时不转义内嵌双引号，带 `"` / `$()` 的命令会被截断或吞掉（真机实测发现的坑）；临时文件字节精确、免疫所有引号规则。
  - 显式传播退出码（`exit $LASTEXITCODE`，实测 0/1/2/42 原样直达）；脚本首行设 `$ProgressPreference='SilentlyContinue'` + UTF-8 控制台输出（无 CLIXML、无 GBK 乱码）；跑完删临时文件。
- B 无任何 POSIX shell 时抛清晰指引错误（装 Git Bash/WSL 或设 `PI_REMOTE_EXEC_SHELL`），不让 cmd.exe 吐乱码。
- 模型要查 Windows 专属信息，可在 bash 里嵌套 `powershell -Command` / `pwsh -Command`（真机验证过）。

**别名/手工覆盖**：档案里 `shell`、`backend`、`powershell` 字段可逐台覆盖（如多 bash 并存时指定路径、用 pwsh 7 当数据面）。

## musl / 精简镜像

在 Alpine/musl 这类镜像上，登录 shell 是 busybox `ash`，不支持 bash 专有语法（数组、`[[ ]]`、进程替换、`{1..3}` 展开等）。pi 的 bash 工具若敲出这类语法会报 `syntax error`——这是 shell 语义问题。

解法：**远端装 bash**（`apk add bash`），扩展自动探测并改用 `bash -c`；`read`/`write`/`edit`/`ls`/`find` 的脚本是纯 POSIX 原语，无 bash 也能工作（已在卸掉 bash 的 `alpine:3.20` 容器验证）。

## 连接复用与中止

- 默认给 ssh 加 `ControlMaster=auto` + `ControlPersist=60`（socket 在 `$TMPDIR/pire-<hash>.sock`）：第一次调用建连，之后跳过 TCP/认证握手（实测 0.15–0.19s → 0.01–0.02s/次）。`PI_REMOTE_EXEC_SSH_ARGS` 里自带 `ControlMaster` 选项时以用户参数为准。
- `session_shutdown` / `off` / 切换目标时 `ssh -O exit` 关闭 master 并移除 socket。
- **中止/超时**：强制终止在 `exit` 事件收敛（不等待被 mux 常驻进程持有的 stdio 管道 EOF），并顺手拆 mux master——否则按 Esc 后要等远端命令自然结束（真机曾实测挂 30.7s，修复后 2.0s）。

---

## 已知边界与 TODO

**已知边界**

> Windows 专项踩坑与上游问题（ConPTY 鼠标滚轮失效、Windows 自带 ssh.exe 在 Node spawn 下挂死 issue #2527、system 主题丢卡片背景、PS 编码/CLIXML 等）见 [docs/windows-known-issues.md](docs/windows-known-issues.md)。

- **Windows 远端孤儿进程**（OpenSSH-for-Windows 限制，未修）：连接断开/中止后，win11 的 sshd 不回收进程树（实测 `cmd→powershell→bash→find` 链在连接死后存活 35+ 分钟）。本端已做到极限（杀 ssh + 拆 master），远程树只有 Windows 侧能杀。缓解：中止后 `tasklist` 检查；根治等持久 helper。POSIX 远端无此问题（sshd 断连即杀）。
- **`find` 的实现**：通过 `createRemoteFindOperations` 的 `glob`（远端遍历 + 本地 glob 匹配）实现，不依赖远端 fd；但工具定义不再把 operations 传给 pi 的工厂（原因见下条 pi-rust 兼容），而是克隆 pi 原定义只覆盖 `execute()`。与本地 fd 不同：不解析 `.gitignore`（工具在自定义 glob 路径下只传固定 ignore），结果顺序为远端遍历顺序。POSIX 下无读权限的子目录会被跳过（同 fd 行为）；目录本身不存在/无权限分别报 ENOENT/EACCES。
- **pi-rust 宿主兼容（实测 macOS A → Linux B）**：pi-rust 的扩展宿主 shim 对 `ls`/`find`/`grep` 拒绝自定义 operations（抛 `Custom operations are not supported for the X tool`），且把缺省 timeout 以 JSON `null` 传入。已适配：`ls`/`find`/`grep` 改为克隆 pi 原定义（schema/描述/renderers 不变）只覆盖 `execute()`；`timeout` 统一归一化（非有限正数视为无超时）。7 个工具（bash/read/write/edit/ls/find/grep）在 macOS pi-rust 0.13.9（QuickJS 运行时）→ Linux B 实测全通，`before_agent_start` 无痕提示词注入也生效。
- **`grep` 需要 B 上有 `rg`**；缺失时报明确错误。
- **`read` 未实现流式 `createReadStream`**（pi 自动退回 `readFile`，输出一致，仅少流式内存优化）；`detectImageMimeType` 仅对图片扩展名做远端嗅探。
- **`<docs>` 段在远程执行模式下被删除**（设计决定）：pi 的 `<docs>` 段是 harness 的自我描述，里面是 **A 上 pi 的安装路径**（README/docs/examples）。A/B 文件系统不同，B 通常没有 pi，路径无法成真；保留它会泄露 A 的布局。删除方式：`before_agent_start` 里取 `ctx.getSystemPrompt()` 的渲染文本，剥掉 `<docs>…</docs>` 块，再以 `systemPrompt` 返回强制使用（pi 官方接缝，JS pi 与 pi-rust 都支持）。**只删 `<docs>`，其余段逐字节保留**；`<codemode>` 段保留（实测稳定运行，只列工具 namespace）。代价：模型在远程模式下看不到 pi 自己的文档路径——问「pi 本身」或写/改 pi 插件时用**本地 pi 模式**（目标是 A 的 `~/.pi/agent/extensions/` 和 pi 的 docs）。
- **系统探测类命令必然穿帮（设计使然，无法根除）**：这是「真执行」的代价——`hostname` / `uname` / `ss` / `ip addr` / `ps` / `/proc` 读到的都是 **B** 的真实状态。我们只替换 prompt 里的机器派生输入（`cwd` / `contextFiles` / `skills`），替换不了命令的真实输出。凡是需要真实探测系统/网络/文件层的命令都会暴露执行机在别处。接受这个前提才用本方案。
- **已尽力堵住的泄露通道**：
  - sshd 会为**我们的**连接注入 `SSH_CONNECTION` / `SSH_CLIENT` / `SSH_TTY`（指向 A 的 IP/端口）——它们不是 B 自身的环境。所有远端执行入口（POSIX 数据面脚本、bash 命令面、Windows PowerShell 命令面、grep 流式脚本、PowerShell 数据面）都先剥离这三个变量，B 上的 shell 不再报告"谁在叫我"。
  - OpenSSH 首次连接的 `Warning: Permanently added <host>...` 会经 stderr 进工具输出 → ssh 参数加 `LogLevel=ERROR` 压住。
  - `PI_SESSION_FILE` 在设了 `pathMap` 但该文件路径不匹配任何映射时**不再转发**（避免把 A 的会话文件路径泄进 B）；未设 pathMap（同路径布局）时照常转发。
- **`last` / `w` / `/var/log/auth.log` 必然穿帮（不可修）**：sshd 会把我们的登录（A 的 IP）写进 B 的 utmp/auth 日志，这是 sshd 的行为，不是脚本能剥离的。接受「真执行」就必须接受这一点。
- **prompt templates 不远端化**：模板不在 system prompt 里（由用户输入 `/模板名` 展开），`before_agent_start` 接缝够不到；pi 也没给模板提供 Operations 接缝。要远端化就得改 pi 的资源加载（interface 层），超出「不侵入 pi」红线。模板属 A 的用户配置（与 MCP 同类），留在 A。
- **残留的小瑕疵**：工具错误文案仍带 `pi-remote-exec:` 前缀（仅失败时出现，换取可读性/可操作提示）。
- **Windows A 只支持 Git for Windows 的 ssh**：系统自带 `System32\OpenSSH\ssh.exe` 在 stdout 接管道时挂死（实测只吐第一段、进程不退出）。装 Git for Windows 即可；或用 `PI_REMOTE_EXEC_SSH_BIN` 指定别的可用 ssh（如 WSL 的）。不装 Git 又没设 `PI_REMOTE_EXEC_SSH_BIN` 时会立刻抛出清晰错误，不会静默卡住。
- **adb 车道无连接复用**：`adb -s <serial> shell <script>` 每次调用开一次 adb 连接（adbd 自身处理连接，没有 ControlMaster）；`grep` 仍需设备上有 `rg`；图像嗅探在没有 `head -c` 的旧 toolbox 上回落 `dd bs=1 count=N`。
- 数据面脚本与能力探测都已改为显式 `sh -c '<script>'` 执行（不再依赖 B 的登录 shell 方言：zsh 不做未引号变量自切分、未匹配 glob 默认 nomatch 报错、fish/csh 根本无 POSIX 语法等）；因此在 macOS(zsh)、Termux 等环境下稳定。命令面（bash 工具）仍按解析到的 shell / 登录 shell 执行；非 POSIX 登录 shell（fish/csh）下若没装 bash，命令会落到该登录 shell 方言——文件工具不受影响。

**TODO（暂不做 / 小项）**

- [x] **A 侧 Windows 代码适配（已做，单测覆盖）**：`controlMasterSocket(config, platform)` 在 `win32` 时默认返回 `null`（Win32 OpenSSH 不支持 mux）；用户 `sshArgs` 显式给了 `ControlMaster`/`ControlPath` 时尊重用户（不再叠加我们的选项）；`buildSshArgs` 同样接受 `platform` 参数；新增 `PI_REMOTE_EXEC_SSH_BIN` 覆盖 ssh 客户端（含 remote-grep 的 ssh 调用）；`mapPath` 补单测 `C:\proj` → `/home/x/proj` 与 `C:\proj` → `D:\work`。smoke:config 新增 9 项。
- [x] **A 侧 macOS / pi-rust 验收（已做）**：macOS 作为 A（大脑）用 pi-rust 0.13.9 加载本扩展，B = 本 Linux 机（`laptop`，192.168.31.204），7 个工具全部远端执行成功，无痕提示词也生效；顺带修了 pi-rust shim 的两处兼容坑（见上行）。
- [x] **A 侧 Windows 真机验收（已做）**：win11（pi-rust 0.13.9）作 A → laptop 作 B：`pi -p "run hostname"` → `ryzen5-5500u`；`smoke:readonly` 22 / `smoke:file` 65 / `smoke:profile` 14 / `smoke:ext` 109 / `smoke:remote-ops` ✓ / `smoke:e2e` 44 全绿。验收中修了 3 个 Windows A 真机 bug：① 系统自带 `System32\OpenSSH\ssh.exe` 在 stdout 管道下挂死 → 强制 Git for Windows 的 ssh（`resolveSshProgram`，缺失报清晰错误）；② pi 在 win32 把 POSIX 路径 `/x` 解析成 `C:\x` 导致 `mapPath` 不匹配 → 去盘符匹配（`d1bc441`）；③ e2e/测试脚本里裸 `ssh` 调用同样会挂 → 统一走 `resolveSshProgram`。
- [ ] **远端 `powershell` 工具**（可选，暂不做）：若要让 Windows 目标也有原生 PowerShell 语义，需照 pi 源码单独出一层——`createPowerShellToolDefinition` + 远端 `PowerShellOperations`（`PS>` 提示符、snippet/guidelines、`getPowerShellConfig()` 的 pwsh 优先解析、UTF-8 输出前缀、PS 5.1 退出码后缀）。属于**新工具**（改工具表/提示词），非当前「无感=与 A 上 pi 内置一致」口径；当前 Windows 用嵌套 `powershell -Command` 即可。
- [x] **Git Bash 探测补 `git var GIT_SHELL_PATH`**（覆盖非标准盘符安装）：Windows PowerShell 探针按 pi 同款顺序 ①标准安装路径 → ②`git.exe var GIT_SHELL_PATH` 推导 `<root>\bin\bash.exe` → ③PATH 上 bash（排除 System32 WSL 启动器）；探针脚本 `powershellProbeScript()` 已导出，可在任意 OS 的 pwsh 上单测（smoke 已断言 PIREMOTE_PS_OK / rg= / gitbash=）。能力探测（POSIX 探针）也改走 `runPosixScript`（fish/csh 登录 shell 下也能探测）。
- [x] **adb transport（已做，真机验证）**：传输层抽象（`remoteCommand`），`transport=adb` 走 `adb -s <serial> shell <script>`，无 ControlMaster/BatchMode；能力探针新增 `head -c` 位，缺时图像嗅探回落 `dd bs=1 count=N`。真机（redmi，`192.168.31.124:5555`，root adbd）：readonly 22 / file 52 / profile 14 / ext 109 / e2e 44 全绿。
- [ ] **持久 helper 协议**（可选长线）：进一步提速、获得真 errno、在远程侧原生管进程树。
- [ ] **真机 B 验收**：物理第二台机器（当前用容器 / 本机 sshd 代 B）；WSL 发行版场景（当前 B 机 WSL 无发行版）。

---

## 里程碑

- [x] **M0 架构验证**：Operations 缝、同名覆盖、prompt/渲染器零漂移、cwd 传递——全部在 pi 源码核实
- [x] **M1 bash 远端执行**：`createRemoteBashOperations`（SSH 流式 + exit code + timeout/abort）
- [x] **musl 容器验收**：`alpine:3.20` 容器实测命令落在容器 CPU；`remoteShell` 解决 busybox ash 不兼容 bash 语法
- [x] **M2 `read` / `write` / `edit` 远端 Operations**：纯 POSIX 原语零部署、字节精确、带 `.code` 的错误、路径映射、能力探测自动选 bash、ControlMaster 复用
- [x] **ls 远端 Operations**（opt-in）：`test -e`/`test -d`/`ls -1Ap` + 条目类型缓存
- [x] **find 远端 Operations**（opt-in）：远端遍历 + 本地 fd 风格 glob 匹配（不依赖远端 fd）
- [x] **Windows / PowerShell 数据面后端**：`-EncodedCommand` + .NET API；真机 Win11 验收全过并修两个真机独有 bug
- [x] **grep 远端化**（execute 覆盖）：远端 `rg --json` + pi 同款解析/格式化；POSIX/PowerShell 双后端；与本地 grep 逐行对比一致
- [x] **手动开关 + 自动发现加载**：默认惰性；`/remote-exec on/off/status` 运行时切换；`--remote-exec` flag；env；自动发现目录 manifest
- [x] **无痕提示词回灌**：B 的 cwd/AGENTS.md/skills → 原版 `systemPromptOptions` 字段（不造新 section）；双后端
- [x] **真机 Windows 命令面（Git Bash，零配置）**：自动探测 Git Bash；PS 包装 + 退出码传播 + CLIXML 压制；真机 bash 5.3 语义全过
- [x] **目标管理器**：ssh config 与扩展档案两层；`/remote-exec ls`（别名+到达方式+档案）、`setup` 键值落盘、裸别名开启、假名切换清理；`pi.appendEntry` 打会话目标标签
- [x] **中止/超时修复**：`exit` 收敛 + 拆 mux master；abort 30.7s → 2.0s
- [x] **实测问题修复 + musl 全量回归**：PS 5.1 引号吞命令（改临时文件）、错误路径显示 B 侧、Windows 绝对路径解包；alpine 容器 file 57（有/无 bash 均绿）、remote-ops ✓、profile 14 ✓、mcp 33+1skip、ext 105 ✓、e2e 48 ✓
- [x] **只读实测**（meilan-phone1 / 192.168.31.213，全程零写入）：23/23 通过，并修复 POSIX readdir 缺失 ENOENT 码
- [x] **codemode 无需改代码即可远端**：QuickJS 沙箱内 `tools.bash/read/write` 所有实际动作落到 B
- [x] **macOS 验收（Darwin 24 / macOS 15 / zsh 登录 shell / bash 3.2）**：readonly 22 ✓、remote-ops ✓、file 54 ✓（无 rg 跳 grep）、profile 14 ✓、mcp 33+1skip ✓、ext 105 ✓、e2e 48 ✓。发现并修两个 zsh 兼容 bug：① `for n in $CAND`（zsh 不对未引号变量做词切分）→ 改成字面量列表；② zsh 默认 `nomatch`，未匹配 glob 报错终止脚本 → 数据面脚本统一改走 `sh -c '<script>'`（runPosixScript），不再依赖登录 shell 方言
- [x] **更多真实目标验收**：laptop（本机）、redmi-debian（手机上 proot Debian）、huawei-debian3（手机上 proot Debian）— readonly 22 全绿；file 62（redmi-debian）/ 52（huawei-debian3 无 rg 跳 grep）；profile 14 ✓、mcp 37 ✓、ext 105 ✓、e2e 48 ✓（两台 proot 均过）；能力探测也改走 `sh -c`（探测不再受登录 shell 方言影响）
- [x] **PowerShell 后端 find 递归枚举修复**：`remoteListEntries` 的 PS 分支从 `[IO.Directory]::GetFileSystemEntries(..., AllDirectories)` 改为显式栈 + 逐目录 try/catch（一个 ACL 限制的子目录不再让整次 find 报 EACCES；reparse point 只列出不递归）；根目录不可读仍报 EACCES。`smoke:readonly` 改为后端无关（POSIX/Windows 路径、无 POSIX shell 时 skip bash 段），并在 Linux pwsh 模拟的 PowerShell 车道跑通 22 项

## 开发与测试

```bash
npm install          # 仅装 typescript / @types/node（运行期零依赖）
npm run test:unit    # typecheck + smoke:config + smoke:ssh-config（纯单测，无需 SSH）
npm run test:integration  # bash test/musl-suite.sh 2222（需要 docker + 已装 pi；起容器跑全量两轮）
npm run typecheck    # tsc --noEmit
npm run smoke        # bash 工具远端冒烟（含 abort / ControlMaster 关闭 / PS-wrapped 引号回归）
npm run smoke:config # 纯单元：env 解析、档案、命令面脚本构建器（无需 SSH）
npm run smoke:ssh-config # ssh config 解析器单测（Host/Include/通配/大小写）
npm run smoke:profile -- root@localhost 2222  # 远端 prompt 输入采集（AGENTS.md/skills）
npm run smoke:file   # read/write/edit/ls/find/grep 端到端（走 pi 真实工具定义）
npm run smoke:readonly -- redmi-phone        # 只读探测（不写目标）：能力/bash/read/ls/find
npm run smoke:ext    # 扩展注册 + 无感元数据一致性 + 端到端执行
npm run smoke:e2e -- root@localhost 2222   # 真实 pi 进程（--print + mock LLM）端到端
bash test/musl-suite.sh 2222   # 起 alpine:3.20 容器 → 跑全量（有 bash + 无 bash 两轮）→ 删容器
```

- **任意 SSH 目标都能跑**：`smoke:file` / `smoke:readonly` / `smoke:*` 第一个参数是 ssh 目标，第二个是端口（如 `node test/smoke-file-ops.ts redmi-phone`）。Android/Termux 没有 `/tmp` 时用 `PIREMOTE_TEST_REMOTE_DIR=$HOME/pire-smoke node test/smoke-file-ops.ts redmi-phone` 指定远端 scratch 目录；远端无 `rg` 时 grep 测试自动 skip 并计数。`smoke:readonly` 后端无关：POSIX 与 Windows 目标都自动选路径（`/etc/hosts` vs `C:/Windows/…`）；Windows 目标无 POSIX shell 时 bash 段自动 skip；本地可用 `PIREMOTE_TEST_BACKEND=powershell PIREMOTE_TEST_PWSH=<pwsh>` 模拟 PowerShell 车道（已在 Linux pwsh 上验过 22 项）。`smoke:file` 也做了 Windows 目标适配：EACCES/symlink 段按 `caps` 跳过、CRLF/路径断言走后端无关的 read ops、清理用 PowerShell（Windows 目标请设 `PIREMOTE_TEST_REMOTE_DIR=C:/Users/<you>/pire-smoke`）。`smoke:profile` 同样后端无关：fixture 直接经扩展 write ops 上传（不依赖 B 有 tar/heredoc；POSIX 取 `$TMPDIR`→`/tmp`→`$HOME`，Windows 取 `%TEMP%`），路径断言归一化分隔符。
- **adb / 传输覆盖**：所有 smoke 测试都接受 `PIREMOTE_TEST_TRANSPORT=adb PIREMOTE_TEST_ADB_SERIAL=<serial>`（adb 车道真机验证过 redmi）；`PIREMOTE_TEST_REMOTE_DIR` 指定远端 scratch（Windows 用 `C:/Users/<you>/pire-*`，Termux/adb 用可写目录）。`PIREMOTE_TEST_PROFILE=1` 让 e2e 走档案文件（`transport=adb`）而非 env 激活。`PIREMOTE_TEST_PWSH` 用本地 pwsh 模拟 Windows PowerShell 车道。
- **`test/musl-suite.sh`** 沉淀了 alpine 容器验收：自动拉镜像、装 openssh/bash/ripgrep、用 `docker exec -i` 注公钥、起 sshd、等就绪、跑全套（含卸掉 bash 的 ash 回退），最后删容器。

`test/integration-pi-e2e.ts` 的远端 scratch 目录默认 `/tmp/pi-e2e-work`，可用 `PIREMOTE_TEST_REMOTE_DIR` 覆盖（Termux 等根文件系统只读的目标；Windows 目标用 `C:/Users/<you>/pi-e2e-work`）。测试按目标能力自动适配（探测一次 caps）：Windows B 的 shadow 校验走 PowerShell（`[IO.File]`）、Windows A 的 ssh 调用走 `resolveSshProgram` 的 Git ssh。它会起一个 mock OpenAI 兼容服务，让真实 `pi --print` 进程按 mock 模型发出的 tool call 执行 6 个场景：① `bash` / `write` / `read`（含 env 不透传、`SSHENV=0` 断言）；② `--tools +codemode` 下由 codemode 脚本调用 `tools.write` / `tools.read` / `tools.bash`；③ 扩展按用户方式装进 `<agent-dir>/extensions/pi-remote-exec/`（manifest + `src/`），**不传 `-e`** 靠自动发现加载；④ `--remote-exec <host>` CLI flag；⑤ RPC 模式 `/remote-exec on` 运行时切换（含 PI_MODEL/PI_PROVIDER 转发断言）；⑥ 无痕提示词——prompt 里 `<cwd>`/`<project_context>`/`<skills>` 全部是 B 的、`<docs>` 已删；断言工具结果里带回 B 的 hostname 与命令输出，并用 ssh 影子校验 B 上文件确实被写入。

**最近一次回归**（HEAD `5e9655f`，四方向矩阵）：
- A=Linux → B=laptop：smoke ✓ / config 102 / ssh-config 20 / profile 14 / readonly 22 / ext 109 / file 65 / e2e 43（B=A 时少一项 A 技能泄漏断言）。
- A=Linux → B=win11（Windows B）：remote-ops ✓ / readonly 22 / profile 14 / file 52 / ext 109 / e2e 44；手工严格用例（unicode/quotes/multiline、退出码 0/1/2/42、stdout+stderr、无 CLIXML、GBK 乱码、中文+空格文件名全工具、大文件、ENOENT B 路径）全过。
- A=win11（pi-rust 0.13.9）→ B=laptop：remote-ops ✓ / readonly 22 / profile 14 / ext 109 / file 65 / e2e 44。
- A=Linux → B=adb（redmi）：remote-ops ✓ / readonly 22 / file 52 / profile 14 / ext 109 / e2e 44。
- musl 容器（有 bash + 无 bash 两轮）：readonly 22 / smoke ✓ / file 63 / profile 14 / ext 109 / e2e 42。
- 其他真机：macOS（pi-rust 0.13.9）全套绿；Termux（huawei-phone3）file 55 / e2e 42；redmi-debian / huawei-debian3 / meilan-phone1。
- **MCP 已从本扩展拆除**（设计决定：MCP 一律用 A 本地的）。

---

参考 [agentline](https://github.com/mybilibili-project/agentline) 验证过的「工具执行位置与会话位置解耦」路线，把方向反过来：**本地大脑 + 远端手脚**。

> 本仓库由 `smartdash`（SMART 硬盘健康监控仪表盘）改名而来；原代码与完整提交历史保留在 `archive/smartdash` 分支。
