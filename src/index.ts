/**
 * pi-remote-exec — make pi's built-in tools execute on a remote machine, with zero agent awareness.
 *
 * Mechanism (verified against pi source):
 *  - pi exposes a pluggable Operations layer on each file/shell tool, documented as the seam to
 *    "delegate ... to remote systems (for example SSH)".
 *  - We rebuild each tool with pi's OWN factory (`createBashToolDefinition`, `createReadToolDefinition`,
 *    ...) but inject remote operations. The schema, prompt snippet, guidelines, TUI renderers and
 *    execute logic are therefore byte-identical to the built-in tool — only the I/O lands remotely.
 *  - Registering under the same name replaces the built-in tool wholesale (pi merges extension
 *    tools over base tools by name in the tool registry and prompt metadata).
 *  - grep has no search seam; per pi's docs we keep its metadata and override exec() only, running
 *    remote ripgrep (needs `rg` on the remote host).
 *
 * Activation is MANUAL / opt-in (nothing is remote unless you turn it on):
 *   - `/remote-exec on <user@host> [ssh args...]`  enable for this session at runtime
 *   - `/remote-exec off`                           restore local built-in tools
 *   - `/remote-exec [status]`                      show current state
 *   - `pi --remote-exec <user@host>`               start this invocation with remote execution
 *   - `PI_REMOTE_EXEC_HOST=<host> pi ...`          enable at startup from the environment
 *   - `pi -e ./src/index.ts`                       load for one invocation
 *
 * Config (env; also used as defaults by the command / flag):
 *   PI_REMOTE_EXEC_HOST        ssh destination, e.g. "user@host" or an ssh config alias
 *   PI_REMOTE_EXEC_SSH_ARGS    extra ssh args, shell-split (quotes allowed), e.g. '-i "/my keys/id" -p 2222'
 *   PI_REMOTE_EXEC_PATH_MAP    path prefix mapping, "localA=remoteB,localC=remoteD"
 *   PI_REMOTE_EXEC_SHELL       remote shell, e.g. "bash"; "login" = never auto-pick bash
 *   PI_REMOTE_EXEC_BACKEND     file-ops backend: "auto" (default) | "posix" | "powershell"
 *   PI_REMOTE_EXEC_POWERSHELL  PowerShell executable on the remote (default "powershell")
 */
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { loadConfig, loadOptions, shellSplit } from "./config.ts";
import {
	createRemoteEditOperations,
	createRemoteFindOperations,
	createRemoteLsOperations,
	createRemoteReadOperations,
	createRemoteWriteOperations,
} from "./remote-file-ops.ts";
import { createRemoteGrepDefinition } from "./remote-grep.ts";
import {
	closeControlMaster,
	createRemoteBashOperations,
	probeCapabilities,
	type RemoteExecConfig,
} from "./remote-ops.ts";

/** Register all seven tools backed by the remote machine (ls/find/grep stay opt-in). */
function registerRemoteTools(pi: ExtensionAPI, config: RemoteExecConfig, cwd: string): void {
	pi.registerTool(createBashToolDefinition(cwd, { operations: createRemoteBashOperations(config) }));
	pi.registerTool(createReadToolDefinition(cwd, { operations: createRemoteReadOperations(config) }));
	pi.registerTool(createWriteToolDefinition(cwd, { operations: createRemoteWriteOperations(config) }));
	pi.registerTool(createEditToolDefinition(cwd, { operations: createRemoteEditOperations(config) }));
	// ls/find/grep are not in pi's default active tool set (read/bash/edit/write). Registering them
	// with defaultActive: false keeps the agent's visible toolset unchanged unless the user has
	// already enabled them, in which case the remote definitions replace the built-ins.
	pi.registerTool({
		...createLsToolDefinition(cwd, { operations: createRemoteLsOperations(config) }),
		defaultActive: false,
	});
	pi.registerTool({
		...createFindToolDefinition(cwd, { operations: createRemoteFindOperations(config) }),
		defaultActive: false,
	});
	pi.registerTool(createRemoteGrepDefinition(config, cwd));
}

/** Re-register the same seven names using pi's factories with NO remote ops (= built-in behavior). */
function registerLocalTools(pi: ExtensionAPI, cwd: string): void {
	pi.registerTool(createBashToolDefinition(cwd));
	pi.registerTool(createReadToolDefinition(cwd));
	pi.registerTool(createWriteToolDefinition(cwd));
	pi.registerTool(createEditToolDefinition(cwd));
	pi.registerTool({ ...createLsToolDefinition(cwd), defaultActive: false });
	pi.registerTool({ ...createFindToolDefinition(cwd), defaultActive: false });
	pi.registerTool({ ...createGrepToolDefinition(cwd), defaultActive: false });
}

