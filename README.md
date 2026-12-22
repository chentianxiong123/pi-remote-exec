# pi-remote-exec

让 pi 的内置工具在远端真实执行，agent 完全无感。

## 是什么

pi 会话（大脑 / system / 上下文）留在本地，但 `bash` / `read` / `write` / `edit`（以及可选启用的 `ls`）的**真实执行**落到远端机器：真实 fork/exec、真实文件系统与网络。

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

## 配置（环境变量）

| 变量 | 说明 | 示例 |
|---|---|---|
| `PI_REMOTE_EXEC_HOST` | **必填**。SSH 目标：`user@host` 或 ssh config 别名 | `dev@192.168.1.50` |
| `PI_REMOTE_EXEC_SSH_ARGS` | 可选。追加的 ssh 参数（空格分隔） | `-i ~/.ssh/id_ed25519 -p 2222` |
| `PI_REMOTE_EXEC_PATH_MAP` | 可选。A/B 机路径前缀映射（用于 cwd **和文件路径**） | `/home/a=/home/dev,/data=/mnt/data` |
| `PI_REMOTE_EXEC_SHELL` | 可选。远端执行命令所用的 shell；`login` = 强制用登录 shell（关闭自动探测）（见下方 musl 说明） | `bash` |

未设置 `PI_REMOTE_EXEC_HOST` 时扩展不注册任何工具，`bash`/`read`/`write`/`edit` 保持内置本地行为（安全降级）。

### 能力探测（对 agent 不可见）

首次调用时扩展会在远端跑一次探测（`uname -s`、`$SHELL`、`command -v bash`）并缓存结果：
- 远端有 `bash` → 自动以 `bash -c '<command>'` 执行 `bash` 工具命令（拿到完整 bash 语义）；
- 没有 `bash`（如 Alpine 未装）→ 回落到登录 shell；
- 设 `PI_REMOTE_EXEC_SHELL=<path>` 可显式指定，`PI_REMOTE_EXEC_SHELL=login` 关闭自动探测。

### 连接复用（ControlMaster）

默认给 ssh 加 `ControlMaster=auto` + `ControlPersist=60`（socket 在 `$TMPDIR/pire-<hash>.sock`），
第一次调用建立连接，之后每次工具调用跳过 TCP/认证握手：实测容器上 **0.15–0.19s → 0.01–0.02s/次**。
`PI_REMOTE_EXEC_SSH_ARGS` 里自带 `-o ControlMaster=...` 时以用户参数为准（OpenSSH 先出现的选项生效）。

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

### musl / 精简镜像（Alpine 等）注意

在 Alpine/musl 这类精简镜像上，登录 shell 是 busybox `ash`，
**不支持 bash 专有语法**（数组 `a=(...)`、`[[ ]]`、进程替换 `<(...)`、`{1..3}` 展开等），pi 的 `bash`
工具若敲出这类语法会报 `syntax error`。常用 POSIX 工具（ls/grep/find/sed/awk/tar…）busybox 都自带，不受影响。

解法：**远端装 bash**（Alpine：`apk add bash`），扩展会自动探测到并改用 `bash -c '<command>'`；
`read`/`write`/`edit` 的 shell 脚本是纯 POSIX，无 bash 也能工作（已在卸掉 bash 的容器上验证）。

已在 `alpine:3.20`（musl）容器实测：装有 bash 时自动使用 bash（数组/`[[ ]]`/`${v//x/Z}` 全过）；
卸掉 bash 后探测到 `hasBash=false` 并回落到 ash，文件操作 19 项检查仍全绿。

## 使用

远端机器只需跑着 `sshd`，**无需安装任何 daemon / 运行时**。

```bash
# 方式一：临时加载（快速验证）
PI_REMOTE_EXEC_HOST=user@remote-host pi -e /path/to/pi-remote-exec/src/index.ts

# 方式二：装为全局扩展（自动发现 + /reload 热重载）
mkdir -p ~/.pi/agent/extensions/pi-remote-exec
# 把 src/ 与 package.json 放进去（或 symlink 本仓库）
```

## 已知边界（pi 自身 seam 的限制）

- **`grep` / `find`**：pi 的这两个工具在 `execute()` 里直接 `spawn` 本地的 `ripgrep` / `fd`（`ensureTool("rg")` 自动下载），`GrepOperations` 只有 `isDirectory`，`FindOperations` 只有 `exists`/`glob`——**搜索进程本身没有远端 seam**（pi 源码注释原文：*"The search always runs the local ripgrep; to search a remote system, override the tool's execute()."*）。要远端化必须重写 `execute()`（或做 `rg`/`fd` 的 PATH 转发 shim，并承担远端需装 rg/fd 的部署），与「零漂移」冲突，故暂未纳入；不影响默认激活的四个工具。
- **Windows 原生远端**：当前实现全部是 POSIX shell 原语（busybox/GNU/BSD/macOS 通用）。原生 Windows 的 OpenSSH 默认是 cmd/PowerShell，没有 POSIX userland——数据面（read/write/edit/ls）需要另写 PowerShell 后端（系统自带、零部署），命令面 `bash` 契约则依赖 WSL/Git Bash 等 POSIX 层或按平台配对（Windows 脑→PowerShell 工具）。能力探测已留出 `os` 字段作为后续按平台选后端的入口。

## 里程碑

- [x] **M0 架构验证**：Operations 缝、同名覆盖、prompt/渲染器零漂移、cwd 传递——全部在 pi 源码核实
- [x] **M1 bash 远端执行**：`createRemoteBashOperations`（SSH 流式 + exit code + timeout/abort），独立冒烟测试通过
- [x] **musl 容器验收**：`alpine:3.20` 临时容器（sshd，端口映射，tmpfs）实测命令落在容器 CPU；补 `remoteShell` 选项解决 busybox ash 不兼容 bash 语法的问题
- [x] **M2 `read` / `write` / `edit` 远端 Operations**：纯 POSIX 原语零部署实现、字节精确、带 `.code` 的错误、路径映射、能力探测自动选 bash、ControlMaster 连接复用；19 项文件操作端到端检查 + 43 项零感知元数据一致性检查在 musl 容器通过
- [x] **ls 远端 Operations**（opt-in，`defaultActive: false`）：`test -e`/`test -d`/`ls -1Ap` + 条目类型缓存
- [ ] **M3** Windows/PowerShell 文件后端、`rg`/`fd` 转发或 grep/find 远端 execute、`codemode`、持久 helper 协议
- [ ] 真机 B 验收：agent 在 pi 里敲命令，确认落在 B 的 CPU

## 开发

```bash
npm install          # 仅装 typescript / @types/node（运行期零依赖）
npm run typecheck    # tsc --noEmit
npm run smoke        # bash 工具远端冒烟测试（默认打 localhost）
npm run smoke:file   # read/write/edit/ls 端到端冒烟（走 pi 真实工具定义）
npm run smoke:ext    # 扩展注册 + 零感知元数据一致性检查 + 端到端执行
```

参考 [agentline](https://github.com/mybilibili-project/agentline) 验证过的「工具执行位置与会话位置解耦」路线，把方向反过来：**本地大脑 + 远端手脚**。

---

> 本仓库由 `smartdash`（SMART 硬盘健康监控仪表盘）改名而来；原代码与完整提交历史保留在 `archive/smartdash` 分支。