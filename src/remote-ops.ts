/**
 * Remote operations for pi's built-in tools.
 *
 * pi exposes a pluggable "Operations" layer on every file/shell tool, explicitly documented as:
 *   "Override these to delegate ... to remote systems (for example SSH)."
 * This module implements that layer so the actual I/O lands on a remote machine, while the tool
 * schema and execute logic stay exactly pi's built-in ones (zero drift, zero rewrite).
 *
 * M1 scope: bash only. read/write/edit follow the same pattern and land in M2.
 */
import { spawn } from "node:child_process";
import type { BashOperations } from "@earendil-works/pi-coding-agent";

export interface RemoteExecConfig {
	/** ssh destination, e.g. "user@host" or an ssh config alias. */
	host: string;
	/** Extra ssh args, e.g. ["-i", "/path/key", "-p", "2222"]. */
	sshArgs?: string[];
	/**
	 * Optional path mapping applied to `cwd` before the remote `cd`.
	 * Each entry maps a local (machine A) path prefix to a remote (machine B) path prefix.
	 * Useful when A and B do not share the same filesystem layout. Empty/omitted = pass cwd through.
	 */
	pathMap?: Array<[from: string, to: string]>;
	/**
	 * Optional remote shell to run the command under, e.g. "bash" or "/bin/bash".
	 *
	 * By default the command is interpreted by the remote account's login shell. On minimal images
	 * (Alpine/musl) that is busybox `ash`, which rejects bash-only syntax (arrays, `[[ ]]`, process
	 * substitution, etc.). Setting this runs `cd <cwd> && <remoteShell> -c '<command>'`, giving the
	 * command full bash semantics — as long as that shell exists on the remote. Omitted = login shell.
	 */
	remoteShell?: string;
}

/** Single-quote a string for safe use as one shell token. */
function quote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Apply the first matching path-map prefix to cwd; pass through when nothing matches. */
function mapCwd(cwd: string, pathMap: RemoteExecConfig["pathMap"]): string {
	if (!pathMap || pathMap.length === 0) return cwd;
	for (const [from, to] of pathMap) {
		if (cwd === from || cwd.startsWith(from.replace(/\/+$/, "") + "/")) {
			return to.replace(/\/+$/, "") + cwd.slice(from.length);
		}
	}
	return cwd;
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
		exec: (command, cwd, { onData, signal, timeout }) =>
			new Promise<{ exitCode: number | null }>((resolve, reject) => {
				const mappedCwd = cwd ? mapCwd(cwd, config.pathMap) : "";
				// Fail loudly (and distinguishably) when the cwd does not exist on the remote,
				// instead of silently running the command from the login directory.
				const cdPart = mappedCwd
					? `cd ${quote(mappedCwd)} 2>/dev/null || { echo "pi-remote-exec: remote cwd not found: ${mappedCwd}" >&2; exit 126; }`
					: "";
				// When a remote shell is configured, hand the command to it via `-c` (single-quoted so the
				// login shell passes it through verbatim) instead of letting the login shell parse bash-isms.
				const commandPart = config.remoteShell ? `${config.remoteShell} -c ${quote(command)}` : command;
				const remoteScript = cdPart ? `${cdPart}\n${commandPart}` : commandPart;

				const args = [
					...(config.sshArgs ?? []),
					"-o",
					"BatchMode=yes",
					"-o",
					"ConnectTimeout=10",
					"-o",
					"StrictHostKeyChecking=accept-new",
					config.host,
					remoteScript,
				];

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
			}),
	};
}