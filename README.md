# pi-remote-exec

让 pi 的内置工具在远端真实执行，agent 完全无感。

## 是什么

pi 会话（大脑 / system / 上下文）留在本地，但 `read` / `bash` / `edit` / `write` / `codemode` 这 5 个内置工具的**真实执行**落到远端机器：真实 PTY、真实 fork/exec、真实文件系统与网络。

agent 以为自己在调本地工具，实际每条命令都落在远端的 CPU 上。

## 核心思路

不拦截系统调用、不伪装路径、不碰凭证——走协议层解耦：

- **schema 留本地**：工具的参数定义照旧给 agent 看，会话零改动
- **execute 转远端**：把工具的真实执行转发到远端 executor，由它真实跑命令、回传输出（含流式）

参考 [agentline](https://github.com/mybilibili-project/agentline) 验证过的「工具执行位置与会话位置解耦」路线，把方向反过来：**本地大脑 + 远端手脚**。

## 验收标准

agent 敲的命令，是不是真的在远端 CPU 上跑。

## 状态

项目起点。架构设计见后续 `docs/`。

---

> 本仓库由 `smartdash`（SMART 硬盘健康监控仪表盘）改名而来；原代码与完整提交历史保留在 `archive/smartdash` 分支。