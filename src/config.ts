/**
 * Environment configuration for pi-remote-exec (pure parsing, no pi imports → unit-testable).
 */
import type { RemoteExecConfig } from "./remote-ops.ts";

/**
 * Split a shell-like argument string into tokens, honoring single/double quotes and backslash
 * escapes (so `-i "/path with space/key" -o "ProxyCommand=ssh -W %h:%p jump"` works).
 */
export function shellSplit(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let quote: "'" | '"' | null = null;

	// Single-quoted sections are literal (no backslash escapes); outside quotes a backslash escapes
	// the next character (and inside double quotes it escapes `"` and `\`).
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
				current += input[++i];
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
			continue;
		}
		if (ch === "\\" && i + 1 < input.length) {
			current += input[++i];
			inToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		current += ch;
		inToken = true;
	}
	if (inToken) tokens.push(current);
	return tokens;
}

/** Optional settings parsed from the environment (everything except the host). */
export type RemoteExecOptions = Omit<RemoteExecConfig, "host">;

/** Parse everything except the SSH destination (so --remote-exec / `/remote-exec on <host>` can reuse it). */
export function loadOptions(env: NodeJS.ProcessEnv): RemoteExecOptions {
	const rawArgs = env.PI_REMOTE_EXEC_SSH_ARGS?.trim();
	const sshArgs = rawArgs ? shellSplit(rawArgs) : undefined;

	const pathMap: Array<[string, string]> = [];
	const rawPathMap = env.PI_REMOTE_EXEC_PATH_MAP?.trim();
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
	const rawShell = env.PI_REMOTE_EXEC_SHELL?.trim();
	const remoteShell = rawShell && rawShell !== "login" ? rawShell : undefined;
	const autoShell = rawShell === "login" ? false : true;

	const rawBackend = env.PI_REMOTE_EXEC_BACKEND?.trim();
	const backend = rawBackend === "posix" || rawBackend === "powershell" || rawBackend === "auto" ? rawBackend : undefined;
	const powershellPath = env.PI_REMOTE_EXEC_POWERSHELL?.trim() || undefined;

	return {
		sshArgs,
		pathMap: pathMap.length > 0 ? pathMap : undefined,
		remoteShell,
		autoShell,
		backend,
		powershellPath,
	};
}

/** Parse full configuration from environment variables. Returns null when no host is configured. */
export function loadConfig(env: NodeJS.ProcessEnv): RemoteExecConfig | null {
	const host = env.PI_REMOTE_EXEC_HOST?.trim();
	if (!host) return null;
	return { host, ...loadOptions(env) };
}
