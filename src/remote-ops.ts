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
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";

/**
 * Normalize an optional timeout to seconds. pi-rust's extension host passes JSON `null` for an
 * absent timeout, so anything that is not a finite positive number means "no timeout".
 */
function positiveTimeout(timeout: unknown): number | undefined {
	return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : undefined;
}

export interface RemoteExecConfig {
	/** ssh destination, e.g. "user@host" or an ssh config alias. */
	host: string;
	/**
	 * Transport to machine B: "ssh" (default) or "adb" (Android devices reached over
	 * adb instead of an sshd). The rest of the layer is transport-agnostic: same tool
	 * definitions, same scripts, same zero-awareness contract.
	 */
	transport?: "ssh" | "adb";
	/** adb serial (e.g. "192.168.31.124:5555"). Defaults to `host` when transport is adb. */
	adbSerial?: string;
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
	/**
	 * File-operations backend: "posix" (cat/test/mkdir over a POSIX shell) or "powershell"
	 * (Windows-native: powershell -EncodedCommand). "auto" probes the remote and picks Windows →
	 * powershell, otherwise posix. Default: "auto".
	 */
	backend?: "auto" | "posix" | "powershell";
	/** Command name/path for PowerShell on the remote when the powershell backend is used. Default "powershell". */
	powershellPath?: string;
	/**
	 * Forward pi's documented session variables (PI_SESSION_ID, PI_SESSION_FILE, PI_PROVIDER, PI_MODEL,
	 * PI_REASONING_LEVEL) from the spawn env pi passes to exec. Those describe the session (brain), not
	 * machine A, and pi's bash prompt guideline promises them. Default: true. PI_SESSION_FILE is mapped
	 * through pathMap. Note: the rest of A's environment is NEVER forwarded.
	 */
	piEnv?: boolean;
	/** Explicit environment values to set on remote bash commands (PI_REMOTE_EXEC_ENV KEY=value). */
	envSet?: Record<string, string>;
	/** Variable names forwarded from pi's spawn env when present (PI_REMOTE_EXEC_ENV bare KEY entries). */
	envForward?: string[];
}

/** The env vars pi injects for bash commands when exposeSessionEnvironment is on (see bash.ts). */
export const PI_SESSION_ENV_KEYS = [
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"PI_PROVIDER",
	"PI_MODEL",
	"PI_REASONING_LEVEL",
] as const;

/**
 * Compute the environment additions for a remote bash command.
 *
 * Policy: machine B's own login environment is authoritative (inherited from the remote shell);
 * A's environment is NOT forwarded (PATH/HOME/SSH_AUTH_SOCK/credentials describe A). Only:
 *  - pi's session contract vars, taken from the `env` pi passes to exec (so exposeSessionEnvironment
 *    and spawnHook are respected), with PI_SESSION_FILE mapped through pathMap; when a host does
 *    not export them into the extension process env (pi-rust keeps them in the session, not the
 *    runner), the same keys fall back to `sessionEnv` captured from the extension context.
 *  - explicit PI_REMOTE_EXEC_ENV entries (envSet values / envForward keys from the spawn env).
 * Precedence: envSet > envForward > pi session vars.
 */
export function buildRemoteEnv(
	config: RemoteExecConfig,
	spawnEnv?: NodeJS.ProcessEnv,
	sessionEnv?: Record<string, string>,
): Record<string, string> {
	const out: Record<string, string> = {};
	if (config.piEnv !== false) {
		for (const key of PI_SESSION_ENV_KEYS) {
			const value = spawnEnv?.[key] ?? sessionEnv?.[key];
			if (typeof value !== "string") continue;
			if (key === "PI_SESSION_FILE") {
				const mapped = mapPath(value, config.pathMap);
				// A pathMap is set but does not cover this file: forwarding the raw
				// A-side path would leak machine A's layout into B. Drop it instead.
				if (config.pathMap && config.pathMap.length > 0 && mapped === value) continue;
				out[key] = mapped;
			} else {
				out[key] = value;
			}
		}
	}
	for (const key of config.envForward ?? []) {
		const value = spawnEnv?.[key];
		if (typeof value === "string") out[key] = value;
	}
	for (const [key, value] of Object.entries(config.envSet ?? {})) out[key] = value;
	return out;
}