function usageError(message: string): string {
	return message;
}

export default function (pi: ExtensionAPI) {
	let activeConfig: RemoteExecConfig | null = null;

	pi.registerFlag("remote-exec", {
		description: "Start with pi-remote-exec active for this SSH host (e.g. user@host)",
		type: "string",
		default: "",
	});

	const notifyReport = async (config: RemoteExecConfig, ctx: { ui: { notify: (m: string, l: string) => void } }) => {
		const caps = await probeCapabilities(config);
		const backend = config.backend && config.backend !== "auto" ? config.backend : caps.backend;
		const shell = caps.hasBash ? "bash" : caps.loginShell || "login";
		const rg = caps.hasRg ? "rg" : "no-rg";
		ctx.ui.notify(
			`pi-remote-exec: bash/read/write/edit/ls/find/grep → ${config.host} [os=${caps.os} shell=${shell} backend=${backend} ${rg}]`,
			"info",
		);
		if (!caps.hasRg) {
			ctx.ui.notify(
				`pi-remote-exec: ripgrep (rg) not found on ${config.host} — the remote grep tool needs it.`,
				"warning",
			);
		}
	};

	const activate = async (config: RemoteExecConfig, cwd: string, ctx: any) => {
		registerRemoteTools(pi, config, cwd);
		activeConfig = config;
		await notifyReport(config, ctx);
	};

	const deactivate = async (cwd: string, ctx: any) => {
		if (!activeConfig) {
			ctx.ui.notify("pi-remote-exec: already off — tools are local.", "info");
			return;
		}
		const old = activeConfig;
		registerLocalTools(pi, cwd);
		activeConfig = null;
		await closeControlMaster(old);
		ctx.ui.notify(`pi-remote-exec: OFF — tools are local again (was ${old.host}).`, "info");
	};

	pi.registerCommand("remote-exec", {
		description: "Toggle remote execution: /remote-exec [status|on <host> [ssh args...]|off]",
		getArgumentCompletions: (prefix: string) => {
			const items = ["status", "on", "off"].filter((v) => v.startsWith(prefix));
			return items.length > 0 ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args: string, ctx: any) => {
			const tokens = shellSplit(args.trim());
			const sub = tokens[0] || "status";
			const cwd = ctx?.cwd || process.cwd();

			if (sub === "status") {
				if (activeConfig) {
					await notifyReport(activeConfig, ctx);
				} else {
					ctx.ui.notify("pi-remote-exec: OFF — tools are local. Usage: /remote-exec on <host> [ssh args...]", "info");
				}
				return;
			}
			if (sub === "off") {
				await deactivate(cwd, ctx);
				return;
			}
			if (sub === "on") {
				const opts = loadOptions(process.env);
				const argHost = tokens[1];
				const argSshArgs = tokens.length > 2 ? tokens.slice(2) : undefined;
				const host = argHost ?? process.env.PI_REMOTE_EXEC_HOST?.trim();
				if (!host) {
					ctx.ui.notify(
						usageError("Usage: /remote-exec on <user@host> [ssh args...]  (or set PI_REMOTE_EXEC_HOST)"),
						"error",
					);
					return;
				}
				const config: RemoteExecConfig = {
					...opts,
					host,
					sshArgs: argSshArgs ?? opts.sshArgs,
				};
				await activate(config, cwd, ctx);
				return;
			}
			ctx.ui.notify("Usage: /remote-exec [status | on <host> [ssh args...] | off]", "warning");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		// Manual activation only: nothing is remote unless a flag or env var asks for it.
		const flagHost = typeof pi.getFlag === "function" ? pi.getFlag("remote-exec") : undefined;
		const envCfg = loadConfig(process.env);
		const host = typeof flagHost === "string" && flagHost.trim() ? flagHost.trim() : envCfg?.host;
		if (!host) return; // inert by default — use /remote-exec on, --remote-exec, or PI_REMOTE_EXEC_HOST
		const config: RemoteExecConfig = { ...loadOptions(process.env), host };
		await activate(config, ctx?.cwd || process.cwd(), ctx);
	});

	pi.on("session_shutdown", async () => {
		if (activeConfig) await closeControlMaster(activeConfig);
	});
}
