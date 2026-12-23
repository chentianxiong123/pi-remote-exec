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
import { applyHostConfig, hostConfigPath, loadConfig, loadHostConfig, loadOptions, shellSplit } from "./config.ts";
import {
	createRemoteEditOperations,
	createRemoteFindOperations,
	createRemoteLsOperations,
	createRemoteReadOperations,
	createRemoteWriteOperations,
} from "./remote-file-ops.ts";
import { createRemoteGrepDefinition } from "./remote-grep.ts";
import { disableRemoteMcp, enableRemoteMcp, type RemoteMcpState } from "./remote-mcp.ts";
import { fetchRemoteProfile, mapSessionCwd, type RemoteProfile } from "./remote-profile.ts";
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
	let remoteProfile: { mappedCwd: string; profile: RemoteProfile } | null = null;
	let remoteMcp: RemoteMcpState | null = null;
	/** Where the effective command-plane shell came from (for the status/report display). */
	let activeShellSource: "host-config" | "env" | undefined;

	// Respect pi's own CLI switches: if the user disabled context files / skills, the remote
	// profile must not inject them either (pi on B would behave the same way).
	const contextFilesDisabled = () =>
		process.argv.some((arg) => arg === "--no-context-files" || arg === "-nc");
	const skillsDisabled = () => process.argv.some((arg) => arg === "--no-skills" || arg === "-ns");

	/** Fetch pi's original prompt inputs from B (cwd walk for AGENTS/CLAUDE, skills discovery). */
	const ensureProfile = async (config: RemoteExecConfig, mappedCwd: string): Promise<boolean> => {
		try {
			const profile = await fetchRemoteProfile(config, mappedCwd);
			remoteProfile = { mappedCwd, profile };
			return true;
		} catch {
			remoteProfile = null;
			return false;
		}
	};

	pi.registerFlag("remote-exec", {
		description: "Start with pi-remote-exec active for this SSH host (e.g. user@host)",
		type: "string",
		default: "",
	});

	// Per-host config (~/.pi/pi-remote-exec/config.json, the extension's own dir) overrides global env per-field — the env
	// knobs are global and would poison every other host; the file is the per-machine knob (e.g.
	// which of several co-installed bashes a Windows host uses). Precedence: file > env > auto.
	const resolveHostConfig = (
		host: string,
		ctx: any,
		extraSshArgs?: string[],
	): { config: RemoteExecConfig; shellSource?: "host-config" | "env" } => {
		const hostCfg = loadHostConfig(host, process.env);
		if (hostCfg.error) {
			ctx?.ui?.notify(`pi-remote-exec: ignoring ${hostCfg.path} (${hostCfg.error})`, "warning");
		}
		const opts = applyHostConfig(loadOptions(process.env), hostCfg.entry);
		return {
			config: { ...opts, host, sshArgs: extraSshArgs ?? opts.sshArgs },
			shellSource:
				hostCfg.entry?.shell !== undefined ? "host-config" : process.env.PI_REMOTE_EXEC_SHELL?.trim() ? "env" : undefined,
		};
	};

	const notifyReport = async (config: RemoteExecConfig, ctx: { ui: { notify: (m: string, l: string) => void } }) => {
		const caps = await probeCapabilities(config);
		const backend = config.backend && config.backend !== "auto" ? config.backend : caps.backend;
		const autoShell = caps.hasBash ? "bash" : caps.gitBashPath ? "gitbash" : caps.loginShell || "login";
		const shell = config.remoteShell ?? autoShell;
		const source = activeShellSource ?? (config.remoteShell ? "env" : undefined);
		const shellLabel = source ? `${shell} (${source})` : shell;
		const rg = caps.hasRg ? "rg" : "no-rg";
		ctx.ui.notify(
			`pi-remote-exec: bash/read/write/edit/ls/find/grep → ${config.host} [os=${caps.os} shell=${shellLabel} backend=${backend} ${rg}]`,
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
		remoteProfile = null;
		remoteMcp = null;
		const mappedCwd = mapSessionCwd(config, cwd);
		const ok = await ensureProfile(config, mappedCwd);
		if (!ok) {
			ctx.ui.notify(
				"pi-remote-exec: could not fetch remote prompt inputs (cwd/AGENTS.md/skills) — prompt falls back to local inputs.",
				"warning",
			);
		}
		// MCP: register B's own mcp.json servers so their processes run on B (stdio wrapped in ssh,
		// loopback http through an ssh -L tunnel). Best effort — failures degrade to a warning.
		remoteMcp = await enableRemoteMcp(pi, config, mappedCwd, cwd, (message, level) => ctx.ui.notify(message, level));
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
		activeShellSource = undefined;
		remoteProfile = null;
		disableRemoteMcp(pi, remoteMcp);
		remoteMcp = null;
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
					// Surface the per-host config location so users can find/inspect it without side effects.
					ctx.ui.notify(
						`pi-remote-exec: OFF — tools are local. Per-host config (optional): ${hostConfigPath(process.env)}. Usage: /remote-exec on <host> [ssh args...]`,
						"info",
					);
				}
				return;
			}
			if (sub === "off") {
				await deactivate(cwd, ctx);
				return;
			}
			if (sub === "on") {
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
				const { config, shellSource } = resolveHostConfig(host, ctx, argSshArgs);
				activeShellSource = shellSource;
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
		const { config, shellSource } = resolveHostConfig(host, ctx);
		activeShellSource = shellSource;
		await activate(config, ctx?.cwd || process.cwd(), ctx);
	});

	// No-trace prompt: replace the machine-dependent inputs of pi's OWN prompt builder with the
	// values fetched from B. No new sections, no rewording — only cwd / contextFiles / skills.
	pi.on("before_agent_start", async (event: any, ctx: any) => {
		if (!activeConfig) return;
		const opts = event?.systemPromptOptions;
		if (!opts) return;
		const sessionCwd: string = opts.cwd || ctx?.cwd || process.cwd();
		const mappedCwd = mapSessionCwd(activeConfig, sessionCwd);
		if (!remoteProfile || remoteProfile.mappedCwd !== mappedCwd) {
			await ensureProfile(activeConfig, mappedCwd);
		}
		opts.cwd = mappedCwd;
		if (remoteProfile) {
			if (!contextFilesDisabled()) opts.contextFiles = remoteProfile.profile.contextFiles;
			if (!skillsDisabled()) opts.skills = remoteProfile.profile.skills;
		}
	});

	pi.on("session_shutdown", async () => {
		disableRemoteMcp(pi, remoteMcp);
		remoteMcp = null;
		if (activeConfig) await closeControlMaster(activeConfig);
	});
}
