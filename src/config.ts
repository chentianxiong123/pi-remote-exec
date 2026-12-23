/**
 * Environment configuration for pi-remote-exec (pure parsing, no pi imports → unit-testable).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

	// PI_REMOTE_EXEC_PI_ENV=0/false/off disables forwarding pi's session contract vars.
	const rawPiEnv = env.PI_REMOTE_EXEC_PI_ENV?.trim().toLowerCase();
	const piEnv = rawPiEnv === "0" || rawPiEnv === "false" || rawPiEnv === "off" ? false : undefined;

	// PI_REMOTE_EXEC_ENV: comma-separated "KEY=value" (set) or bare "KEY" (forward from pi's spawn env).
	const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
	const envSet: Record<string, string> = {};
	const envForward: string[] = [];
	for (const entry of (env.PI_REMOTE_EXEC_ENV ?? "").split(",")) {
		const trimmed = entry.trim();
		if (!trimmed) continue;
		const idx = trimmed.indexOf("=");
		if (idx === -1) {
			if (ENV_NAME.test(trimmed)) envForward.push(trimmed);
			continue;
		}
		const key = trimmed.slice(0, idx).trim();
		const value = trimmed.slice(idx + 1).trim();
		if (ENV_NAME.test(key)) envSet[key] = value;
	}

	return {
		sshArgs,
		pathMap: pathMap.length > 0 ? pathMap : undefined,
		remoteShell,
		autoShell,
		backend,
		powershellPath,
		piEnv,
		envSet: Object.keys(envSet).length > 0 ? envSet : undefined,
		envForward: envForward.length > 0 ? envForward : undefined,
	};
}

/** Parse full configuration from environment variables. Returns null when no host is configured. */
export function loadConfig(env: NodeJS.ProcessEnv): RemoteExecConfig | null {
	const host = env.PI_REMOTE_EXEC_HOST?.trim();
	if (!host) return null;
	return { host, ...loadOptions(env) };
}

// ---------------------------------------------------------------------------------------------
// Per-host config file: $PI_REMOTE_EXEC_HOME/config.json (default ~/.pi/pi-remote-exec/config.json)
// ---------------------------------------------------------------------------------------------

/**
 * Per-host overrides from the extension's OWN config file: `$PI_REMOTE_EXEC_HOME/config.json`,
 * default `~/.pi/pi-remote-exec/config.json`. Host keys match EXACTLY the string passed to
 * `/remote-exec on` / `--remote-exec` / PI_REMOTE_EXEC_HOST (e.g. "win11" or "a1@192.168.31.12"
 * — no ssh-config alias resolution).
 *
 * Why this exists: the env knobs are global — setting PI_REMOTE_EXEC_SHELL for one machine poisons
 * every other session. This file is the per-machine knob (e.g. which of several bashes a Windows
 * host uses). Precedence: per-host file > global env > auto-detection.
 */
export interface HostFileConfig {
	/** "login" = force login shell; "auto" = auto-detect; anything else = explicit shell path/name. */
	shell?: string;
	/** "auto" | "posix" | "powershell" — file-operations backend. */
	backend?: string;
	/** PowerShell executable name/path for the data plane (default "powershell" = Windows PowerShell 5.1). */
	powershell?: string;
}

export interface HostConfigResult {
	/** The entry for this host, when the file exists and has one. */
	entry?: HostFileConfig;
	/** Set when the file exists but could not be parsed (activation continues without overrides). */
	error?: string;
	/** Path consulted (for status/debug output). */
	path: string;
}

/**
 * Locate the per-host config file path (exported for tests/status).
 *
 * The extension keeps its files in a DEDICATED directory — `~/.pi/pi-remote-exec/`, a sibling of
 * pi's `agent/` config dir — and never scatters files into `~/.pi/agent/`. Rationale: pi has no
 * official extension-data-dir convention (its docs define extension CODE under
 * `~/.pi/agent/extensions/<name>/` and session state via `pi.appendEntry()`, nothing else), so this
 * extension owns a namespaced directory under `~/.pi/` instead. Override with PI_REMOTE_EXEC_HOME
 * (tests, portable installs).
 */
export function hostConfigPath(env: NodeJS.ProcessEnv): string {
	const home = env.PI_REMOTE_EXEC_HOME?.trim() || join(homedir(), ".pi", "pi-remote-exec");
	return join(home, "config.json");
}

/** Read $PI_REMOTE_EXEC_HOME/config.json (default) and pull out this host's entry. Never throws. */
export function loadHostConfig(host: string, env: NodeJS.ProcessEnv = process.env): HostConfigResult {
	const path = hostConfigPath(env);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return { path }; // no file (or unreadable) → no overrides, silently
	}
	try {
		const parsed = JSON.parse(raw);
		const hosts = parsed?.hosts;
		if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) {
			return { path, error: "expected an object at \"hosts\"" };
		}
		const entry = (hosts as Record<string, unknown>)[host];
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return { path };
		}
		const out: HostFileConfig = {};
		const e = entry as Record<string, unknown>;
		if (typeof e.shell === "string") out.shell = e.shell;
		if (typeof e.backend === "string") out.backend = e.backend;
		if (typeof e.powershell === "string") out.powershell = e.powershell;
		return { path, entry: out };
	} catch (e) {
		return { path, error: e instanceof Error ? e.message : String(e) };
	}
}

/**
 * Merge a host-file entry over env-derived options (file wins per-field; unset file fields keep
 * the env value). `shell` mirrors the env semantics: "login" disables auto-detection, "auto"
 * re-enables it (clearing any env-set shell), anything else names the shell explicitly.
 */
export function applyHostConfig(opts: RemoteExecOptions, entry?: HostFileConfig): RemoteExecOptions {
	if (!entry) return opts;
	const out: RemoteExecOptions = { ...opts };
	if (entry.shell !== undefined) {
		const raw = entry.shell.trim();
		if (raw === "login") {
			out.remoteShell = undefined;
			out.autoShell = false;
		} else if (raw === "" || raw === "auto") {
			out.remoteShell = undefined;
			out.autoShell = true;
		} else {
			out.remoteShell = raw;
			out.autoShell = true;
		}
	}
	if (entry.backend !== undefined) {
		const b = entry.backend.trim();
		out.backend = b === "posix" || b === "powershell" || b === "auto" ? b : undefined;
	}
	if (entry.powershell !== undefined) {
		out.powershellPath = entry.powershell.trim() || undefined;
	}
	return out;
}