/** Single-quote a string for safe use as one shell token. */
export function quote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Apply the first matching path-map prefix to a path; pass through when nothing matches.
 * Separators are normalized: a mapped A/B pair may mix POSIX "/" and Windows "\" (e.g.
 * `C:\work=/work` turns `C:\work\a\b.txt` into `/work/a/b.txt`).
 */
export function mapPath(path: string, pathMap: RemoteExecConfig["pathMap"]): string {
	if (!pathMap || pathMap.length === 0) return path;
	for (const [from, to] of pathMap) {
		const fromNorm = from.replace(/[\\/]+$/, "");
		if (!fromNorm) continue;
		// Windows A mirror of the POSIX mangling below: pi's path resolver on win32 turns a
		// POSIX-looking absolute base (e.g. the test/rooted cwd "/pi-work") into
		// "C:\pi-work\x". When `from` is POSIX-absolute and the incoming path carries a
		// drive letter, compare against the drive-stripped form so the mapping still applies.
		let candidate = path;
		if (!candidate.startsWith(fromNorm) && fromNorm.startsWith("/") && /^[A-Za-z]:[\\/]/.test(candidate)) {
			candidate = candidate.slice(2).replace(/\\/g, "/");
		}
		if (!candidate.startsWith(fromNorm)) continue;
		const sep = candidate[fromNorm.length];
		if (candidate.length !== fromNorm.length && sep !== "/" && sep !== "\\") continue;
		const rest = candidate.slice(fromNorm.length);
		// The model wrote an absolute Windows/B path (e.g. "C:/work/x"); pi's path resolver on A
		// (POSIX) treated it as relative and produced "<sessionCwd>/C:/work/x". Unwrap it so the
		// tool acts on the path the model meant, and errors show it (not a doubled fake path).
		if (/^[\\/][A-Za-z]:[\\/]/.test(rest)) return rest.slice(1).replace(/\\/g, "/");
		const toNorm = to.replace(/[\\/]+$/, "");
		const outSep = toNorm.includes("\\") ? "\\" : "/";
		return toNorm + rest.replace(/[\\/]+/g, outSep);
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

/**
 * The ssh client to spawn on A. Defaults to "ssh" on PATH (Windows 10+ ships OpenSSH's ssh.exe
 * there); `PI_REMOTE_EXEC_SSH_BIN` overrides it when the client lives somewhere else.
 */
export function sshProgram(): string {
	return process.env.PI_REMOTE_EXEC_SSH_BIN?.trim() || "ssh";
}

let resolvedSshProgram: string | undefined;

/**
 * Resolve the ssh client to spawn, asynchronously (cached).
 *
 * Windows A is declared Git-ssh-only: the built-in OpenSSH `ssh.exe` (System32)
 * hangs when its stdout is a pipe — it delivers the first output chunk and then
 * never exits, so every piped tool call would stall (real-machine finding). Git
 * for Windows' `usr/bin/ssh.exe` behaves normally. So on win32 we REQUIRE Git's
 * ssh at a standard install location; if it is missing we throw a clear,
 * actionable error instead of silently using the broken client.
 * `PI_REMOTE_EXEC_SSH_BIN` always wins (point it at any working ssh, e.g. WSL's).
 * On other platforms this is just "ssh".
 */
export async function resolveSshProgram(
	config: RemoteExecConfig,
	platform: NodeJS.Platform = process.platform,
): Promise<string> {
	const envBin = process.env.PI_REMOTE_EXEC_SSH_BIN?.trim();
	if (envBin) return envBin;
	if (config.transport === "adb") return "adb";
	if (platform !== "win32") return "ssh";
	if (resolvedSshProgram !== undefined) return resolvedSshProgram;
	const candidates = [
		"C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
		"C:\\Program Files (x86)\\Git\\usr\\bin\\ssh.exe",
	];
	const found = candidates.find((p) => existsSync(p));
	if (!found) {
		throw new Error(
			"pi-remote-exec: Windows A requires Git for Windows' ssh client " +
				"(C:\\Program Files\\Git\\usr\\bin\\ssh.exe) — install Git for Windows, " +
				"or set PI_REMOTE_EXEC_SSH_BIN to a working ssh (the built-in OpenSSH ssh.exe " +
				"hangs with piped stdout).",
		);
	}
	resolvedSshProgram = found;
	return resolvedSshProgram;
}

/** True when the user's ssh args already configure connection multiplexing themselves. */
function userConfiguredControlMaster(sshArgs: string[] | undefined): boolean {
	return (sshArgs ?? []).some((arg) => /^(ControlMaster|ControlPath)(=|$)/i.test(arg));
}

/**
 * SSH connection-multiplexing socket path for this config, or null when multiplexing is off.
 *
 * Off by default on Windows (A side): the Win32 OpenSSH client does not implement mux
 * (ControlMaster/ControlPersist) — passing it there would break every call. Users who route
 * through a mux-capable ssh (e.g. WSL's) can set it themselves via sshArgs, which we respect.
 * `platform` is injectable so the rule is unit-testable without a Windows machine.
 */
export function controlMasterSocket(config: RemoteExecConfig, platform: NodeJS.Platform = process.platform): string | null {
	if (config.transport === "adb") return null;
	if (config.controlMaster === false) return null;
	if (platform === "win32") return null;
	if (userConfiguredControlMaster(config.sshArgs)) return null;
	const key = `${config.host}\u0000${(config.sshArgs ?? []).join("\u0000")}`;
	const hash = createHash("sha1").update(key).digest("hex").slice(0, 12);
	return join(tmpdir(), `pire-${hash}.sock`);
}

/** Assemble the ssh argument list (user args first, so explicit user options win). */
export function buildSshArgs(config: RemoteExecConfig, platform: NodeJS.Platform = process.platform): string[] {
	const args = [...(config.sshArgs ?? [])];
	args.push(
		"-o",
		"BatchMode=yes",
		"-o",
		"ConnectTimeout=10",
		"-o",
		"StrictHostKeyChecking=accept-new",
		// Suppress OpenSSH's "Warning: Permanently added <host>" stderr on first
		// connect — it would leak the ssh client into tool output. Errors still show
		// (LogLevel=ERROR keeps them).
		"-o",
		"LogLevel=ERROR",
	);
	const sock = controlMasterSocket(config, platform);
	if (sock) {
		args.push("-o", "ControlMaster=auto", "-o", `ControlPath=${sock}`, "-o", "ControlPersist=60");
	}
	return args;
}

/**
 * Ask the multiplexing ssh master to exit (removing its socket). No-op when multiplexing is off or
 * no master is running. Called from the extension's `session_shutdown` handler.
 */
export function closeControlMaster(config: RemoteExecConfig): Promise<void> {
	const sock = controlMasterSocket(config);
	if (config.transport === "adb") return Promise.resolve();
	if (!sock) return Promise.resolve();
	return new Promise<void>((resolve) => {
		void resolveSshProgram(config).then((program) => {
			const child = spawn(
				program,
				["-O", "exit", ...(config.sshArgs ?? []), "-o", `ControlPath=${sock}`, config.host],
				{ stdio: "ignore" },
			);
			child.on("error", () => resolve());
			child.on("close", () => resolve());
		});
	});
}

/**
 * Strip PowerShell CLIXML serialization noise from a captured stream
 * (`#< CLIXML\n<Objs ...>...</Objs>`). Belt-and-braces on top of silencing
 * $ProgressPreference: if PowerShell ever serializes a stream record to a
 * redirected stderr, it must not reach the agent as visible output.
 * Exported for unit tests.
 */
export function stripClixml(text: string): string {
	if (!text.includes("#< CLIXML") && !text.includes("<Objs Version=")) return text;
	let out = text.replace(/#< CLIXML\r?\n?/g, "");
	// Remove complete <Objs ...>...</Objs> blocks (may span lines).
	out = out.replace(/<Objs\b[^>]*>[\s\S]*?<\/Objs>/g, "");
	// A truncated block without a closing tag (stream cut off): drop from <Objs to end.
	out = out.replace(/<Objs\b[^>]*>[\s\S]*$/g, "");
	return out;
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
 * The program + argv that executes `script` on machine B, for the configured transport.
 *
 * ssh: `ssh <args> <host> <script>` (connection multiplexing, BatchMode, ...).
 * adb: `adb -s <serial> shell <script>` — no mux, no BatchMode; the device's adbd
 * owns the connection. Everything downstream (scripts, backends, env policy) is
 * identical, which is what keeps the agent unaware of the transport.
 */
export async function remoteCommand(config: RemoteExecConfig, script: string): Promise<{ program: string; args: string[] }> {
	if (config.transport === "adb") {
		const serial = config.adbSerial?.trim() || config.host;
		return { program: "adb", args: ["-s", serial, "shell", script] };
	}
	return { program: await resolveSshProgram(config), args: [...buildSshArgs(config), config.host, script] };
}

/**
 * Run a shell script on the remote machine and capture its stdout (bytes) and stderr (text).
 * Used by the file operations; stdout is kept binary-exact (no PTY, no transformation).
 */
export async function runRemote(config: RemoteExecConfig, script: string, options: RemoteRunOptions = {}): Promise<RemoteRunResult> {
	const cmd = await remoteCommand(config, script);
	return new Promise<RemoteRunResult>((resolve, reject) => {
		const child = spawn(cmd.program, cmd.args, {
			stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;
		const STDERR_CAP = 64 * 1024;
		let settled = false;
		let timedOut = false;
		let abortRequested = false;

		const effectiveTimeout = positiveTimeout(options.timeout);
		const timer =
			effectiveTimeout !== undefined
				? setTimeout(() => {
						timedOut = true;
						child.kill("SIGKILL");
					}, effectiveTimeout * 1000)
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
				stderr: stripClixml(Buffer.concat(stderrChunks).toString("utf8")),
				exitCode: code,
				signal: sig,
			});
		});
	});
}

/**
 * Run a POSIX-sh data-plane script on B through `sh -c '<script>'`.
 *
 * ssh hands the command string to B's LOGIN shell — zsh on macOS, fish/csh elsewhere — whose
 * dialect is not POSIX sh: zsh does not word-split unquoted variables and, by default (nomatch),
 * aborts a script on an unmatched glob like "$dir"/*.md. All data-plane scripts are written for
 * POSIX sh (busybox ash-compatible), so bind them explicitly to `sh` instead of relying on the
 * login shell. The bash command plane deliberately keeps using the resolved shell / login shell.
 */
export function runPosixScript(
	config: RemoteExecConfig,
	script: string,
	options: RemoteRunOptions = {},
): Promise<RemoteRunResult> {
	// sshd sets SSH_CONNECTION/SSH_CLIENT/SSH_TTY for OUR connection into B — they are
	// artifacts of the remote-execution channel, not part of B's own environment. Strip
	// them so a shell on B does not report "who called me" (zero-awareness leak).
	return runRemote(config, `sh -c ${quote(`unset SSH_CONNECTION SSH_CLIENT SSH_TTY 2>/dev/null; ${script}`)}`, options);
}

// ---------------------------------------------------------------------------------------------
// Remote capability probing
// ---------------------------------------------------------------------------------------------

export interface RemoteCapabilities {
	/** `uname -s` on the remote ("Linux", "Darwin", ...), "Windows" when PowerShell answered, or "unknown". */
	os: string;
	/** The remote account's login shell, as reported by the remote ($SHELL / $0). */
	loginShell: string;
	/** Whether `bash` is available on the remote PATH. */
	hasBash: boolean;
	/** Whether `rg` (ripgrep) is available on the remote PATH (needed by the remote grep tool). */
	hasRg: boolean;
	/**
	 * Whether `head -c` works on the remote (GNU/coreutils head, or toybox head
	 * with -c support). When false, image sniffing falls back to `dd bs=1 count=N`
	 * (present on Android toolbox). Only affects the optional mime sniff, never
	 * the file operations themselves.
	 */
	hasHeadC: boolean;
	/** Whether the remote answered the PowerShell marker probe. */
	hasPowerShell: boolean;
	/** File-operations backend chosen for this remote. */
	backend: "posix" | "powershell";
	/**
	 * Windows only: path to an auto-detected Git Bash (standard install locations, or `bash` on PATH
	 * excluding the WSL launcher). Enables the command plane with zero configuration; an explicit
	 * `remoteShell` always wins. Undefined on POSIX remotes and on Windows hosts without Git Bash.
	 */
	gitBashPath?: string;
}

/** PowerShell single-quoted string literal ('' escapes a quote; everything else is literal). */
export function psQuote(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Run a PowerShell script on the remote via `-EncodedCommand` (base64 of UTF-16LE).
 * The base64 blob contains only [A-Za-z0-9+/=], so it survives cmd.exe, PowerShell or bash login
 * shells untouched — no quoting/escaping hell on the remote.
 */
export function runPowerShell(
	config: RemoteExecConfig,
	script: string,
	options: RemoteRunOptions = {},
): Promise<RemoteRunResult> {
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	const launcher = config.powershellPath ?? "powershell";
	// Strip sshd-injected SSH_* vars inside the script — they are artifacts of
	// OUR channel into B, not part of B's own environment (zero-awareness leak).
	// Done in-script so it works no matter what the outer login shell is (cmd or PowerShell).
	// $ProgressPreference must be set BEFORE any cmdlet runs: the first cmdlet
	// triggers PowerShell's module autoload, whose "Preparing modules for first
	// use" progress record is serialized as CLIXML onto stderr when stderr is a
	// pipe (real-machine finding: "#< CLIXML ... <Objs>..." leaked into output).
	const command = `${launcher} -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(
		`$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); Remove-Item Env:SSH_CONNECTION, Env:SSH_CLIENT, Env:SSH_TTY -ErrorAction SilentlyContinue; ${script}`,
		"utf16le",
	).toString("base64")}`;
	return runRemote(config, command, options);
}

/**
 * PowerShell capability probe script (Windows targets): answers rg availability and the Git Bash
 * path, plus the `PIREMOTE_PS_OK` marker. Exported so tests can run it through pwsh on any OS
 * (syntax/regression check without a Windows machine).
 */
export function powershellProbeScript(): string {
	return [
		`[Console]::Out.Write('PIREMOTE_PS_OK')`,
		// NOTE: PowerShell double-quoted "\n" is a literal backslash-n (PS escapes with backtick), so
		// emit real newlines via [char]10 — the JS-side regexes below expect actual line breaks.
		`if (Get-Command rg -ErrorAction SilentlyContinue) { [Console]::Out.Write([char]10 + 'rg=yes') } else { [Console]::Out.Write([char]10 + 'rg=no') }`,
		// Git Bash auto-detection for the Windows command plane. Resolution order mirrors pi's own
		// Windows resolver (utils/shell.js):
		//  1) standard install locations (Git Bash is commonly installed but NOT on PATH);
		//  2) `git var GIT_SHELL_PATH` → <root>\usr\bin\sh.exe → <root>\bin\bash.exe
		//     (covers installs on non-standard drives);
		//  3) `bash` on PATH, excluding the WSL launcher (System32\bash.exe shadows real Git Bash in
		//     PATH and errors out without a distro).
		`$gb = ''`,
		`foreach ($p in @("$env:ProgramFiles\\Git\\bin\\bash.exe", "\${env:ProgramFiles(x86)}\\Git\\bin\\bash.exe", "$env:LOCALAPPDATA\\Programs\\Git\\bin\\bash.exe")) {`,
		`  if (Test-Path -LiteralPath $p) { $gb = $p; break }`,
		`}`,
		`if (-not $gb) {`,
		`  $git = Get-Command git.exe -ErrorAction SilentlyContinue`,
		`  if ($git) {`,
		`    try {`,
		// Normalize separators first: git may print the path with forward slashes (pi does the same).
		`      $gs = (& $git.Source var GIT_SHELL_PATH 2>$null | Out-String).Trim().Replace('/', '\\')`,
		`      $suf = '\\usr\\bin\\sh.exe'`,
		`      if ($gs -and $gs.ToLower().EndsWith($suf)) {`,
		`        $cand = Join-Path ($gs.Substring(0, $gs.Length - $suf.Length)) 'bin\\bash.exe'`,
		`        if (Test-Path -LiteralPath $cand) { $gb = $cand }`,
		`      }`,
		`    } catch {}`,
		`  }`,
		`}`,
		`if (-not $gb) {`,
		`  $gbc = Get-Command bash -ErrorAction SilentlyContinue`,
		`  if ($gbc -and $gbc.Source -notlike '*System32\\bash.exe') { $gb = $gbc.Source }`,
		`}`,
		`[Console]::Out.Write([char]10 + 'gitbash=' + $gb)`,
	].join("\n");
}

/** PowerShell marker probe: answers whether the remote runs PowerShell, has rg, and has Git Bash. */
async function probePowerShell(config: RemoteExecConfig): Promise<{ hasRg: boolean; gitBashPath?: string } | null> {
	try {
		const script = powershellProbeScript();
		const marker = await runPowerShell(config, script, { timeout: 15 });
		const out = marker.stdout.toString("utf8");
		if (!out.includes("PIREMOTE_PS_OK")) return null;
		const gitBash = /^gitbash=(.*)$/m.exec(out)?.[1]?.trim() ?? "";
		return { hasRg: /(?:^|\n)rg=yes\s*$/m.test(out), gitBashPath: gitBash || undefined };
	} catch {
		return null;
	}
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
				`r=$(command -v rg 2>/dev/null || true)`,
				`printf 'rg=%s\\n' "$r"`,
				`head -c 1 /dev/null >/dev/null 2>&1 && printf 'headc=yes\n' || printf 'headc=no\n'`,
			].join("\n");
			// Bind the probe to `sh` (not the login shell): fish/csh cannot parse POSIX syntax like
			// `${SHELL:-$0}` at all, and zsh differs (no word-splitting). sh -c makes detection work
			// regardless of the account's login shell.
			const result = await runPosixScript(config, script, { timeout: 15 });
			const out = result.stdout.toString("utf8");
			const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(out)?.[1]?.trim() ?? "";
			const os = field("os") || "unknown";
			const loginShell = field("shell");
			const hasBash = field("bash").length > 0;
			const hasRg = field("rg").length > 0;
			const hasHeadC = field("headc") !== "no";

			if (os === "unknown") {
				// POSIX probe produced nothing usable — likely native Windows (cmd/PowerShell).
				const marker = await probePowerShell(config);
				if (marker) {
					return { os: "Windows", loginShell, hasBash, hasRg: marker.hasRg, hasHeadC: true, hasPowerShell: true, backend: "powershell", gitBashPath: marker.gitBashPath };
				}
			}
			return { os, loginShell, hasBash, hasRg, hasHeadC, hasPowerShell: false, backend: "posix" };
		} catch {
			// The POSIX probe itself failed to run (e.g. Windows cmd shell rejects it).
			const marker = await probePowerShell(config);
			if (marker) {
				return { os: "Windows", loginShell: "", hasBash: false, hasRg: marker.hasRg, hasHeadC: true, hasPowerShell: true, backend: "powershell", gitBashPath: marker.gitBashPath };
			}
			return { os: "unknown", loginShell: "", hasBash: false, hasRg: false, hasHeadC: true, hasPowerShell: false, backend: "posix" };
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
	if (caps.hasBash) return "bash";
	// Windows: auto-select Git Bash when present (zero-config command plane; real-machine verified).
	return caps.gitBashPath;
}

/** Resolve the file-operations backend for this config (explicit override or probed). */
export async function resolveBackend(config: RemoteExecConfig): Promise<"posix" | "powershell"> {
	if (config.backend && config.backend !== "auto") return config.backend;
	const caps = await probeCapabilities(config);
	return caps.backend;
}

/** The message shown when the mapped cwd does not exist on B (kept identical across backends). */
export function missingCwdMessage(mappedCwd: string): string {
	return `pi-remote-exec: remote cwd not found: ${mappedCwd} — set a workspace: /remote-exec setup <host> remoteCwd=<remote-path>`;
}

/** Pure input for building the command line that ssh hands to B's login shell. */
export interface RemoteBashScriptInput {
	command: string;
	mappedCwd: string;
	remoteEnv: Record<string, string>;
	remoteShell?: string;
	backend: "posix" | "powershell";
	powershellPath?: string;
}

/**
 * Windows command plane: the ssh command string lands in the login shell (cmd.exe by default),
 * which cannot parse POSIX quoting, `||`/`{ }` groups or paths with spaces. Wrap everything in
 * PowerShell -EncodedCommand (base64 UTF-16LE) so cmd.exe never sees our syntax; PowerShell then
 * runs the chosen POSIX shell (e.g. Git Bash).
 */
export function buildWindowsBashScript(input: RemoteBashScriptInput): string {
	const { command, mappedCwd, remoteEnv, remoteShell, powershellPath } = input;
	const psLines = [
		// Must come FIRST: PowerShell 5.1 serializes progress records as CLIXML onto
		// stderr when stderr is a pipe, and the module-autoload progress ("Preparing
		// modules for first use") fires on the very first cmdlet invocation.
		`$ProgressPreference = 'SilentlyContinue'`,
		// Windows PowerShell defaults to the console code page (GBK on Chinese Windows),
		// which mangles our UTF-8 messages (em dash etc.) when stdout/stderr are pipes.
		`[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)`,
		`$ErrorActionPreference = 'Stop'`,
		// sshd-injected SSH_* vars are artifacts of our channel, not B's environment — strip them.
		`Remove-Item Env:SSH_CONNECTION, Env:SSH_CLIENT, Env:SSH_TTY -ErrorAction SilentlyContinue`,
	];
	for (const [key, value] of Object.entries(remoteEnv)) psLines.push(`$env:${key} = ${psQuote(value)}`);
	if (mappedCwd) {
		psLines.push(
			`if (-not (Test-Path -LiteralPath ${psQuote(mappedCwd)})) {`,
			`  [Console]::Error.WriteLine(${psQuote(missingCwdMessage(mappedCwd))})`,
			`  exit 126`,
			`}`,
			`Set-Location -LiteralPath ${psQuote(mappedCwd)}`,
		);
	}
	// Pass the command to the shell as a UTF-8 temp file, NOT as `-c '<command>'`: Windows
	// PowerShell 5.1 does not escape embedded double quotes when it rebuilds a native command
	// line, so commands containing `"` / `$(...)` reach bash mangled or truncated. A temp file is
	// byte-exact and immune to any shell / Windows / PowerShell quoting rule.
	psLines.push(
		`$__pireTmp = [IO.Path]::GetTempFileName()`,
		`[IO.File]::WriteAllText($__pireTmp, ${psQuote(command)}, (New-Object System.Text.UTF8Encoding($false)))`,
		// Backslashes are awkward in MSYS argv; a forward-slash Windows path is accepted by both.
		`$__pireScript = $__pireTmp.Replace('\\', '/')`,
		`& ${psQuote(remoteShell!)} $__pireScript`,
		`$__pireEc = $LASTEXITCODE`,
		`Remove-Item -LiteralPath $__pireTmp -Force -ErrorAction SilentlyContinue`,
		`exit $__pireEc`,
	);
	const launcher = powershellPath ?? "powershell";
	return `${launcher} -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(psLines.join("\n"), "utf16le").toString("base64")}`;
}

/** POSIX command plane: export env, guard the cwd, then hand the command to `shell -c` (or the login shell). */
export function buildPosixBashScript(input: RemoteBashScriptInput): string {
	const { command, mappedCwd, remoteEnv, remoteShell } = input;
	const envExports = Object.entries(remoteEnv)
		.map(([key, value]) => `export ${key}=${quote(value)}`)
		.join("\n");
	// sshd injects SSH_CONNECTION/SSH_CLIENT/SSH_TTY for OUR channel into B — they
	// are artifacts of the remote-execution connection, not B's own environment.
	// Strip them so a shell on B does not report "who called me".
	const stripSshVars = "unset SSH_CONNECTION SSH_CLIENT SSH_TTY 2>/dev/null";
	const cdPart = mappedCwd
		? `cd ${quote(mappedCwd)} 2>/dev/null || { echo ${quote(missingCwdMessage(mappedCwd))} >&2; exit 126; }`
		: "";
	const commandPart = remoteShell ? `${remoteShell} -c ${quote(command)}` : command;
	return [stripSshVars, envExports, cdPart, commandPart].filter(Boolean).join("\n");
}

/** Build the remote command line for a bash-tool call (pure; unit-testable). */
export function buildRemoteBashScript(input: RemoteBashScriptInput): string {
	return input.remoteShell && input.backend === "powershell"
		? buildWindowsBashScript(input)
		: buildPosixBashScript(input);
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
export function createRemoteBashOperations(config: RemoteExecConfig, getSessionEnv?: () => Record<string, string>): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			const remoteShell = await resolveRemoteShell(config);
			// Command-plane guard: on a native Windows remote with no POSIX shell the command string
			// would land in cmd.exe and produce garbled output. Fail loudly with guidance instead.
			// (File tools are unaffected — they run through the PowerShell data-plane backend.)
			if (!remoteShell) {
				const caps = await probeCapabilities(config);
				if (caps.hasPowerShell && !caps.hasBash) {
					throw new Error(
						"pi-remote-exec: the bash command plane needs a POSIX shell on the remote machine, " +
							"but this Windows host has none. File tools (read/write/edit/ls/find) still work " +
							"via the PowerShell backend. Install WSL/Git Bash on the remote, or set " +
							"PI_REMOTE_EXEC_SHELL to a POSIX shell (e.g. Git Bash's bash.exe).",
					);
				}
			}
			const remoteScript = buildRemoteBashScript({
				command,
				mappedCwd: cwd ? mapPath(cwd, config.pathMap) : "",
				remoteEnv: buildRemoteEnv(config, env, getSessionEnv?.()),
				remoteShell,
				backend: await resolveBackend(config),
				powershellPath: config.powershellPath,
			});

			const cmd = await remoteCommand(config, remoteScript);

			return new Promise<{ exitCode: number | null }>((resolve, reject) => {
				const child = spawn(cmd.program, cmd.args, { stdio: ["ignore", "pipe", "pipe"] });

				let settled = false;
				let timedOut = false;
				let abortRequested = false;

				// Forced termination (abort/timeout) settles on the child's 'exit', NOT on 'close':
				// with ControlMaster, killing the ssh client does not release the stdio pipes — a
				// forked mux persistence process can hold them (and the remote channel) until the
				// remote command finishes naturally, so 'close' can hang for minutes (real-machine
				// Win11 finding: pressing Esc looked dead because the aborted call still waited out
				// the remote command). The output is abandoned on forced termination anyway, so
				// waiting for stream EOF buys nothing.
				const settleForced = () => {
					if (settled) return;
					settled = true;
					cleanup();
					// Tear the multiplexing master down too, so the remote command chain doesn't
					// outlive this call (Windows sshd otherwise accumulates orphaned process trees).
					void closeControlMaster(config);
					if (abortRequested) reject(new Error("aborted"));
					else if (timedOut) reject(new Error(`timeout:${execTimeout}`));
				};

				const execTimeout = positiveTimeout(timeout);
				const timer =
					execTimeout !== undefined
						? setTimeout(() => {
								timedOut = true;
								child.kill("SIGKILL");
								settleForced();
							}, execTimeout * 1000)
						: undefined;

				const onAbort = () => {
					abortRequested = true;
					child.kill("SIGKILL");
					settleForced();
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

				// 'exit' fires as soon as the killed ssh process is reaped — without waiting for the
				// stdio streams to EOF (see settleForced). Forced terminations settle here.
				child.on("exit", () => {
					if (abortRequested || timedOut) settleForced();
				});

				child.on("close", (code, sig) => {
					if (settled) return;
					if (abortRequested || timedOut) {
						settleForced(); // rare race: forced flags set between 'exit' and 'close'
						return;
					}
					settled = true;
					cleanup();
					if (code === null) {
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
