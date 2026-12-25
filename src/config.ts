/**
 * Environment configuration for pi-remote-exec (pure parsing, no pi imports → unit-testable).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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

	// Transport: "ssh" (default) or "adb" (Android device over adb, no sshd needed).
	const rawTransport = env.PI_REMOTE_EXEC_TRANSPORT?.trim().toLowerCase();
	const transport = rawTransport === "adb" ? "adb" : rawTransport === "ssh" ? "ssh" : undefined;
	const adbSerial = env.PI_REMOTE_EXEC_ADB_SERIAL?.trim() || undefined;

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
		transport,
		adbSerial,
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

/**
 * Parse a `--remote-exec` value into host + optional workspace path:
 *   "host"                  → host only (profile remoteCwd / pathMap applies)
 *   "host=path"             → host + remoteCwd
 *   "host:path"             → host + remoteCwd (suffix must look like a path; adb serials stay intact)
 *   "host path" (quoted)    → host + remoteCwd
 */
export function parseRemoteTarget(raw: string): { host: string; remoteCwd?: string } {
	const t = raw.trim();
	if (!t) return { host: "" };
	const sp = t.indexOf(" ");
	if (sp > 0) {
		const host = t.slice(0, sp).trim();
		const cwd = t.slice(sp + 1).trim();
		return { host, remoteCwd: cwd || undefined };
	}
	const eq = t.indexOf("=");
	if (eq > 0) return { host: t.slice(0, eq).trim(), remoteCwd: t.slice(eq + 1).trim() || undefined };
	const m = /^([^:]+):((?:[A-Za-z]:)?[\\/].*)$/.exec(t);
	if (m) return { host: m[1].trim(), remoteCwd: m[2].trim() };
	return { host: t };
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
	/** SSH arguments string (same syntax as PI_REMOTE_EXEC_SSH_ARGS). Overrides env when set. */
	sshArgs?: string;
	/** A prefix → B prefix map. Merged over the env pathMap (file wins on the same A prefix). */
	pathMap?: Record<string, string>;
	/** B workspace directory; the session cwd is mapped here at activation (beats pass-through). */
	remoteCwd?: string;
	/** "login" = force login shell; "auto" = auto-detect; anything else = explicit shell path/name. */
	shell?: string;
	/** "auto" | "posix" | "powershell" — file-operations backend. */
	backend?: string;
	/** Transport to the target: "ssh" (default) or "adb" (device serial, no sshd). */
	transport?: "ssh" | "adb";
	/** adb serial; defaults to the host entry when transport is adb. */
	adbSerial?: string;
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

/** Parse the whole profile store ($PI_REMOTE_EXEC_HOME/config.json). Never throws. */
export function loadAllHostConfigs(env: NodeJS.ProcessEnv = process.env): { hosts: Record<string, HostFileConfig>; error?: string; path: string } {
	const path = hostConfigPath(env);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return { hosts: {}, path }; // no file (or unreadable) → no profiles, silently
	}
	try {
		const parsed = JSON.parse(raw);
		const hostsRaw = parsed?.hosts;
		if (!hostsRaw || typeof hostsRaw !== "object" || Array.isArray(hostsRaw)) {
			return { hosts: {}, path, error: "expected an object at \"hosts\"" };
		}
		const hosts: Record<string, HostFileConfig> = {};
		for (const [key, value] of Object.entries(hostsRaw as Record<string, unknown>)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			const e = value as Record<string, unknown>;
			const entry: HostFileConfig = {};
			if (typeof e.shell === "string") entry.shell = e.shell;
			if (typeof e.backend === "string") entry.backend = e.backend;
			if (typeof e.powershell === "string") entry.powershell = e.powershell;
			if (typeof e.sshArgs === "string") entry.sshArgs = e.sshArgs;
			if (typeof e.remoteCwd === "string") entry.remoteCwd = e.remoteCwd;
			if (e.transport === "ssh" || e.transport === "adb") entry.transport = e.transport;
			if (typeof e.adbSerial === "string" && e.adbSerial.trim()) entry.adbSerial = e.adbSerial.trim();
			if (e.pathMap && typeof e.pathMap === "object" && !Array.isArray(e.pathMap)) {
				const pm: Record<string, string> = {};
				for (const [from, to] of Object.entries(e.pathMap as Record<string, unknown>)) {
					if (typeof to === "string") pm[from] = to;
				}
				if (Object.keys(pm).length > 0) entry.pathMap = pm;
			}
			hosts[key] = entry;
		}
		return { hosts, path };
	} catch (e) {
		return { hosts: {}, path, error: e instanceof Error ? e.message : String(e) };
	}
}

/** Read this host's profile entry from the store. Never throws. */
export function loadHostConfig(host: string, env: NodeJS.ProcessEnv = process.env): HostConfigResult {
	const store = loadAllHostConfigs(env);
	return { entry: store.hosts[host], error: store.error, path: store.path };
}

/**
 * Merge-write one target profile entry (read-modify-write; creates the dir/file as needed).
 * Refuses to write over a malformed existing file (errors instead of silently discarding it).
 */
