/**
 * pi-remote-exec — make pi's built-in tools execute on a remote machine, with zero agent awareness.
 *
 * Mechanism (verified against pi source):
 *  - pi exposes a pluggable Operations layer on each file/shell tool, documented as the seam to
 *    "delegate ... to remote systems (for example SSH)".
 *  - We rebuild the tool with pi's OWN factory (`createBashToolDefinition`) but inject remote
 *    operations. The schema, prompt snippet, guidelines, TUI renderers and execute logic are
 *    therefore byte-identical to the built-in tool — only the I/O lands remotely.
 *  - Registering under the same name replaces the built-in tool wholesale (pi merges extension
 *    tools over base tools by name in the tool registry and prompt metadata).
 *
 * M1 scope: bash. read/write/edit follow the identical pattern in M2.
 *
 * Config (env):
 *   PI_REMOTE_EXEC_HOST        ssh destination, e.g. "user@host" or an ssh config alias (required)
 *   PI_REMOTE_EXEC_SSH_ARGS    extra ssh args, space-separated, e.g. "-i /path/key -p 2222"
 *   PI_REMOTE_EXEC_PATH_MAP    cwd prefix mapping, "localA=remoteB,localC=remoteD"
 *   PI_REMOTE_EXEC_SHELL       remote shell to run commands under, e.g. "bash" (optional; needed on
 *                              minimal images like Alpine/musl whose login shell is busybox ash)
 */
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRemoteBashOperations, type RemoteExecConfig } from "./remote-ops.js";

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

	const remoteShell = process.env.PI_REMOTE_EXEC_SHELL?.trim() || undefined;

	return {
		host,
		sshArgs,
		pathMap: pathMap.length > 0 ? pathMap : undefined,
		remoteShell,
	};
}

export default function (pi: ExtensionAPI) {
	const config = loadConfig();

	if (config) {
		const remoteBashOps = createRemoteBashOperations(config);
		// The cwd here is only a fallback; at runtime pi injects ctx.cwd (the session cwd), which is
		// what the remote operations actually use for the remote `cd`.
		const bashDefinition = createBashToolDefinition(process.cwd(), { operations: remoteBashOps });
		pi.registerTool(bashDefinition);
	}

	pi.on("session_start", async (_event, ctx) => {
		if (config) {
			ctx.ui.notify(`pi-remote-exec: bash → ${config.host}`, "info");
		} else {
			ctx.ui.notify("pi-remote-exec: PI_REMOTE_EXEC_HOST not set — bash stays local.", "warning");
		}
	});
}