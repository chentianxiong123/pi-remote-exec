/**
 * Remote operations for pi's built-in tools.
 *
 * pi exposes a pluggable "Operations" layer on every file/shell tool, explicitly documented as:
 *   "Override these to delegate ... to remote systems (for example SSH)."
 * This module implements that layer so the actual I/O lands on a remote machine, while the tool
 * schema and execute logic stay exactly pi's built-in ones (zero drift, zero rewrite).
 *
 * M1: bash.  M2: read/write/edit (see remote-file-ops.ts).  Shared SSH transport lives here.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";

export interface RemoteExecConfig {
	/** ssh destination, e.g. "user@host" or an ssh config alias. */
	host: string;
	/** Extra ssh args, e.g. ["-i", "/path/key", "-p", "2222"]. */
	sshArgs?: string[];
	/**
	 * Optional path mapping applied to `cwd` and to file paths before they hit the remote.
	 * Each entry maps a local (machine A) path prefix to a remote (machine B) path prefix.
	 * Useful when A and B do not share the same filesystem layout. Empty/omitted = pass through.
	 */
	pathMap?: Array<[from: string, to: string]>;
	/**
	 * Optional remote shell to run the command under, e.g. "bash" or "/bin/bash".
	 *
	 * By default the command is interpreted by the remote account's login shell. On minimal images
	 * (Alpine/musl) that is busybox `ash`, which rejects bash-only syntax (arrays, `[[ ]]`, process
	 * substitution, etc.). Setting this runs `cd <cwd> && <remoteShell> -c '<command>'`, giving the
	 * command full bash semantics — as long as that shell exists on the remote. Omitted = probe.
	 */
	remoteShell?: string;
	/**
	 * When no explicit `remoteShell` is set, probe the remote for `bash` and use it if present
	 * (falling back to the login shell). Default: true. Set false to always use the login shell.
	 */
	autoShell?: boolean;
	/**
	 * Reuse one SSH connection per host via connection multiplexing (ControlMaster), so each tool
	 * call skips TCP/auth setup. Default: true. Set false if `sshArgs` already manages multiplexing.
	 */
	controlMaster?: boolean;
}

/** Single-quote a string for safe use as one shell token. */
export function quote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Apply the first matching path-map prefix to a path; pass through when nothing matches. */
export function mapPath(path: string, pathMap: RemoteExecConfig["pathMap"]): string {
	if (!pathMap || pathMap.length === 0) return path;
	for (const [from, to] of pathMap) {
		if (path === from || path.startsWith(from.replace(/\/+$/, "") + "/")) {
			return to.replace(/\/+$/, "") + path.slice(from.length);
		}
	}
	return path;
}

function signalToNumber(sig: NodeJS.Signals | string | null): number | undefined {
	if (!sig) return undefined;
	const table: Record<string, number> = {
		SIGHUP: 1,
		SIGINT: 2,
		SIGQUIT: 3,
		SIGKILL: 9,
		SIGTERM: 15,
	};
	return table[sig];
}

/** Assemble the ssh argument list (user args first, so explicit user options win). */
export function buildSshArgs(config: RemoteExecConfig): string[] {
	const args = [...(config.sshArgs ?? [])];
	args.push("-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=accept-new");
	if (config.controlMaster !== false) {
		const key = `${config.host}\u0000${args.join("\u0000")}`;
		const hash = createHash("sha1").update(key).digest("hex").slice(0, 12);
		const sock = join(tmpdir(), `pire-${hash}.sock`);
		args.push("-o", "ControlMaster=auto", "-o", `ControlPath=${sock}`, "-o", "ControlPersist=60");
	}
	return args;
}

export interface RemoteRunResult {
	stdout: Buffer;
	stderr: string;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
}

export interface RemoteRunOptions {
	/** Bytes piped to the remote command's stdin. */
	stdin?: Buffer | string;
	signal?: AbortSignal;
	/** Seconds. */
	timeout?: number;
}

/**
 * Run a shell script on the remote machine and capture its stdout (bytes) and stderr (text).
 * Used by the file operations; stdout is kept binary-exact (no PTY, no transformation).
 */
export function runRemote(config: RemoteExecConfig, script: string, options: RemoteRunOptions = {}): Promise<RemoteRunResult> {
	return new Promise<RemoteRunResult>((resolve, reject) => {
		const child = spawn("ssh", [...buildSshArgs(config), config.host, script], {
			stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;
		const STDERR_CAP = 64 * 1024;
		let settled = false;
		let timedOut = false;
		let abortRequested = false;

		const timer =
			options.timeout !== undefined
				? setTimeout(() => {
						timedOut = true;
						child.kill("SIGKILL");
					}, options.timeout * 1000)
				: undefined;
		const onAbort = () => {
			abortRequested = true;
			child.kill("SIGKILL");
		};
		if (options.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}

		const cleanup = () => {
			if (timer) clearTimeout(timer);
			if (options.signal) options.signal.removeEventListener("abort", onAbort);
		};

		child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderrBytes < STDERR_CAP) {
				stderrChunks.push(chunk);
				stderrBytes += chunk.length;
			}
		});

		if (options.stdin !== undefined && child.stdin) {
			child.stdin.on("error", () => {
				// EPIPE when the remote command exits early; exit code/stderr carry the real error.
			});
			child.stdin.end(options.stdin);
		}

		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error(`ssh spawn failed: ${err.message}`));
		});

		child.on("close", (code, sig) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (abortRequested) {
				reject(new Error("aborted"));
				return;
			}
			if (timedOut) {
				reject(new Error(`timeout:${options.timeout}`));
				return;
			}
			resolve({
				stdout: Buffer.concat(stdoutChunks),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				exitCode: code,
				signal: sig,
			});
		});
	});
}

