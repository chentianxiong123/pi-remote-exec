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
 *
 * Scope: bash + read + write + edit + ls (opt-in). grep/find run local ripgrep/fd in pi and
 * have no remote seam in their operations (see README).
 *
 * Config (env):
 *   PI_REMOTE_EXEC_HOST        ssh destination, e.g. "user@host" or an ssh config alias (required)
 *   PI_REMOTE_EXEC_SSH_ARGS    extra ssh args, space-separated, e.g. "-i /path/key -p 2222"
 *   PI_REMOTE_EXEC_PATH_MAP    path prefix mapping, "localA=remoteB,localC=remoteD"
 *   PI_REMOTE_EXEC_SHELL       remote shell, e.g. "bash"; "login" = never auto-pick bash
 *                              (unset = probe remote and use bash when available)
 *   PI_REMOTE_EXEC_BACKEND     file-ops backend: "auto" (default; probe) | "posix" | "powershell"
 *   PI_REMOTE_EXEC_POWERSHELL  PowerShell executable on the remote (default "powershell")
 */
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
	createRemoteEditOperations,
	createRemoteLsOperations,
	createRemoteReadOperations,
	createRemoteWriteOperations,
} from "./remote-file-ops.ts";
import { createRemoteBashOperations, type RemoteExecConfig } from "./remote-ops.ts";

function loadConfig(): RemoteExecConfig | null {
	const host = process.env.PI_REMOTE_EXEC_HOST?.trim();
	if (!host) return null;

	const sshArgs = process.env.PI_REMOTE_EXEC_SSH_ARGS?.trim()
		? process.env.PI_REMOTE_EXEC_SSH_ARGS.trim().split(/\s+/).filter(Boolean)
		: undefined;

	const pathMap: Array<[string, string]> = [];
	const rawPathMap = process.env.PI_REMOTE_EXEC_PATH_MAP?.trim();
	if (rawPathMap) {
		for (const pair of rawPathMap.split(",")) {
			const idx = pair.indexOf("=");
			if (idx <= 0) continue;
			const from = pair.slice(0, idx).trim();
			const to = pair.slice(idx + 1).trim();
			if (from && to) pathMap.push([from, to]);
		}
	}

	// "login" forces the login shell (disables bash auto-detection); any other value names the shell.
	const rawShell = process.env.PI_REMOTE_EXEC_SHELL?.trim();
	const remoteShell = rawShell && rawShell !== "login" ? rawShell : undefined;
	const autoShell = rawShell === "login" ? false : true;

	const rawBackend = process.env.PI_REMOTE_EXEC_BACKEND?.trim();
	const backend =
		rawBackend === "posix" || rawBackend === "powershell" || rawBackend === "auto" ? rawBackend : undefined;
	const powershellPath = process.env.PI_REMOTE_EXEC_POWERSHELL?.trim() || undefined;

	return {
		host,
		sshArgs,
		pathMap: pathMap.length > 0 ? pathMap : undefined,
		remoteShell,
		autoShell,
		backend,
		powershellPath,
	};
}

export default function (pi: ExtensionAPI) {
	const config = loadConfig();

	if (config) {
		// The cwd here is only a fallback; at runtime pi injects ctx.cwd (the session cwd), which is
		// what the remote operations actually use for the remote `cd`.
		pi.registerTool(createBashToolDefinition(process.cwd(), { operations: createRemoteBashOperations(config) }));
		pi.registerTool(createReadToolDefinition(process.cwd(), { operations: createRemoteReadOperations(config) }));
		pi.registerTool(createWriteToolDefinition(process.cwd(), { operations: createRemoteWriteOperations(config) }));
		pi.registerTool(createEditToolDefinition(process.cwd(), { operations: createRemoteEditOperations(config) }));
		// ls is not in pi's default active tool set (read/bash/edit/write). Register it with
		// defaultActive: false so the agent's visible toolset is unchanged unless ls is already
		// enabled (via activeToolNames), in which case this remote definition replaces the built-in.
		pi.registerTool({
			...createLsToolDefinition(process.cwd(), { operations: createRemoteLsOperations(config) }),
			defaultActive: false,
		});
	}

	pi.on("session_start", async (_event, ctx) => {
		if (config) {
			ctx.ui.notify(`pi-remote-exec: bash/read/write/edit/ls → ${config.host}`, "info");
		} else {
			ctx.ui.notify("pi-remote-exec: PI_REMOTE_EXEC_HOST not set — tools stay local.", "warning");
		}
	});
}
