/**
 * Remote file operations for pi's read / write / edit / ls tools.
 *
 * Two backends, selected automatically from the capability probe (or forced via config.backend):
 *  - POSIX (Linux/macOS/BSD/Alpine): only portable shell primitives (`cat`, `mkdir -p`,
 *    `test -r/-w/-e`, `ls -1Ap`) that busybox provides — zero deployment on the remote.
 *  - PowerShell (native Windows): stock Windows PowerShell (5.1+) via `-EncodedCommand` base64
 *    (UTF-16LE), so no quoting/escaping through cmd.exe/PowerShell/Git-Bash login shells — also
 *    zero deployment (Windows ships PowerShell; only the OpenSSH Server feature is needed).
 *
 * Byte-exactness: POSIX reads capture `cat` stdout raw; PowerShell reads/writes move base64 over
 * stdout/stdin so nothing depends on console code pages. No PTY is allocated either way.
 *
 * Paths arriving here are absolute paths on machine A (pi resolves them against the session cwd).
 * They are translated to machine B paths through `config.pathMap` before touching the remote.
 */
import { homedir } from "node:os";
import path from "node:path";
import {
	createFindToolDefinition,
	createLsToolDefinition,
	DEFAULT_MAX_BYTES,
	formatSize,
	truncateHead,
	type EditOperations,
	type ExtensionContext,
	type FindOperations,
	type LsOperations,
	type ReadOperations,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { matchGlob, matchesAnyIgnore } from "./glob.ts";
import {
	mapPath,
	psQuote,
	probeCapabilities,
	quote,
	resolveBackend,
	runPowerShell,
	runPosixScript,
	type RemoteExecConfig,
	type RemoteRunResult,
} from "./remote-ops.ts";

const ERROR_MARKER = /^PI_REMOTE_ERR:([A-Z]+)\s*$/m;

const ERROR_TEXT: Record<string, string> = {
	ENOENT: "no such file or directory",
	EACCES: "permission denied",
	EISDIR: "illegal operation on a directory",
};

/** Build a Node-like filesystem error carrying a `.code` (edit tool inspects `error.code`). */
function remoteFsError(code: string, syscall: string, displayPath: string): NodeJS.ErrnoException {
	const err = new Error(`${code}: ${ERROR_TEXT[code] ?? "remote filesystem error"}, ${syscall} '${displayPath}'`) as NodeJS.ErrnoException;
	err.code = code;
	return err;
}

function throwIfFailed(result: RemoteRunResult, syscall: string, displayPath: string): void {
	if (result.exitCode === 0) return;
	const marker = ERROR_MARKER.exec(result.stderr);
	if (marker) throw remoteFsError(marker[1], syscall, displayPath);
	const detail = result.stderr.trim();
	throw new Error(
		`pi-remote-exec: remote ${syscall} failed (exit ${result.exitCode ?? "signal"})${detail ? `: ${detail}` : ""}`,
	);
}

const FILE_OP_TIMEOUT = 60;

// ---------------------------------------------------------------------------------------------
// POSIX backend (portable sh / busybox)
// ---------------------------------------------------------------------------------------------

/** POSIX `test` script that exits non-zero with a PI_REMOTE_ERR marker when the check fails. */
function posixAccessScript(remotePath: string, needWrite: boolean): string {
	const lines = [
		`p=${quote(remotePath)}`,
		`if [ ! -e "$p" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
		`if [ ! -r "$p" ]; then printf 'PI_REMOTE_ERR:EACCES\\n' >&2; exit 1; fi`,
	];
	if (needWrite) {
		lines.push(`if [ ! -w "$p" ]; then printf 'PI_REMOTE_ERR:EACCES\\n' >&2; exit 1; fi`);
	}
	return lines.join("\n");
}

/** POSIX script that validates the file and streams its raw bytes to stdout. */
function posixReadScript(remotePath: string): string {
	return [
		`p=${quote(remotePath)}`,
		`if [ ! -e "$p" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
		`if [ -d "$p" ]; then printf 'PI_REMOTE_ERR:EISDIR\\n' >&2; exit 1; fi`,
		`if [ ! -r "$p" ]; then printf 'PI_REMOTE_ERR:EACCES\\n' >&2; exit 1; fi`,
		`cat "$p"`,
	].join("\n");
}

/** POSIX script that consumes stdin and writes it to the remote path. */
function posixWriteScript(remotePath: string): string {
	return [
		`p=${quote(remotePath)}`,
		`if [ -d "$p" ]; then printf 'PI_REMOTE_ERR:EISDIR\\n' >&2; exit 1; fi`,
		// Missing parent directory is ENOENT (matches Node fs semantics), not a generic failure.
		`d=$(dirname "$p" 2>/dev/null) || d=`,
		`if [ -n "$d" ] && [ ! -d "$d" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
		`cat > "$p"`,
	].join("\n");
}

async function posixAccess(config: RemoteExecConfig, absolutePath: string, needWrite: boolean): Promise<void> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const result = await runPosixScript(config, posixAccessScript(remotePath, needWrite), { timeout: FILE_OP_TIMEOUT });
	// Report the B-side (mapped) path — never leak A's path layout in tool errors.
	throwIfFailed(result, "access", remotePath);
}

async function posixReadFile(config: RemoteExecConfig, absolutePath: string): Promise<Buffer> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const result = await runPosixScript(config, posixReadScript(remotePath), { timeout: FILE_OP_TIMEOUT });
	throwIfFailed(result, "open", remotePath);
	return result.stdout;
}

async function posixWriteFile(config: RemoteExecConfig, absolutePath: string, content: string): Promise<void> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const result = await runPosixScript(config, posixWriteScript(remotePath), {
		stdin: Buffer.from(content, "utf8"),
		timeout: FILE_OP_TIMEOUT,
	});
	throwIfFailed(result, "open", remotePath);
	return;
}

// ---------------------------------------------------------------------------------------------
// PowerShell backend (native Windows, PowerShell 5.1+ / 7+; runs on pwsh on any OS)
// ---------------------------------------------------------------------------------------------

function psAccessScript(remotePath: string, needWrite: boolean): string {
	const lines = [
		`$ErrorActionPreference = 'Stop'`,
		`$p = ${psQuote(remotePath)}`,
		`if (-not (Test-Path -LiteralPath $p)) { [Console]::Error.WriteLine('PI_REMOTE_ERR:ENOENT'); exit 1 }`,
		`if (Test-Path -LiteralPath $p -PathType Container) { exit 0 }`,
		`try { $fs = [IO.File]::Open($p, [IO.FileMode]::Open, [IO.FileAccess]::Read); $fs.Close() } catch { [Console]::Error.WriteLine('PI_REMOTE_ERR:EACCES'); exit 1 }`,
	];
	if (needWrite) {
		lines.push(
			`try { $fs = [IO.File]::Open($p, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite); $fs.Close() } catch { [Console]::Error.WriteLine('PI_REMOTE_ERR:EACCES'); exit 1 }`,
		);
	}
	return lines.join("\n");
}

function psReadScript(remotePath: string): string {
	return [
		`$ErrorActionPreference = 'Stop'`,
		`$p = ${psQuote(remotePath)}`,
		`if (-not (Test-Path -LiteralPath $p)) { [Console]::Error.WriteLine('PI_REMOTE_ERR:ENOENT'); exit 1 }`,
		`if (Test-Path -LiteralPath $p -PathType Container) { [Console]::Error.WriteLine('PI_REMOTE_ERR:EISDIR'); exit 1 }`,
		`try { $bytes = [IO.File]::ReadAllBytes($p) } catch { [Console]::Error.WriteLine('PI_REMOTE_ERR:EACCES'); exit 1 }`,
		`[Console]::Out.Write([Convert]::ToBase64String($bytes))`,
	].join("\n");
}

function psWriteScript(remotePath: string): string {
	return [
		`$ErrorActionPreference = 'Stop'`,
		`$p = ${psQuote(remotePath)}`,
		`if (Test-Path -LiteralPath $p -PathType Container) { [Console]::Error.WriteLine('PI_REMOTE_ERR:EISDIR'); exit 1 }`,
		`$raw = [Console]::In.ReadToEnd()`,
		`$bytes = [Convert]::FromBase64String($raw)`,
		// DirectoryNotFoundException (missing parent) is ENOENT, not EACCES — found by real-machine
		// Windows acceptance. Any other failure (e.g. UnauthorizedAccessException) stays EACCES.
		`try { [IO.File]::WriteAllBytes($p, $bytes) }`,
		`catch [System.IO.DirectoryNotFoundException] { [Console]::Error.WriteLine('PI_REMOTE_ERR:ENOENT'); exit 1 }`,
		`catch { [Console]::Error.WriteLine('PI_REMOTE_ERR:EACCES'); exit 1 }`,
	].join("\n");
}

async function psAccess(config: RemoteExecConfig, absolutePath: string, needWrite: boolean): Promise<void> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const result = await runPowerShell(config, psAccessScript(remotePath, needWrite), { timeout: FILE_OP_TIMEOUT });
	throwIfFailed(result, "access", remotePath);
}

async function psReadFile(config: RemoteExecConfig, absolutePath: string): Promise<Buffer> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const result = await runPowerShell(config, psReadScript(remotePath), { timeout: FILE_OP_TIMEOUT });
	throwIfFailed(result, "open", remotePath);
	return Buffer.from(result.stdout.toString("ascii").trim(), "base64");
}

async function psWriteFile(config: RemoteExecConfig, absolutePath: string, content: string): Promise<void> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const result = await runPowerShell(config, psWriteScript(remotePath), {
		stdin: Buffer.from(content, "utf8").toString("base64"),
		timeout: FILE_OP_TIMEOUT,
	});
	throwIfFailed(result, "open", remotePath);
}

// ---------------------------------------------------------------------------------------------
// Image sniffing (parity with pi's detectSupportedImageMimeTypeFromFile)
// ---------------------------------------------------------------------------------------------

const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|bmp)$/i;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWithBytes(buf: Buffer, bytes: number[]): boolean {
	if (buf.length < bytes.length) return false;
	for (let i = 0; i < bytes.length; i++) if (buf[i] !== bytes[i]) return false;
	return true;
}

function startsWithAscii(buf: Buffer, offset: number, text: string): boolean {
	return buf.length >= offset + text.length && buf.subarray(offset, offset + text.length).toString("latin1") === text;
}

/** Sniff supported image MIME types from the first bytes (mirrors pi's local detector). */
function sniffImageMime(buffer: Buffer): string | null {
	if (startsWithBytes(buffer, [0xff, 0xd8, 0xff])) return buffer[3] === 0xf7 ? null : "image/jpeg";
	if (startsWithBytes(buffer, PNG_SIGNATURE)) return "image/png";
	if (startsWithAscii(buffer, 0, "GIF87a") || startsWithAscii(buffer, 0, "GIF89a")) return "image/gif";
	if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP")) return "image/webp";
	if (startsWithAscii(buffer, 0, "BM")) return "image/bmp";
	return null;
}

const SNIFF_BYTES = 4100;

async function posixSniffHead(config: RemoteExecConfig, absolutePath: string): Promise<Buffer> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	// `head -c` is coreutils/GNU and most toybox builds; ancient Android toolbox
	// heads only understand `-n`. The capability probe tells us which spelling to
	// use, with `dd bs=1 count=N` as the universal fallback (present on toolbox).
	const caps = await probeCapabilities(config);
	const readCmd = caps.hasHeadC
		? `head -c ${SNIFF_BYTES} "$p"`
		: `dd if="$p" bs=1 count=${SNIFF_BYTES} 2>/dev/null`;
	const result = await runPosixScript(
		config,
		[
			`p=${quote(remotePath)}`,
			`if [ -d "$p" ]; then printf 'PI_REMOTE_ERR:EISDIR\\n' >&2; exit 1; fi`,
			`if [ ! -r "$p" ]; then printf 'PI_REMOTE_ERR:EACCES\\n' >&2; exit 1; fi`,
			readCmd,
		].join("\n"),
		{ timeout: FILE_OP_TIMEOUT },
	);
	throwIfFailed(result, "open", remotePath);
	return result.stdout;
}

async function psSniffHead(config: RemoteExecConfig, absolutePath: string): Promise<Buffer> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const script = [
		`$ErrorActionPreference = 'Stop'`,
		`$p = ${psQuote(remotePath)}`,
		`if (Test-Path -LiteralPath $p -PathType Container) { [Console]::Error.WriteLine('PI_REMOTE_ERR:EISDIR'); exit 1 }`,
		`try {`,
		`  $fs = [IO.File]::Open($p, [IO.FileMode]::Open, [IO.FileAccess]::Read)`,
		`  try {`,
		`    $buf = New-Object byte[] ${SNIFF_BYTES}`,
		`    $n = $fs.Read($buf, 0, ${SNIFF_BYTES})`,
		`    if ($n -lt 0) { $n = 0 }`,
		`    $out = New-Object byte[] $n`,
		`    [Array]::Copy($buf, $out, $n)`,
		`    [Console]::Out.Write([Convert]::ToBase64String($out))`,
		`  } finally { $fs.Close() }`,
		`} catch { [Console]::Error.WriteLine('PI_REMOTE_ERR:EACCES'); exit 1 }`,
	].join("\n");
	const result = await runPowerShell(config, script, { timeout: FILE_OP_TIMEOUT });
	throwIfFailed(result, "open", remotePath);
	return Buffer.from(result.stdout.toString("ascii").trim(), "base64");
}

// ---------------------------------------------------------------------------------------------
// Public factories
// ---------------------------------------------------------------------------------------------

const isPs = async (config: RemoteExecConfig) => (await resolveBackend(config)) === "powershell";

/**
 * Remote ReadOperations for pi's read tool.
 *
 * Note: `createReadStream` is intentionally omitted — the read tool then falls back to
 * `readFile` for text ranges, which yields identical output (only the streaming memory
 * optimization differs; the whole file is loaded, exactly like the built-in readFile contract).
 * `detectImageMimeType` is only probed for known image extensions to avoid an extra SSH
 * round-trip on every ordinary text read.
 */
export function createRemoteReadOperations(config: RemoteExecConfig): ReadOperations {
	return {
		access: async (absolutePath) => {
			if (await isPs(config)) return psAccess(config, absolutePath, false);
			return posixAccess(config, absolutePath, false);
		},
		readFile: async (absolutePath) => {
			if (await isPs(config)) return psReadFile(config, absolutePath);
			return posixReadFile(config, absolutePath);
		},
		detectImageMimeType: async (absolutePath) => {
			if (!IMAGE_EXTENSION.test(absolutePath)) return null;
			const head = (await isPs(config)) ? await psSniffHead(config, absolutePath) : await posixSniffHead(config, absolutePath);
			return sniffImageMime(head);
		},
	};
}

/** Remote WriteOperations for pi's write tool (mkdir -p + raw byte write). */
export function createRemoteWriteOperations(config: RemoteExecConfig): WriteOperations {
	return {
		mkdir: async (dir) => {
			const remoteDir = mapPath(dir, config.pathMap);
			const result = (await isPs(config))
				? await runPowerShell(
						config,
						[`$ErrorActionPreference = 'Stop'`, `try { [void][IO.Directory]::CreateDirectory(${psQuote(remoteDir)}) } catch { [Console]::Error.WriteLine('PI_REMOTE_ERR:EACCES'); exit 1 }`].join("\n"),
						{ timeout: FILE_OP_TIMEOUT },
					)
				: await runPosixScript(config, `mkdir -p ${quote(remoteDir)}`, { timeout: FILE_OP_TIMEOUT });
			throwIfFailed(result, "mkdir", remoteDir);
		},
		writeFile: async (absolutePath, content) => {
			if (await isPs(config)) return psWriteFile(config, absolutePath, content);
			return posixWriteFile(config, absolutePath, content);
		},
	};
}

/** Remote EditOperations for pi's edit tool (read + write, with read/write access check). */
export function createRemoteEditOperations(config: RemoteExecConfig): EditOperations {
	return {
		access: async (absolutePath) => {
			if (await isPs(config)) return psAccess(config, absolutePath, true);
			return posixAccess(config, absolutePath, true);
		},
		readFile: async (absolutePath) => {
			if (await isPs(config)) return psReadFile(config, absolutePath);
			return posixReadFile(config, absolutePath);
		},
		writeFile: async (absolutePath, content) => {
			if (await isPs(config)) return psWriteFile(config, absolutePath, content);
			return posixWriteFile(config, absolutePath, content);
		},
	};
}

/** Remote LsOperations for pi's ls tool (exists / stat / readdir). */
export function createRemoteLsOperations(config: RemoteExecConfig): LsOperations {
	// The ls tool calls stat() once per entry; a readdir result already encodes which entries are
	// directories ('/' suffix), so cache that to avoid one SSH round-trip per entry.
	let lastListing: { dir: string; isDir: Map<string, boolean> } | undefined;

	const posixStat = async (absolutePath: string): Promise<boolean> => {
		const remotePath = mapPath(absolutePath, config.pathMap);
		const result = await runPosixScript(
			config,
			[
				`p=${quote(remotePath)}`,
				`if [ ! -e "$p" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
				`if [ -d "$p" ]; then echo dir; else echo file; fi`,
			].join("\n"),
			{ timeout: FILE_OP_TIMEOUT },
		);
		throwIfFailed(result, "stat", remotePath);
		return result.stdout.toString("utf8").trim() === "dir";
	};

	const psStat = async (absolutePath: string): Promise<boolean> => {
		const remotePath = mapPath(absolutePath, config.pathMap);
		const result = await runPowerShell(
			config,
			[
				`$ErrorActionPreference = 'Stop'`,
				`$p = ${psQuote(remotePath)}`,
				`if (-not (Test-Path -LiteralPath $p)) { [Console]::Error.WriteLine('PI_REMOTE_ERR:ENOENT'); exit 1 }`,
				`if (Test-Path -LiteralPath $p -PathType Container) { [Console]::Out.Write('dir') } else { [Console]::Out.Write('file') }`,
			].join("\n"),
			{ timeout: FILE_OP_TIMEOUT },
		);
		throwIfFailed(result, "stat", remotePath);
		return result.stdout.toString("utf8").trim() === "dir";
	};

	return {
		exists: async (absolutePath) => {
			const remotePath = mapPath(absolutePath, config.pathMap);
			if (await isPs(config)) {
				const result = await runPowerShell(
					config,
					[`$ErrorActionPreference = 'Stop'`, `if (Test-Path -LiteralPath ${psQuote(remotePath)}) { [Console]::Out.Write('YES') } else { [Console]::Out.Write('NO') }`].join("\n"),
					{ timeout: FILE_OP_TIMEOUT },
				);
				throwIfFailed(result, "exists", remotePath);
				return result.stdout.toString("utf8").trim() === "YES";
			}
			const result = await runPosixScript(config, `test -e ${quote(remotePath)}`, { timeout: FILE_OP_TIMEOUT });
			if (result.exitCode === 0) return true;
			if (result.exitCode === 1) return false;
			throwIfFailed(result, "exists", remotePath);
			return false;
		},
		stat: async (absolutePath) => {
			if (lastListing) {
				const dirBase = lastListing.dir.replace(/[\\/]+$/, "");
				const sep = absolutePath[dirBase.length];
				if (absolutePath.startsWith(dirBase) && (sep === "/" || sep === "\\")) {
					const name = absolutePath.slice(dirBase.length + 1);
					const cached = lastListing.isDir.get(name);
					if (cached !== undefined) return { isDirectory: () => cached };
				}
			}
			const isDir = (await isPs(config)) ? await psStat(absolutePath) : await posixStat(absolutePath);
			return { isDirectory: () => isDir };
		},
		readdir: async (absolutePath) => {
			const remotePath = mapPath(absolutePath, config.pathMap);
			const isDir = new Map<string, boolean>();
			const names: string[] = [];
			let raw: string;

			if (await isPs(config)) {
				const result = await runPowerShell(
					config,
					[
						`$ErrorActionPreference = 'Stop'`,
						`try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}`,
						`$p = ${psQuote(remotePath)}`,
						`if (-not (Test-Path -LiteralPath $p)) { [Console]::Error.WriteLine('PI_REMOTE_ERR:ENOENT'); exit 1 }`,
						`if (-not (Test-Path -LiteralPath $p -PathType Container)) { [Console]::Error.WriteLine('PI_REMOTE_ERR:EISDIR'); exit 1 }`,
						`try { $entries = [IO.Directory]::GetFileSystemEntries($p) } catch { [Console]::Error.WriteLine('PI_REMOTE_ERR:EACCES'); exit 1 }`,
						`foreach ($e in $entries) { $name = [IO.Path]::GetFileName($e); if ([IO.Directory]::Exists($e)) { [Console]::Out.WriteLine($name + '/') } else { [Console]::Out.WriteLine($name) } }`,
					].join("\n"),
					{ timeout: FILE_OP_TIMEOUT },
				);
				throwIfFailed(result, "readdir", remotePath);
				raw = result.stdout.toString("utf8");
			} else {
				// -1 one per line, -A includes dotfiles (except . and ..), -p appends '/' to directories.
				// Pre-check with error markers so a missing / non-directory path yields the same
				// Node-style ENOENT / EISDIR as the PowerShell backend (ls's own error text is
				// locale-dependent and doesn't carry a .code).
				const result = await runPosixScript(
					config,
					[
						`p=${quote(remotePath)}`,
						`if [ ! -e "$p" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
						`if [ ! -d "$p" ]; then printf 'PI_REMOTE_ERR:EISDIR\\n' >&2; exit 1; fi`,
						`ls -1Ap "$p"`,
					].join("\n"),
					{ timeout: FILE_OP_TIMEOUT },
				);
				throwIfFailed(result, "readdir", remotePath);
				raw = result.stdout.toString("utf8");
			}

			for (const rawLine of raw.split("\n")) {
				// PowerShell's WriteLine emits CRLF; strip any trailing \r so entry names stay clean
				// (found by real-machine Windows acceptance; POSIX ls never emits it).
				const line = rawLine.replace(/\r$/, "");
				if (!line) continue;
				const dir = line.endsWith("/");
				const name = dir ? line.slice(0, -1) : line;
				if (!name) continue;
				names.push(name);
				isDir.set(name, dir);
			}
			lastListing = { dir: absolutePath, isDir };
			return names;
		},
	};
}

const LIST_TIMEOUT = 120;

async function remoteExists(config: RemoteExecConfig, absolutePath: string): Promise<boolean> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	if (await isPs(config)) {
		const result = await runPowerShell(
			config,
			[`$ErrorActionPreference = 'Stop'`, `if (Test-Path -LiteralPath ${psQuote(remotePath)}) { [Console]::Out.Write('YES') } else { [Console]::Out.Write('NO') }`].join("\n"),
			{ timeout: FILE_OP_TIMEOUT },
		);
		throwIfFailed(result, "exists", remotePath);
		return result.stdout.toString("utf8").trim() === "YES";
	}
	const result = await runPosixScript(config, `test -e ${quote(remotePath)}`, { timeout: FILE_OP_TIMEOUT });
	if (result.exitCode === 0) return true;
	if (result.exitCode === 1) return false;
	throwIfFailed(result, "exists", remotePath);
	return false;
}

/** List every descendant entry under `absolutePath` as `/`-separated paths relative to it. */
async function remoteListEntries(config: RemoteExecConfig, absolutePath: string): Promise<string[]> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const entries: string[] = [];

	if (await isPs(config)) {
		const script = [
			`$ErrorActionPreference = 'Stop'`,
			`try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}`,
			`$p = ${psQuote(remotePath)}`,
			`if (-not (Test-Path -LiteralPath $p)) { [Console]::Error.WriteLine('PI_REMOTE_ERR:ENOENT'); exit 1 }`,
			`if (-not (Test-Path -LiteralPath $p -PathType Container)) { [Console]::Error.WriteLine('PI_REMOTE_ERR:ENOENT'); exit 1 }`,
			// Root must be listable; otherwise EACCES (parity with the POSIX branch).
			`try { $null = [IO.Directory]::GetFileSystemEntries($p) } catch { [Console]::Error.WriteLine('PI_REMOTE_ERR:EACCES'); exit 1 }`,
			`$base = $p.TrimEnd([char[]]@('\\', '/'))`,
			// Explicit stack with a try/catch per directory: an ACL-restricted subfolder is skipped like
			// fd does, instead of aborting the whole walk as GetFileSystemEntries(..., AllDirectories)
			// did. Reparse points (junctions/symlinks) are listed but not descended into (no loops).
			`$stack = New-Object System.Collections.Stack`,
			`$stack.Push($p)`,
			`while ($stack.Count -gt 0) {`,
			`  $d = $stack.Pop()`,
			`  try { $entries = [IO.Directory]::GetFileSystemEntries($d) } catch { continue }`,
			`  foreach ($e in $entries) {`,
			`    $rel = $e.Substring($base.Length).TrimStart([char[]]@('\\', '/'))`,
			`    [Console]::Out.WriteLine($rel.Replace('\\', '/'))`,
			`    $isDir = $false; $isLink = $false`,
			`    try { $a = [IO.File]::GetAttributes($e); $isDir = (($a -band [IO.FileAttributes]::Directory) -ne 0); $isLink = (($a -band [IO.FileAttributes]::ReparsePoint) -ne 0) } catch {}`,
			`    if ($isDir -and -not $isLink) { $stack.Push($e) }`,
			`  }`,
			`}`,
		].join("\n");
		const result = await runPowerShell(config, script, { timeout: LIST_TIMEOUT });
		throwIfFailed(result, "glob", remotePath);
		for (const line of result.stdout.toString("utf8").split("\n")) {
			const trimmed = line.replace(/\r$/, "");
			if (trimmed) entries.push(trimmed);
		}
		return entries;
	}

	// Portable POSIX: cd into the dir and print every descendant (including '.' first, which we skip).
	const script = [
		`p=${quote(remotePath)}`,
		`if [ ! -e "$p" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
		`if [ ! -d "$p" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
		`if [ ! -r "$p" ] || [ ! -x "$p" ]; then printf 'PI_REMOTE_ERR:EACCES\\n' >&2; exit 1; fi`,
		`cd "$p" || { printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; }`,
		// Unreadable subdirectories make find exit 1 while still listing the rest; like fd, skip them.
		`find . -print 2>/dev/null || true`,
	].join("\n");
	const result = await runPosixScript(config, script, { timeout: LIST_TIMEOUT });
	throwIfFailed(result, "glob", remotePath);
	for (const line of result.stdout.toString("utf8").split("\n")) {
		if (!line || line === ".") continue;
		entries.push(line.startsWith("./") ? line.slice(2) : line);
	}
	return entries;
}

/**
 * Remote FindOperations for pi's find tool.
 *
 * pi's find tool uses fd by default; when `operations.glob` is provided it uses that instead
 * (documented seam in find.ts: "If custom operations provide glob(), use that instead of fd.").
 * We stream the remote tree listing and apply fd-like glob matching locally, so no fd/rg is
 * needed on the remote and the result formatting stays pi's own.
 */
export function createRemoteFindOperations(config: RemoteExecConfig): FindOperations {
	return {
		exists: (absolutePath) => remoteExists(config, absolutePath),
		glob: async (pattern, cwd, options) => {
			const entries = await remoteListEntries(config, cwd);
			const results: string[] = [];
			for (const rel of entries) {
				if (matchesAnyIgnore(options.ignore, rel)) continue;
				if (!matchGlob(pattern, rel)) continue;
				results.push(rel);
				if (results.length >= options.limit) break;
			}
			return results;
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Tool definitions for ls / find: clone pi's own definition (schema/description/renderers stay
// byte-identical) and override ONLY execute(), mirroring pi's ls.ts / find.ts logic but calling
// our remote operations. Why override instead of passing `operations` to pi's factory: some hosts
// (pi-rust's extension shim) reject custom operations for ls/find/grep — the documented way to
// customize those tools is overriding execute().
// ---------------------------------------------------------------------------------------------

const DEFAULT_LS_LIMIT = 500;
const DEFAULT_FIND_LIMIT = 1000;

function resolveToolPath(filePath: string, cwd: string): string {
	let p = filePath;
	if (p === "~") p = homedir();
	else if (p.startsWith("~/")) p = path.join(homedir(), p.slice(2));
	return path.resolve(cwd, p);
}

/** Relativize a find result against the search root and normalize it to posix separators. */
function relativizeFindResultPath(resultPath: string, searchPath: string): string {
	const hadTrailingSeparator = resultPath.endsWith(path.sep) || (path.sep === "\\" && resultPath.endsWith("/"));
	const relativePath = path.isAbsolute(resultPath) ? path.relative(searchPath, resultPath) : resultPath;
	const posixPath = relativePath.split(path.sep).join("/");
	return hadTrailingSeparator && !posixPath.endsWith("/") ? `${posixPath}/` : posixPath;
}

export function createRemoteLsDefinition(config: RemoteExecConfig, cwd: string) {
	const base = createLsToolDefinition(cwd);
	const ops = createRemoteLsOperations(config);
	return {
		...base,
		execute: (
			_toolCallId: string,
			{ path: targetPath, limit }: { path?: string; limit?: number },
			signal?: AbortSignal,
			_onUpdate?: unknown,
			ctx?: ExtensionContext,
		): Promise<any> => {
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}
				const onAbort = () => reject(new Error("Operation aborted"));
				signal?.addEventListener("abort", onAbort, { once: true });
				(async () => {
					try {
						const dirPath = resolveToolPath(targetPath || ".", ctx?.cwd || cwd);
						// A limit of 0 would list nothing and report "(empty directory)", so it means 1.
						const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LS_LIMIT));
						if (!(await ops.exists(dirPath))) {
							reject(new Error(`Path not found: ${dirPath}`));
							return;
						}
						const stat = await ops.stat(dirPath);
						if (!stat.isDirectory()) {
							reject(new Error(`Not a directory: ${dirPath}`));
							return;
						}
						let entries: string[];
						try {
							entries = await ops.readdir(dirPath);
						} catch (e) {
							reject(new Error(`Cannot read directory: ${e instanceof Error ? e.message : String(e)}`));
							return;
						}
						entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
						const results: string[] = [];
						let entryLimitReached = false;
						for (const entry of entries) {
							if (results.length >= effectiveLimit) {
								entryLimitReached = true;
								break;
							}
							const fullPath = path.join(dirPath, entry);
							let suffix = "";
							try {
								const entryStat = await ops.stat(fullPath);
								if (entryStat.isDirectory()) suffix = "/";
							} catch {
								continue; // skip entries we cannot stat
							}
							results.push(entry + suffix);
						}
						signal?.removeEventListener("abort", onAbort);
						if (results.length === 0) {
							resolve({ content: [{ type: "text", text: "(empty directory)" }], details: undefined });
							return;
						}
						const rawOutput = results.join("\n");
						const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
						let output = truncation.content;
						const details: Record<string, unknown> = {};
						const notices: string[] = [];
						if (entryLimitReached) {
							notices.push(`${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`);
							details.entryLimitReached = effectiveLimit;
						}
						if (truncation.truncated) {
							notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
							details.truncation = truncation;
						}
						if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
						resolve({
							content: [{ type: "text", text: output }],
							details: Object.keys(details).length > 0 ? details : undefined,
						});
					} catch (e) {
						signal?.removeEventListener("abort", onAbort);
						reject(e);
					}
				})();
			});
		},
	};
}

export function createRemoteFindDefinition(config: RemoteExecConfig, cwd: string) {
	const base = createFindToolDefinition(cwd);
	const ops = createRemoteFindOperations(config) as Required<FindOperations>;
	return {
		...base,
		execute: (
			_toolCallId: string,
			{ pattern, path: searchDir, limit }: { pattern: string; path?: string; limit?: number },
			signal?: AbortSignal,
			_onUpdate?: unknown,
			ctx?: ExtensionContext,
		): Promise<any> => {
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}
				let settled = false;
				const settle = (fn: () => void) => {
					if (settled) return;
					settled = true;
					signal?.removeEventListener("abort", onAbort);
					fn();
				};
				const onAbort = () => settle(() => reject(new Error("Operation aborted")));
				signal?.addEventListener("abort", onAbort, { once: true });
				(async () => {
					try {
						const searchPath = resolveToolPath(searchDir || ".", ctx?.cwd || cwd);
						// fd treats --max-results 0 as unlimited, so a limit below 1 means 1.
						const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_FIND_LIMIT));
						if (!(await ops.exists(searchPath))) {
							settle(() => reject(new Error(`Path not found: ${searchPath}`)));
							return;
						}
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						// One result past the limit tells "exactly N matches" apart from "more than N".
						const results = await ops.glob(pattern, searchPath, {
							ignore: ["**/node_modules/**", "**/.git/**"],
							limit: effectiveLimit + 1,
						});
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						if (results.length === 0) {
							settle(() =>
								resolve({
									content: [{ type: "text", text: "No files found matching pattern" }],
									details: undefined,
								}),
							);
							return;
						}
						const resultLimitReached = results.length > effectiveLimit;
						const relativized = results.slice(0, effectiveLimit).map((p) => relativizeFindResultPath(p, searchPath));
						const rawOutput = relativized.join("\n");
						const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
						let resultOutput = truncation.content;
						const details: Record<string, unknown> = {};
						const notices: string[] = [];
						if (resultLimitReached) {
							notices.push(`${effectiveLimit} results limit reached`);
							details.resultLimitReached = effectiveLimit;
						}
						if (truncation.truncated) {
							notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
							details.truncation = truncation;
						}
						if (notices.length > 0) resultOutput += `\n\n[${notices.join(". ")}]`;
						settle(() =>
							resolve({
								content: [{ type: "text", text: resultOutput }],
								details: Object.keys(details).length > 0 ? details : undefined,
							}),
						);
					} catch (e) {
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						settle(() => reject(e instanceof Error ? e : new Error(String(e))));
					}
				})();
			});
		},
	};
}