// ---------------------------------------------------------------------------------------------
// Remote capability probing
// ---------------------------------------------------------------------------------------------

export interface RemoteCapabilities {
	/** `uname -s` on the remote ("Linux", "Darwin", ...), or "unknown" when probing failed. */
	os: string;
	/** The remote account's login shell, as reported by the remote ($SHELL / $0). */
	loginShell: string;
	/** Whether `bash` is available on the remote PATH. */
	hasBash: boolean;
}

const probeCache = new WeakMap<RemoteExecConfig, Promise<RemoteCapabilities>>();

/** Probe the remote once per config and cache the result (invisible to the agent). */
export function probeCapabilities(config: RemoteExecConfig): Promise<RemoteCapabilities> {
	const cached = probeCache.get(config);
	if (cached) return cached;
	const promise = (async (): Promise<RemoteCapabilities> => {
		try {
			const script = [
				`printf 'os=%s\\n' "$(uname -s 2>/dev/null || echo unknown)"`,
				`printf 'shell=%s\\n' "\${SHELL:-$0}"`,
				`b=$(command -v bash 2>/dev/null || true)`,
				`printf 'bash=%s\\n' "$b"`,
			].join("\n");
			const result = await runRemote(config, script, { timeout: 15 });
			const out = result.stdout.toString("utf8");
			const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(out)?.[1]?.trim() ?? "";
			return {
				os: field("os") || "unknown",
				loginShell: field("shell"),
				hasBash: field("bash").length > 0,
			};
		} catch {
			return { os: "unknown", loginShell: "", hasBash: false };
		}
	})();
	probeCache.set(config, promise);
	return promise;
}

/**
 * Decide which shell (if any) runs the remote command.
 * Explicit `remoteShell` wins; otherwise auto-pick bash when the remote has it.
 */
export async function resolveRemoteShell(config: RemoteExecConfig): Promise<string | undefined> {
	if (config.remoteShell) return config.remoteShell;
	if (config.autoShell === false) return undefined;
	const caps = await probeCapabilities(config);
	return caps.hasBash ? "bash" : undefined;
}

/**
 * Build a BashOperations that runs each command on the remote machine over ssh.
 *
 * Contract (mirrors pi's built-in local operations):
 *  - stdout + stderr are streamed to `onData` as they arrive.
 *  - Abort (`signal`) and `timeout` are surfaced by throwing `Error("aborted")` / `Error("timeout:<s>")`,
 *    which is exactly what pi's built-in bash execute expects.
 *  - Signal terminations are reported as `128 + signal number`.
 */
export function createRemoteBashOperations(config: RemoteExecConfig): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout }) => {
			const remoteShell = await resolveRemoteShell(config);
			const mappedCwd = cwd ? mapPath(cwd, config.pathMap) : "";
			// Fail loudly (and distinguishably) when the cwd does not exist on the remote,
			// instead of silently running the command from the login directory.
			const cdPart = mappedCwd
				? `cd ${quote(mappedCwd)} 2>/dev/null || { echo "pi-remote-exec: remote cwd not found: ${mappedCwd}" >&2; exit 126; }`
				: "";
			// When a remote shell is configured/resolved, hand the command to it via `-c` (single-quoted
			// so the login shell passes it through verbatim) instead of letting the login shell parse it.
			const commandPart = remoteShell ? `${remoteShell} -c ${quote(command)}` : command;
			const remoteScript = cdPart ? `${cdPart}\n${commandPart}` : commandPart;

			const args = [...buildSshArgs(config), config.host, remoteScript];

			return new Promise<{ exitCode: number | null }>((resolve, reject) => {
				const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"] });

				let settled = false;
				let timedOut = false;
				let abortRequested = false;

				const timer =
					timeout !== undefined
						? setTimeout(() => {
								timedOut = true;
								child.kill("SIGKILL");
							}, timeout * 1000)
						: undefined;

				const onAbort = () => {
					abortRequested = true;
					child.kill("SIGKILL");
				};
				if (signal) {
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}

				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);

				const cleanup = () => {
					if (timer) clearTimeout(timer);
					if (signal) signal.removeEventListener("abort", onAbort);
				};

				child.on("error", (err) => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(new Error(`ssh spawn failed: ${err.message}`));
				});

				child.on("close", (code, sig) => {
					if (settled) return;
					settled = true;
					cleanup();
					if (abortRequested) {
						reject(new Error("aborted"));
					} else if (timedOut) {
						reject(new Error(`timeout:${timeout}`));
					} else if (code === null) {
						const n = signalToNumber(sig);
						resolve({ exitCode: n !== undefined ? 128 + n : null });
					} else {
						resolve({ exitCode: code });
					}
				});
			});
		},
	};
}
