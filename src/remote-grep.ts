/**
 * Remote grep tool definition.
 *
 * pi's grep tool has NO seam for the search itself (GrepOperations only has `isDirectory`);
 * grep.ts's own comment says: "The search always runs the local ripgrep; to search a remote
 * system, override the tool's execute()." So we keep pi's official definition (schema, prompt
 * snippet, guidelines, renderers all byte-identical) and override ONLY `execute()` following the
 * documented instruction. The execute body mirrors pi's grep.ts logic (rg --json event parsing,
 * line formatting, match limit, truncation notices) but spawns the ripgrep process on the remote
 * over SSH with the session cwd/path translated through pathMap.
 *
 * Requirement: `rg` (ripgrep) must exist on the remote host. If it is missing the tool fails
 * loudly with a clear message. Remote grep currently supports POSIX remotes only.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
	createGrepToolDefinition,
	DEFAULT_MAX_BYTES,
	formatSize,
	truncateHead,
	truncateLine,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	remoteCommand,
	mapPath,
	psQuote,
	quote,
	resolveBackend,
	runPowerShell,
	runPosixScript,
	type RemoteExecConfig,
} from "./remote-ops.ts";

const DEFAULT_LIMIT = 100;
/** Mirrors pi's GREP_MAX_LINE_LENGTH (500) — not exported from the package index. */
const GREP_MAX_LINE_LENGTH = 500;

interface GrepInput {
	pattern: string;
	path?: string;
	glob?: string;
	ignoreCase?: boolean;
	literal?: boolean;
	context?: number;
	limit?: number;
}

interface GrepDetails {
	truncation?: ReturnType<typeof truncateHead> & { totalLines?: number; totalBytes?: number };
	matchLimitReached?: number;
	linesTruncated?: boolean;
}

interface GrepResult {
	content: { type: "text"; text: string }[];
	details: GrepDetails | undefined;
}

function decodeRgText(data: { text?: string; bytes?: string } | undefined): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

/** Resolve a user-supplied path against the session cwd (~ expansion + posix normalization). */
function resolveToCwd(filePath: string, cwd: string): string {
	let p = filePath;
	if (p === "~") p = homedir();
	else if (p.startsWith("~/")) p = path.join(homedir(), p.slice(2));
	return path.resolve(cwd, p);
}

async function remoteIsDirectory(config: RemoteExecConfig, absolutePath: string): Promise<boolean> {
	const remotePath = mapPath(absolutePath, config.pathMap);
	if ((await resolveBackend(config)) === "powershell") {
		const result = await runPowerShell(
			config,
			[
				`$ErrorActionPreference = 'Stop'`,
				`$p = ${psQuote(remotePath)}`,
				`if (-not (Test-Path -LiteralPath $p)) { [Console]::Error.WriteLine('PI_REMOTE_ERR:ENOENT'); exit 1 }`,
				`if (Test-Path -LiteralPath $p -PathType Container) { [Console]::Out.Write('dir') } else { [Console]::Out.Write('file') }`,
			].join("\n"),
			{ timeout: 60 },
		);
		if (result.exitCode !== 0) {
			throw new Error(result.stderr.trim() || `remote stat failed (exit ${result.exitCode})`);
		}
		return result.stdout.toString("utf8").trim() === "dir";
	}
	const result = await runPosixScript(
		config,
		[
			`p=${quote(remotePath)}`,
			`if [ ! -e "$p" ]; then printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; fi`,
			`if [ -d "$p" ]; then echo dir; else echo file; fi`,
		].join("\n"),
		{ timeout: 60 },
	);
	if (result.exitCode !== 0) {
		throw new Error(result.stderr.trim() || `remote stat failed (exit ${result.exitCode})`);
	}
	return result.stdout.toString("utf8").trim() === "dir";
}

