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
import {
	applyHostConfig,
	hostConfigPath,
	parseRemoteTarget,
	loadAllHostConfigs,
	loadConfig,
	loadHostConfig,
	loadOptions,
	saveHostConfigEntry,
	shellSplit,
	parseProfilePatch,
} from "./config.ts";
import { defaultSshConfigPath, listSshAliases, parseSshConfig } from "./ssh-config.ts";
import {
	createRemoteEditOperations,
	createRemoteFindDefinition,
	createRemoteLsDefinition,
	createRemoteReadOperations,
	createRemoteWriteOperations,
} from "./remote-file-ops.ts";
import { createRemoteGrepDefinition } from "./remote-grep.ts";
import { fetchRemoteProfile, mapSessionCwd, type RemoteProfile } from "./remote-profile.ts";
import {
	closeControlMaster,
	createRemoteBashOperations,
	probeCapabilities,
	type RemoteExecConfig,
} from "./remote-ops.ts";

/** pi's session contract vars (PI_MODEL etc.) captured from the extension context.
 *  JS pi exports them into the extension process env; pi-rust keeps them in the
 *  session, so we read them from the extension context into here (used as fallback
 *  in buildRemoteEnv when the host env does not carry them). */
const sessionEnv: Record<string, string> = {};

/** Register all seven tools backed by the remote machine (ls/find/grep stay opt-in). */
function registerRemoteTools(pi: ExtensionAPI, config: RemoteExecConfig, cwd: string): void {
	pi.registerTool(createBashToolDefinition(cwd, { operations: createRemoteBashOperations(config, () => sessionEnv) }));
	pi.registerTool(createReadToolDefinition(cwd, { operations: createRemoteReadOperations(config) }));
	pi.registerTool(createWriteToolDefinition(cwd, { operations: createRemoteWriteOperations(config) }));
	pi.registerTool(createEditToolDefinition(cwd, { operations: createRemoteEditOperations(config) }));
	// ls/find are not in pi's default active tool set (read/bash/edit/write). Registering them
	// with defaultActive: false keeps the agent's visible toolset unchanged unless the user has
	// already enabled them, in which case the remote definitions replace the built-ins.
	// Their execute() is overridden (not custom operations) so hosts whose extension shim rejects
	// custom operations for ls/find/grep still work.
	pi.registerTool({
		...createRemoteLsDefinition(config, cwd),
		defaultActive: false,
	});
	pi.registerTool({
		...createRemoteFindDefinition(config, cwd),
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

/** Render the `/remote-exec ls` overview: ssh aliases (how to reach) + per-host profiles. */
function renderTargetList(
	hosts: ReturnType<typeof parseSshConfig>,
	store: ReturnType<typeof loadAllHostConfigs>,
	sshCfgPath: string | undefined,
): string {
	const hostByAlias = new Map(hosts.map((h) => [h.alias, h]));
	const aliases = hosts.map((h) => h.alias);
	const all = [...aliases, ...Object.keys(store.hosts).filter((k) => !aliases.includes(k))];
	const lines = [`pi-remote-exec targets — ssh (${sshCfgPath ?? defaultSshConfigPath()}) + profiles (${store.path}):`];
	if (store.error) lines.push(`  ! profile file error: ${store.error}`);
	if (all.length === 0) lines.push("  (no ssh Host aliases found and no profiles)");
	for (const key of all) {
		const h = hostByAlias.get(key);
		const reach =
			h && h.HostName
				? `${h.User ? h.User + "@" : ""}${h.HostName}${h.Port && h.Port !== "22" ? ":" + h.Port : ""}`
				: "-";
		const p = store.hosts[key];
		if (!p) {
			lines.push(`  · ${key.padEnd(14)}  ${reach.padEnd(26)}  transport=ssh  backend=auto  shell=auto  (no profile — defaults apply)`);
		} else {
			const backend = p.backend === "posix" || p.backend === "powershell" ? `${p.backend}(explicit)` : "auto";
			const shell = p.shell && p.shell !== "auto" ? `${p.shell}(explicit)` : "auto";
			const cwd = p.remoteCwd ? `cwd=${p.remoteCwd}` : p.pathMap ? `pathMap=${Object.keys(p.pathMap).length}` : "cwd=unset";
			const transport = p.transport === "adb" ? "adb" : "ssh";
			const serial = p.transport === "adb" ? `serial=${p.adbSerial ?? key}` : null;
			const extra = [p.powershell ? `pwsh=${p.powershell}` : null, p.sshArgs ? "sshArgs=set" : null, serial]
				.filter(Boolean)
				.join("  ");
			lines.push(
				`  ✓ ${key.padEnd(14)}  ${reach.padEnd(26)}  transport=${transport}  backend=${backend}  shell=${shell}  ${cwd}${extra ? "  " + extra : ""}`,
			);
		}
	}
	lines.push("  ✓ = profile exists · set fields: /remote-exec setup <alias> backend=powershell remoteCwd=… shell=… pathMap=A=B,…");
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	let activeConfig: RemoteExecConfig | null = null;
	let remoteProfile: { mappedCwd: string; profile: RemoteProfile } | null = null;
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
		description: "Start with pi-remote-exec active for this host: <host> or <host>=<workspace> or \"<host> <workspace>\"",
		type: "string",
		default: "",
	});
	pi.registerFlag("remote-cwd", {
		description: "Remote workspace directory for --remote-exec (maps the session cwd onto it)",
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
		remoteCwdOverride?: string,
	): { config: RemoteExecConfig; shellSource?: "host-config" | "env" } => {
		const hostCfg = loadHostConfig(host, process.env);
		if (hostCfg.error) {
			ctx?.ui?.notify(`pi-remote-exec: ignoring ${hostCfg.path} (${hostCfg.error})`, "warning");
		}
		const opts = applyHostConfig(loadOptions(process.env), hostCfg.entry);
		// remoteCwd: map the session cwd onto B's workspace directory (beats pass-through; mapPath is
		// first-match-wins, so this entry goes first). Precedence: CLI (--remote-exec host=path /
		// --remote-cwd) > env PI_REMOTE_EXEC_REMOTE_CWD > profile remoteCwd.
		const remoteCwd =
			remoteCwdOverride?.trim() ||
			process.env.PI_REMOTE_EXEC_REMOTE_CWD?.trim() ||
			hostCfg.entry?.remoteCwd?.trim();
		if (remoteCwd) {
			const sessionCwd = ctx?.cwd || process.cwd();
			opts.pathMap = [[sessionCwd, remoteCwd], ...(opts.pathMap ?? [])];
		}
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
		const transport = config.transport === "adb" ? "adb" : "ssh";
		ctx.ui.notify(
			`pi-remote-exec: bash/read/write/edit/ls/find/grep → ${config.host} [transport=${transport} os=${caps.os} shell=${shellLabel} backend=${backend} ${rg}]`,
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
		// Switching targets while already active: release the previous target's ssh
		// master before wiring the new one.
		if (activeConfig) {
			await closeControlMaster(activeConfig);
		}
		registerRemoteTools(pi, config, cwd);
		activeConfig = config;
		remoteProfile = null;
		// Record the target in the session (custom entry, never sent to the model) so sessions are
		// traceable after the fact — the "record" half of the tmux-style target model.
		if (typeof pi.appendEntry === "function") {
			try {
				pi.appendEntry("pi-remote-exec", { host: config.host });
			} catch {
				/* best-effort */
			}
		}
		const mappedCwd = mapSessionCwd(config, cwd);
		const ok = await ensureProfile(config, mappedCwd);
		if (!ok) {
			ctx.ui.notify(
				"pi-remote-exec: could not fetch remote prompt inputs (cwd/AGENTS.md/skills) — prompt falls back to local inputs.",
				"warning",
			);
		}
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
		await closeControlMaster(old);
		ctx.ui.notify(`pi-remote-exec: OFF — tools are local again (was ${old.host}).`, "info");
	};

	pi.registerCommand("remote-exec", {
		description:
			"Remote execution: /remote-exec [status|ls|setup <alias> [remoteCwd]|on <host> [ssh args...]|off] — or just /remote-exec <alias>",
		getArgumentCompletions: (prefix: string) => {
			const kws = ["status", "on", "off", "ls", "setup"].filter((v) => v.startsWith(prefix));
			const aliases = listSshAliases(process.env.PI_REMOTE_EXEC_SSH_CONFIG?.trim() || undefined).filter((a) =>
				a.startsWith(prefix),
			);
			const items = [...new Set([...kws, ...aliases])];
			return items.length > 0 ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args: string, ctx: any) => {
			const tokens = shellSplit(args.trim());
			const cwd = ctx?.cwd || process.cwd();

			// Normalize: keywords dispatch directly; anything else is a bare target alias (→ `on <alias>`).
			const kw = tokens[0] || "status";
			const isKeyword = ["status", "on", "off", "ls", "setup"].includes(kw);
			const sub = isKeyword ? kw : "on";
			const argHost = isKeyword ? tokens[1] : tokens[0];
			const argSshArgs = isKeyword
				? tokens.length > 2
					? tokens.slice(2)
					: undefined
				: tokens.length > 1
					? tokens.slice(1)
					: undefined;

			if (sub === "status") {
				if (activeConfig) {
					await notifyReport(activeConfig, ctx);
				} else {
					// Surface the per-host config location so users can find/inspect it without side effects.
					ctx.ui.notify(
						`pi-remote-exec: OFF — tools are local. Target profiles: ${hostConfigPath(process.env)}. Try: /remote-exec ls`,
						"info",
					);
				}
				return;
			}
			if (sub === "off") {
				await deactivate(cwd, ctx);
				return;
			}
			if (sub === "ls") {
				const sshCfgPath = process.env.PI_REMOTE_EXEC_SSH_CONFIG?.trim() || undefined;
				const hosts = parseSshConfig(sshCfgPath);
				const store = loadAllHostConfigs(process.env);
				ctx.ui.notify(renderTargetList(hosts, store, sshCfgPath), "info");
				return;
			}
			if (sub === "setup") {
				const alias = argHost;
				if (!alias) {
					ctx.ui.notify(
						"Usage: /remote-exec setup <alias> [key=value ...]  keys: backend|shell|remoteCwd|pathMap|sshArgs|powershell",
						"error",
					);
					return;
				}
				const { patch, error } = parseProfilePatch(argSshArgs ?? []);
				if (error || !patch) {
					ctx.ui.notify(`/remote-exec setup <alias> [key=value ...] — ${error ?? "nothing to set"}`, "error");
					return;
				}
				const res = saveHostConfigEntry(alias, patch, process.env);
				if (!res.ok) {
					ctx.ui.notify(`pi-remote-exec: setup failed: ${res.error}`, "error");
					return;
				}
				const desc = Object.entries(patch)
					.map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
					.join("  ");
				ctx.ui.notify(`pi-remote-exec: saved ${desc} for ${alias} → ${res.path}. View: /remote-exec ls`, "info");
				return;
			}
			// sub === "on" (explicit or via bare alias)
			const host = argHost ?? process.env.PI_REMOTE_EXEC_HOST?.trim();
			if (!host) {
				ctx.ui.notify(
					"Usage: /remote-exec <alias> | on <user@host> [ssh args...]  (or set PI_REMOTE_EXEC_HOST; /remote-exec ls lists aliases)",
					"error",
				);
				return;
			}
			const { config, shellSource } = resolveHostConfig(host, ctx, argSshArgs);
			activeShellSource = shellSource;
			await activate(config, cwd, ctx);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		// Manual activation only: nothing is remote unless a flag or env var asks for it.
		const flagVal = typeof pi.getFlag === "function" ? pi.getFlag("remote-exec") : undefined;
		const cwdFlag = typeof pi.getFlag === "function" ? pi.getFlag("remote-cwd") : undefined;
		const envCfg = loadConfig(process.env);
		const parsed = typeof flagVal === "string" && flagVal.trim() ? parseRemoteTarget(flagVal) : undefined;
		const host = parsed?.host || envCfg?.host;
		if (!host) return; // inert by default — use /remote-exec on, --remote-exec, or PI_REMOTE_EXEC_HOST
		const remoteCwdOverride =
			parsed?.remoteCwd || (typeof cwdFlag === "string" && cwdFlag.trim() ? cwdFlag.trim() : undefined);
		const { config, shellSource } = resolveHostConfig(host, ctx, undefined, remoteCwdOverride);
		activeShellSource = shellSource;
		await activate(config, ctx?.cwd || process.cwd(), ctx);
	});

	// No-trace prompt: replace the machine-dependent inputs of pi's OWN prompt builder with the
	// values fetched from B. No new sections, no rewording — only cwd / contextFiles / skills,
	// plus the absolute pi-docs paths (machine-derived inputs of the same class).
	pi.on("before_agent_start", async (event: any, ctx: any) => {
		if (!activeConfig) return;
		// Capture pi's session contract vars for the remote shell env. On JS pi they are also
		// exported into the extension process env; on pi-rust the runner keeps them in the
		// session, so read them from the context instead (falls back harmlessly when absent).
		try {
			const model: any = ctx?.model;
			if (typeof model?.id === "string") sessionEnv["PI_MODEL"] = model.id;
			if (typeof model?.provider === "string") sessionEnv["PI_PROVIDER"] = model.provider;
			const sm: any = ctx?.sessionManager;
			if (typeof sm?.sessionId === "string") sessionEnv["PI_SESSION_ID"] = sm.sessionId;
			if (typeof sm?.sessionFile === "string") sessionEnv["PI_SESSION_FILE"] = sm.sessionFile;
			const level: any = ctx?.thinkingLevel;
			if (typeof level === "string") sessionEnv["PI_REASONING_LEVEL"] = level;
		} catch {
			// best-effort: remote env falls back to what the host exported
		}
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
		const forced = dropDocsSection(event, opts, ctx);
		if (forced !== undefined) return { systemPrompt: forced };
	});

	pi.on("session_shutdown", async () => {
		if (activeConfig) await closeControlMaster(activeConfig);
	});
}

/**
 * Remove pi's built-in <docs> section from the prompt while remote execution
 * is active.
 *
 * The <docs> section is pi's self-description: it lists absolute paths of the
 * pi install on machine A (README / docs / examples). On a remote target B —
 * a different machine with a different filesystem, usually without pi — those
 * paths are untrue and leak A's layout. pi offers no clean way to drop a
 * built-in section (an empty custom section is ignored), so the only working
 * seam is a forced prompt: render the current prompt, strip the <docs> block,
 * and force that text. Everything else stays byte-identical to pi's own
 * rendering; only the <docs> block is gone.
 *
 * <codemode> is intentionally KEPT: it lists tool namespaces only, runs fine
 * (verified on JS pi and pi-rust), and the codemode sandbox can only call
 * tools — no fs/net — so it is harmless.
 */
function dropDocsSection(event: any, opts: any, ctx: any): string | undefined {
	try {
		const getSystemPrompt = ctx?.getSystemPrompt;
		if (typeof getSystemPrompt !== "function") return undefined;
		const rendered: string = getSystemPrompt.call(ctx);
		const stripped = rendered.replace(/<docs>\n[\s\S]*?\n<\/docs>\n?/, "");
		if (stripped === rendered) return undefined;
		// Both JS pi and pi-rust honor a forced prompt only through the
		// handler's return value (systemPrompt), not by mutating options.
		opts.forceSystemPrompt = stripped;
		return stripped;
	} catch {
		return undefined; /* best-effort: keep pi's own prompt */
	}
}


