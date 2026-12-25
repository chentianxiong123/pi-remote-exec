# Windows 侧已知问题与踩坑记录

本文记录在 Windows 11 24H2（build 26100）上实测到的 OpenSSH / ConPTY / PowerShell 相关问题，以及本扩展对应的处理方式。部分问题不在本扩展代码里（上游 Windows OpenSSH / ConPTY 限制），记录在此避免重复踩坑。

---

## 1. Windows 自带 `ssh.exe` 在 Node 子进程/管道 stdio 下挂死（已提上游 issue）

- **现象**：在 Node.js 里用 `child_process.spawn("C:\\Windows\\System32\\OpenSSH\\ssh.exe", args, { stdio: ["ignore","pipe","pipe"] })` 执行远端命令，远端命令实际执行、stdout 也收到了输出，但 **`ssh.exe` 进程永远不退出**（`exit` / `close` 事件不触发），只能强杀。
- **环境**：Windows 11 24H2（build 26100），`OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2`，Node v24.19.0。Linux 客户端是正常 OpenSSH，Git for Windows 的 ssh 也正常。
- **复测（清理环境后多轮重复）**：最小参数 `laptop echo HI`、加 `-o BatchMode=yes`、加 `-o StrictHostKeyChecking=no`、加 `UserKnownHostsFile=/dev/null`、加 `-n -T` —— **全都 100% 挂死**（4s 超时仍存活）；同样脚本换 Git Bash 的 `C:\Program Files\Git\usr\bin\ssh.exe`（MSYS2 `OpenSSH_10.5p1`，依赖 `msys-2.0.dll`）**每次 200–500ms 正常退出**、退出码/引号/中文输出全对。
- **直接 cmd 调用**（控制台直接继承句柄）通常正常——问题只在 stdio 是管道/子进程句柄时出现；挂死后会留下 stale `ssh.exe` 进程。
- **上游 issue**：[PowerShell/Win32-OpenSSH#2527](https://github.com/PowerShell/Win32-OpenSSH/issues/2527)（相关旧 issue：#1330 closed、#1427 open、#1748 open）。
- **本扩展的处理**：Windows A 侧强制使用 Git for Windows 的 ssh（`resolveSshProgram()`：`C:\Program Files\Git\usr\bin\ssh.exe` 或 `Program Files (x86)`），找不到时抛出清晰错误而不是静默回落系统 ssh；`PI_REMOTE_EXEC_SSH_BIN` 始终最优先。相关单测在 `smoke:config`。

---

## 2. 经 `ssh win11` 进 Windows 后 pi TUI 鼠标滚轮失效（Windows sshd 的 ConPTY 限制）

- **现象**：从 Linux Konsole / Termux `ssh win11` 进去跑 pi-rust（或官方 JS pi），fullscreen 模式下滚动条能显示，但**滚轮滚不动、滚动条拖不动**。本机 Linux 直接跑 pi 正常。
- **根因**：Windows OpenSSH sshd 在服务端用 **ConPTY** 起进程；ConPTY（conhost）会吞掉鼠标上报相关的 DECSET 序列（`ESC[?1000h` / `?1002h` / `?1003h` / `?1006h`）以及反向的 SGR 鼠标事件，终端从未进入鼠标上报模式，滚轮事件根本不会发给程序。
- **直接证据**（pty 抓原始字节）：
  - 本机 Linux 跑 pi：输出含 `\x1b[?1049h\x1b[?7l\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h…`
  - 经 `ssh win11` 跑同一个 pi：只剩 `\x1b[?1049h\x1b[?1004h…`，鼠标模式序列全部消失。
- **佐证**：Win32-OpenSSH wiki（TTY/PTY：*"On the server side, OpenSSH sshd server component uses conpty support"*）；psmux 文档 "Mouse Over SSH"（*"ConPTY consumes output DEC private-mode sequences such as ESC[?1000h, ESC[?1002h, ESC[?1006h…"*）；`0dian/wssh` 仓库（专修此问题）；microsoft/terminal #4973、#376；Win32-OpenSSH #1158、#1863。
- **不是配置问题**：`sshd_config` 没有禁用 ConPTY / 开启鼠标转发的开关；与 pi 配置、本扩展无关。
- **Workaround**：
  1. 键盘滚动（不受影响）：`PageUp`/`PageDown` 翻页，`Ctrl+Up`/`Ctrl+Down` 上下条消息，`Ctrl+Home`/`Ctrl+End` 顶/底。
  2. 在 win11 本地 Windows Terminal 直接跑 pi（不走 ssh/ConPTY），或把 pi 跑在 Linux/WSL 里从外部 ssh 进去（真 pty）。
  3. 临时 `"tuiMode": "regular"`：用终端原生回滚（无应用内滚动条/fullscreen 布局）。
  4. 绕开 Windows sshd 的 ConPTY：极客方案是用 MSYS2/Cygwin sshd 或 `ssh -T` + 自制现代 ConPTY relay，成本高，不推荐。
- **关于 Git Bash 的 ssh 能否解决**：**不能**。此问题在服务端 win11 sshd 的 ConPTY，客户端换哪个 ssh 都一样。Git Bash ssh 只对「Windows 客户端 → Linux 服务器」方向有好处（MSYS2 ssh + mintty 自身支持鼠标）。

---

## 3. pi-rust 默认 `system` 主题在 SSH 下丢卡片背景色

- `theme` 未配置时默认 `system`：它依赖终端通过 OSC 10/11/4 查询回报前景/背景/调色板。经 SSH（Windows ConPTY / Termux ssh）收不到回报时，走 `crates/pi-coding-agent/src/theme/system.rs` 的 `indexed_colors()` 兜底，`is_panel(token)` 直接返回空字符串 → `userMessageBg` / `toolPendingBg` / `toolSuccessBg` / `toolErrorBg` 等卡片背景全部变成终端默认色（看起来像丢了）。与 `COLORTERM` / `PI_TRUE_COLOR` 无关。
- **处理**：显式设置主题，如 `{ "theme": "dark" }`。
- 滚动条显示还依赖 `"tuiMode": "fullscreen"` 和 `"fullscreenScrollbar": "always"`（默认 `auto` 只在内容溢出且刚滚动时短暂显示）。

---

## 4. Windows B（PowerShell 5.1 数据面 / Git Bash 命令面）的编码与噪声坑（已修）

- **CLIXML 泄露**：PS 5.1 在 stderr 是管道时会把 progress 记录序列化成 `#< CLIXML … <Objs>`；`$ProgressPreference = 'SilentlyContinue'` 必须写在脚本**第一条语句**（第一个 cmdlet 会触发模块自动加载进度，设晚了就漏），`runPowerShell()` 包装同样前置；Node 侧 `stripClixml()` 兜底。
- **GBK 乱码**：PowerShell 控制台默认代码页 GBK，消息里的 UTF-8 字符（em dash 等）会变 `??`；包装脚本开头统一 `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)`。
- **PowerShell `WriteLine` 的 CRLF** 会污染 `readdir` 条目名 → 已 strip。
- **.NET `DirectoryNotFoundException`** 会误报 EACCES → 已按 ENOENT 处理。

---

## 5. Windows A 的路径解析 / 其他（已修）

- pi 在 win32 上会把 POSIX 风格绝对路径 `/pi-work` 解析成 `C:\pi-work`；`mapPath` 在 `from` 是 POSIX 绝对前缀、输入带盘符时按去盘符形式比较，映射仍生效（`smoke:config` 有单测）。
- `win32` 默认禁用 ControlMaster（Win32 OpenSSH 不支持 mux）；用户 `sshArgs` 显式配置时尊重用户。
- pi-rust 缺省 timeout 以 JSON `null` 传入 → `positiveTimeout()` 归一化。

---

## 6. 仍未解决的 Windows 限制

- **Windows 远端孤儿进程**（OpenSSH-for-Windows 限制）：连接断开/中止后 win11 的 sshd 不回收进程树（实测 `cmd→powershell→bash→find` 链在连接死后存活 35+ 分钟）。本端已做到极限（杀 ssh + 拆 master），根治等持久 helper。POSIX 远端无此问题。
- **Windows sshd 的 ConPTY 鼠标上报**（见上第 2 条）。
- **Windows 自带 `ssh.exe` 子进程挂死**（见上第 1 条；已用 Git ssh 规避并提上游 issue #2527）。