/** Build the ripgrep argument list (identical for both backends). */
function buildRgArgs(
	opts: { pattern: string; glob?: string; ignoreCase?: boolean; literal?: boolean; contextValue: number },
	target: string,
): string[] {
	const args: string[] = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
	if (opts.ignoreCase) args.push("--ignore-case");
	if (opts.literal) args.push("--fixed-strings");
	if (opts.glob) args.push("--glob", opts.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
	if (opts.contextValue > 0) args.push("--context", String(opts.contextValue));
	args.push("--", opts.pattern, target);
	return args;
}

/** PowerShell script that runs rg with a literal argument array and exits with rg's code. */
function buildPowerShellRgScript(remoteCwd: string | undefined, rgArgs: string[], requireCwd: boolean): string {
	const argArray = rgArgs.map((a) => psQuote(a)).join(", ");
	const lines = [
		`$ErrorActionPreference = 'Stop'`,
		`try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}`,
		`if (-not (Get-Command rg -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine('pi-remote-exec: ripgrep (rg) not found on the remote host'); exit 127 }`,
	];
	if (remoteCwd !== undefined) {
		lines.push(
			requireCwd
				? `try { Set-Location -LiteralPath ${psQuote(remoteCwd)} } catch { [Console]::Error.WriteLine('PI_REMOTE_ERR:ENOENT'); exit 1 }`
				: `try { Set-Location -LiteralPath ${psQuote(remoteCwd)} } catch { }`,
		);
	}
	lines.push(`$a = @(${argArray})`);
	lines.push(`& rg @a`);
	lines.push(`exit $LASTEXITCODE`);
	return lines.join("\n");
}

/** Override execute() of pi's grep definition, running ripgrep on the remote over SSH. */
export function createRemoteGrepDefinition(config: RemoteExecConfig, cwd: string) {
	const base = createGrepToolDefinition(cwd);

	const execute = (
		_toolCallId: string,
		{ pattern, path: searchDir, glob, ignoreCase, literal, context, limit }: GrepInput,
		signal?: AbortSignal,
		_onUpdate?: unknown,
		ctx?: ExtensionContext,
	): Promise<GrepResult> => {
		return new Promise<GrepResult>((resolve, reject) => {
			if (signal?.aborted) {
				reject(new Error("Operation aborted"));
				return;
			}
			let settled = false;
			const settle = (fn: () => void) => {
				if (!settled) {
					settled = true;
					fn();
				}
			};

			(async () => {
				try {
					const backend = await resolveBackend(config);
					const searchPath = resolveToCwd(searchDir || ".", ctx?.cwd || cwd);
					let isDirectory: boolean;
					try {
						isDirectory = await remoteIsDirectory(config, searchPath);
					} catch {
						settle(() => reject(new Error(`Path not found: ${searchPath}`)));
						return;
					}

					const contextValue = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
					const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
					const formatPath = (filePath: string): string => {
						if (isDirectory) {
							const relative = path.relative(searchPath, path.resolve(searchPath, filePath));
							if (relative && !relative.startsWith("..")) {
								return relative.replace(/\\/g, "/");
							}
						}
						return path.basename(filePath);
					};

					const mappedSearchPath = mapPath(searchPath, config.pathMap);
					const target = isDirectory ? "." : mappedSearchPath;
					const rgArgs = buildRgArgs({ pattern, glob, ignoreCase, literal, contextValue }, target);

					// Collector mirrors pi's grep.ts result formatting state machine.
					let matchCount = 0;
					let matchLimitReached = false;
					let linesTruncated = false;
					const outputLines: string[] = [];
					let outputBytes = 0;
					let outputLineCount = 0;
					let lastFile: string | undefined;
					let limitHit = false;
					let trailingContextEnd = 0;
					let done = false;

					const pushLine = (filePath: string, lineNumber: number, lineText: string, isMatch: boolean) => {
						lastFile = filePath;
						const relativePath = formatPath(filePath);
						const sanitized = lineText.replace(/\r?\n?$/, "");
						const { text: truncatedText, wasTruncated } = truncateLine(sanitized, GREP_MAX_LINE_LENGTH);
						if (wasTruncated) linesTruncated = true;
						const line = isMatch
							? `${relativePath}:${lineNumber}: ${truncatedText}`
							: `${relativePath}-${lineNumber}- ${truncatedText}`;
						if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(line);
						outputBytes += Buffer.byteLength(line, "utf-8") + 1;
						outputLineCount++;
					};

					/** Feed one rg JSON line; returns true when the match limit proves truncation. */
					const handleLine = (line: string): boolean => {
						if (done || !line.trim()) return false;
						let event: any;
						try {
							event = JSON.parse(line);
						} catch {
							return false;
						}
						const isMatch = event.type === "match";
						if (!isMatch && event.type !== "context") return false;
						const filePath = decodeRgText(event.data?.path);
						const lineNumber = event.data?.line_number;
						if (!filePath || typeof lineNumber !== "number") return false;
						const lineText = decodeRgText(event.data?.lines);
						if (!limitHit) {
							pushLine(filePath, lineNumber, lineText, isMatch);
							if (!isMatch) return false;
							matchCount++;
							if (matchCount >= effectiveLimit) {
								limitHit = true;
								trailingContextEnd = lineNumber + contextValue;
							}
							return false;
						}
						const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
						if (inWindow) pushLine(filePath, lineNumber, lineText, false);
						if (isMatch) matchLimitReached = true;
						return matchLimitReached && !(inWindow && lineNumber < trailingContextEnd);
					};

					const buildResult = (): GrepResult => {
						if (matchCount === 0) {
							return { content: [{ type: "text", text: "No matches found" }], details: undefined };
						}
						const rawOutput = outputLines.join("\n");
						const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER }) as ReturnType<
							typeof truncateHead
						> & { totalLines?: number; totalBytes?: number };
						truncation.totalLines = outputLineCount;
						truncation.totalBytes = outputBytes - 1;
						let output = truncation.content;
						const details: GrepDetails = {};
						const notices: string[] = [];
						if (matchLimitReached) {
							notices.push(
								`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
							);
							details.matchLimitReached = effectiveLimit;
						}
						if (truncation.truncated) {
							notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
							details.truncation = truncation;
						}
						if (linesTruncated) {
							notices.push(
								`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`,
							);
							details.linesTruncated = true;
						}
						if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
						return {
							content: [{ type: "text", text: output }],
							details: Object.keys(details).length > 0 ? details : undefined,
						};
					};

					if (backend === "powershell") {
						// PowerShell path: run rg via -EncodedCommand (no streaming/kill-on-limit; same results).
						let remoteCwd: string | undefined;
						if (isDirectory) remoteCwd = mappedSearchPath;
						else {
							const mapped = mapPath(process.cwd(), config.pathMap);
							remoteCwd = mapped;
						}
						const script = buildPowerShellRgScript(remoteCwd, rgArgs, isDirectory);
						let result;
						try {
							result = await runPowerShell(config, script, { signal, timeout: 120 });
						} catch (err) {
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							settle(() => reject(err as Error));
							return;
						}
						if (result.exitCode !== 0 && result.exitCode !== 1) {
							const errorMsg = result.stderr.trim() || `ripgrep exited with code ${result.exitCode}`;
							settle(() => reject(new Error(errorMsg)));
							return;
						}
						for (const line of result.stdout.toString("utf8").split("\n")) {
							if (handleLine(line)) {
								done = true;
								break;
							}
						}
						settle(() => resolve(buildResult()));
						return;
					}

					// POSIX path: stream `rg --json` over SSH, kill early once the limit is proven exceeded.
					let remoteScript: string;
					if (isDirectory) {
						remoteScript = [
							// Strip sshd-injected SSH_* vars (artifacts of our channel, not B's env).
							"unset SSH_CONNECTION SSH_CLIENT SSH_TTY 2>/dev/null",
							`cd ${quote(mappedSearchPath)} 2>/dev/null || { printf 'PI_REMOTE_ERR:ENOENT\\n' >&2; exit 1; }`,
							`command -v rg >/dev/null 2>&1 || { echo 'pi-remote-exec: ripgrep (rg) not found on the remote host' >&2; exit 127; }`,
							`exec rg ${rgArgs.map(quote).join(" ")}`,
						].join("\n");
					} else {
						const mappedCwd = mapPath(process.cwd(), config.pathMap);
						remoteScript = [
							// Strip sshd-injected SSH_* vars (artifacts of our channel, not B's env).
							"unset SSH_CONNECTION SSH_CLIENT SSH_TTY 2>/dev/null",
							`cd ${quote(mappedCwd)} 2>/dev/null || true`,
							`command -v rg >/dev/null 2>&1 || { echo 'pi-remote-exec: ripgrep (rg) not found on the remote host' >&2; exit 127; }`,
							`exec rg ${rgArgs.map(quote).join(" ")}`,
						].join("\n");
					}

					// Bind to POSIX sh instead of the login shell (zsh/fish differ in syntax/semantics).
					remoteScript = `sh -c ${quote(remoteScript)}`;
					const cmd = await remoteCommand(config, remoteScript);
					const child = spawn(cmd.program, cmd.args, {
						stdio: ["ignore", "pipe", "pipe"],
					});
					const rl = createInterface({ input: child.stdout });

					let stderr = "";
					let aborted = false;
					let killedDueToLimit = false;

					const cleanup = () => {
						rl.close();
						signal?.removeEventListener("abort", onAbort);
					};
					const stopChild = (dueToLimit = false) => {
						if (!child.killed) {
							killedDueToLimit = dueToLimit;
							child.kill();
						}
					};
					const onAbort = () => {
						aborted = true;
						stopChild();
					};
					signal?.addEventListener("abort", onAbort, { once: true });
					child.stderr?.on("data", (chunk) => {
						stderr += chunk.toString();
					});

					rl.on("line", (line) => {
						if (done) return;
						if (handleLine(line)) {
							done = true;
							stopChild(true);
						}
					});

					child.on("error", (error) => {
						cleanup();
						settle(() => reject(new Error(`Failed to run remote ripgrep: ${error.message}`)));
					});

					child.on("close", (code) => {
						cleanup();
						if (aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						if (!killedDueToLimit && code !== 0 && code !== 1) {
							const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
							settle(() => reject(new Error(errorMsg)));
							return;
						}
						settle(() => resolve(buildResult()));
					});
				} catch (err) {
					settle(() => reject(err as Error));
				}
			})();
		});
	};

	return {
		...base,
		defaultActive: false,
		execute: execute as typeof base.execute,
	};
}
