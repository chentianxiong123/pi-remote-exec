/**
 * Remote file operations for pi's read / write / edit tools.
 *
 * Each operation is expressed only with POSIX-portable shell primitives (`cat`, `mkdir -p`,
 * `test -r/-w/-e`) that busybox provides, so the remote needs nothing beyond sshd + a shell:
 * no helper binary, no Node, no GNU-only flags.
 *
 * Byte-exactness: reads capture `cat` stdout as raw bytes; writes pipe raw bytes into `cat > file`.
 * (No PTY is allocated, so ssh does not transform the stream.)
 *
 * Paths arriving here are absolute paths on machine A (pi resolves them against the session cwd).
 * They are translated to machine B paths through `config.pathMap` before touching the remote.
 */
import type { EditOperations, LsOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { mapPath, quote, runRemote, type RemoteExecConfig, type RemoteRunResult } from "./remote-ops.ts";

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

/** POSIX `test` script that exits non-zero with a PI_REMOTE_ERR marker when the check fails. */
function accessScript(remotePath: string, needWrite: boolean): string {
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
function readScript(remotePath: string): string {
	return [
		`p=${quote(remotePath)}`,
		`if [ ! -e "$p" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
		`if [ -d "$p" ]; then printf 'PI_REMOTE_ERR:EISDIR\\n' >&2; exit 1; fi`,
		`if [ ! -r "$p" ]; then printf 'PI_REMOTE_ERR:EACCES\\n' >&2; exit 1; fi`,
		`cat "$p"`,
	].join("\n");
}

/** POSIX script that consumes stdin and writes it to the remote path. */
function writeScript(remotePath: string): string {
	return [
		`p=${quote(remotePath)}`,
		`if [ -d "$p" ]; then printf 'PI_REMOTE_ERR:EISDIR\\n' >&2; exit 1; fi`,
		`cat > "$p"`,
	].join("\n");
}

const FILE_OP_TIMEOUT = 60;

async function remoteAccess(config: RemoteExecConfig, absolutePath: string, needWrite: boolean): Promise<void> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const result = await runRemote(config, accessScript(remotePath, needWrite), { timeout: FILE_OP_TIMEOUT });
	throwIfFailed(result, "access", absolutePath);
}

async function remoteReadFile(config: RemoteExecConfig, absolutePath: string): Promise<Buffer> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const result = await runRemote(config, readScript(remotePath), { timeout: FILE_OP_TIMEOUT });
	throwIfFailed(result, "open", absolutePath);
	return result.stdout;
}

async function remoteWriteFile(config: RemoteExecConfig, absolutePath: string, content: string): Promise<void> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	const result = await runRemote(config, writeScript(remotePath), {
		stdin: Buffer.from(content, "utf8"),
		timeout: FILE_OP_TIMEOUT,
	});
	throwIfFailed(result, "open", absolutePath);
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
		access: (absolutePath) => remoteAccess(config, absolutePath, false),
		readFile: (absolutePath) => remoteReadFile(config, absolutePath),
		detectImageMimeType: async (absolutePath) => {
			if (!IMAGE_EXTENSION.test(absolutePath)) return null;
			const remotePath = mapPath(absolutePath, config.pathMap);
			const result = await runRemote(
				config,
				[`p=${quote(remotePath)}`, `if [ -d "$p" ]; then printf 'PI_REMOTE_ERR:EISDIR\\n' >&2; exit 1; fi`, `if [ ! -r "$p" ]; then printf 'PI_REMOTE_ERR:EACCES\\n' >&2; exit 1; fi`, `head -c 4100 "$p"`].join("\n"),
				{ timeout: FILE_OP_TIMEOUT },
			);
			throwIfFailed(result, "open", absolutePath);
			return sniffImageMime(result.stdout);
		},
	};
}

/** Remote WriteOperations for pi's write tool (mkdir -p + raw byte write). */
export function createRemoteWriteOperations(config: RemoteExecConfig): WriteOperations {
	return {
		mkdir: async (dir) => {
			const remoteDir = mapPath(dir, config.pathMap);
			const result = await runRemote(config, `mkdir -p ${quote(remoteDir)}`, { timeout: FILE_OP_TIMEOUT });
			throwIfFailed(result, "mkdir", dir);
		},
		writeFile: (absolutePath, content) => remoteWriteFile(config, absolutePath, content),
	};
}

/** Remote EditOperations for pi's edit tool (read + write, with read/write access check). */
export function createRemoteEditOperations(config: RemoteExecConfig): EditOperations {
	return {
		access: (absolutePath) => remoteAccess(config, absolutePath, true),
		readFile: (absolutePath) => remoteReadFile(config, absolutePath),
		writeFile: (absolutePath, content) => remoteWriteFile(config, absolutePath, content),
	};
}

/** Remote LsOperations for pi's ls tool (exists / stat / readdir). */
export function createRemoteLsOperations(config: RemoteExecConfig): LsOperations {
	// The ls tool calls stat() once per entry; a readdir result already encodes which entries are
	// directories (ls -p appends '/'), so cache that to avoid one SSH round-trip per entry.
	let lastListing: { dir: string; isDir: Map<string, boolean> } | undefined;

	const statRemote = async (absolutePath: string): Promise<{ isDirectory: () => boolean }> => {
		if (lastListing && absolutePath.startsWith(lastListing.dir.replace(/\/+$/, "") + "/")) {
			const name = absolutePath.slice(lastListing.dir.replace(/\/+$/, "").length + 1);
			const cached = lastListing.isDir.get(name);
			if (cached !== undefined) return { isDirectory: () => cached };
		}
		const remotePath = mapPath(absolutePath, config.pathMap);
		const result = await runRemote(
			config,
			[
				`p=${quote(remotePath)}`,
				`if [ ! -e "$p" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
				`if [ -d "$p" ]; then echo dir; else echo file; fi`,
			].join("\n"),
			{ timeout: FILE_OP_TIMEOUT },
		);
		throwIfFailed(result, "stat", absolutePath);
		const isDir = result.stdout.toString("utf8").trim() === "dir";
		return { isDirectory: () => isDir };
	};

	return {
		exists: async (absolutePath) => {
			const remotePath = mapPath(absolutePath, config.pathMap);
			const result = await runRemote(config, `test -e ${quote(remotePath)}`, { timeout: FILE_OP_TIMEOUT });
			if (result.exitCode === 0) return true;
			if (result.exitCode === 1) return false;
			throwIfFailed(result, "exists", absolutePath);
			return false;
		},
		stat: statRemote,
		readdir: async (absolutePath) => {
			const remotePath = mapPath(absolutePath, config.pathMap);
			// -1 one per line, -A includes dotfiles (except . and ..), -p appends '/' to directories.
			const result = await runRemote(config, `ls -1Ap ${quote(remotePath)}`, { timeout: FILE_OP_TIMEOUT });
			throwIfFailed(result, "readdir", absolutePath);
			const isDir = new Map<string, boolean>();
			const names: string[] = [];
			for (const line of result.stdout.toString("utf8").split("\n")) {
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