export function saveHostConfigEntry(
	host: string,
	patch: HostFileConfig,
	env: NodeJS.ProcessEnv = process.env,
): { ok: boolean; path: string; error?: string } {
	const path = hostConfigPath(env);
	try {
		mkdirSync(dirname(path), { recursive: true });
		let store: Record<string, unknown> = {};
		if (existsSync(path)) {
			try {
				store = JSON.parse(readFileSync(path, "utf8"));
			} catch {
				return { ok: false, path, error: "existing file is not valid JSON — fix it manually first" };
			}
		}
		const hosts =
			store.hosts && typeof store.hosts === "object" && !Array.isArray(store.hosts)
				? (store.hosts as Record<string, unknown>)
				: {};
		const existing =
			hosts[host] && typeof hosts[host] === "object" && !Array.isArray(hosts[host])
				? (hosts[host] as Record<string, unknown>)
				: {};
		const merged: Record<string, unknown> = { ...existing };
		for (const [k, v] of Object.entries(patch)) {
			if (v === undefined) delete merged[k];
			else merged[k] = v;
		}
		hosts[host] = merged;
		store.hosts = hosts;
		writeFileSync(path, JSON.stringify(store, null, 2) + "\n");
		return { ok: true, path };
	} catch (e) {
		return { ok: false, path, error: e instanceof Error ? e.message : String(e) };
	}
}

/**
 * Parse `setup` arguments into a profile patch: strictly `key=value` tokens (backend / shell /
 * remoteCwd / pathMap / sshArgs / powershell). Returns `{ patch }` on success or `{ error }` with
 * an actionable message; never throws.
 */
export function parseProfilePatch(args: string[]): { patch?: HostFileConfig; error?: string } {
	const patch: HostFileConfig = {};
	let hasField = false;
	for (const tok of args) {
		const eq = tok.indexOf("=");
		if (eq <= 0)
			return { error: `"${tok}" — expected key=value (backend/shell/remoteCwd/pathMap/sshArgs/powershell/transport/adbSerial)` };
		const key = tok.slice(0, eq).trim();
		const val = tok.slice(eq + 1).trim();
		switch (key) {
			case "backend":
				if (!["auto", "posix", "powershell"].includes(val)) return { error: `backend must be auto|posix|powershell, got "${val}"` };
				patch.backend = val;
				hasField = true;
				break;
			case "shell":
				patch.shell = val;
				hasField = true;
				break;
			case "remoteCwd":
				patch.remoteCwd = val;
				hasField = true;
				break;
			case "sshArgs":
				patch.sshArgs = val;
				hasField = true;
				break;
			case "powershell":
				patch.powershell = val;
				hasField = true;
				break;
			case "transport":
				if (!["ssh", "adb"].includes(val)) return { error: `transport must be ssh|adb, got "${val}"` };
				patch.transport = val as "ssh" | "adb";
				hasField = true;
				break;
			case "adbSerial":
				if (!val.trim()) return { error: "adbSerial must not be empty" };
				patch.adbSerial = val.trim();
				hasField = true;
				break;
			case "pathMap": {
				const pm: Record<string, string> = {};
				for (const pair of val.split(",")) {
					const p = pair.indexOf("=");
					if (p <= 0) continue;
					const from = pair.slice(0, p).trim();
					const to = pair.slice(p + 1).trim();
					if (from && to) pm[from] = to;
				}
				if (Object.keys(pm).length === 0) return { error: `pathMap needs A=B,A2=B2 pairs, got "${val}"` };
				patch.pathMap = pm;
				hasField = true;
				break;
			}
			default:
				return { error: `unknown key "${key}" — valid: backend, shell, remoteCwd, pathMap, sshArgs, powershell` };
		}
	}
	return hasField ? { patch } : { error: "nothing to set — give key=value (e.g. backend=powershell)" };
}

/**
 * Merge a host-file entry over env-derived options (file wins per-field; unset file fields keep
 * the env value). `shell` mirrors the env semantics: "login" disables auto-detection, "auto"
 * re-enables it (clearing any env-set shell), anything else names the shell explicitly.
 */
export function applyHostConfig(opts: RemoteExecOptions, entry?: HostFileConfig): RemoteExecOptions {
	if (!entry) return opts;
	const out: RemoteExecOptions = { ...opts };
	if (entry.transport !== undefined) out.transport = entry.transport;
	if (entry.adbSerial !== undefined) out.adbSerial = entry.adbSerial;
	if (entry.sshArgs !== undefined) {
		const t = entry.sshArgs.trim();
		out.sshArgs = t ? shellSplit(t) : undefined;
	}
	if (entry.pathMap !== undefined) {
		// Merge: env entries first, file entries override on the same A prefix (file > env).
		const merged = new Map<string, string>();
		for (const [from, to] of opts.pathMap ?? []) merged.set(from, to);
		for (const [from, to] of Object.entries(entry.pathMap)) {
			const f = from.trim();
			const t = (to ?? "").trim();
			if (f && t) merged.set(f, t);
		}
		out.pathMap = merged.size > 0 ? [...merged.entries()] : undefined;
	}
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
