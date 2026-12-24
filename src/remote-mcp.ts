/**
 * Remote MCP: register machine B's MCP servers so the server processes run ON B.
 *
 * Pi's MCP servers are normally started by pi's process on machine A (stdio: a local child
 * process; http: a connection from A). That makes an MCP tool execute on A — the one category of
 * tool that bypasses our Operations seam. This module moves them to B:
 *
 *  - Fetch B's own `mcp.json` files over SSH (user-level `$PI_CODING_AGENT_DIR/mcp.json` or
 *    `~/.pi/agent/mcp.json`, plus project-level `<cwd>/.pi/mcp.json`) and merge them with pi's
 *    own rules (project entry replaces the user entry of the same name; an entry without
 *    command/url/type only overrides enabled/exposure/toolExposure).
 *  - stdio servers: rewrite the entry to `ssh <host> "cd <cwd> && exec <command> <args...>"`, so
 *    pi spawns ssh locally but the actual server process starts on B under B's login environment.
 *    `~/` in command/args/cwd expands to B's `$HOME`; `env` values are exported on B (B's shell
 *    expands `$VAR` / `$(...)` in them — they are resolved on B, not A).
 *  - http servers whose url points at B's loopback (localhost/127.0.0.1/::1) are unreachable from
 *    A, so we open an `ssh -N -L` tunnel and rewrite the url to the local end. Other urls (LAN /
 *    public) are registered as-is.
 *  - Entries whose name already exists in A's mcp.json are SKIPPED: pi gives an mcp.json server
 *    precedence over extension registrations, so registering a same-named server would be dead
 *    weight (and confusing). The user must remove/rename it on A (or run pi with --no-mcp) for
 *    B's definition to apply.
 *
 * Registration uses pi's official `pi.registerMcpServer()` — no new tools, no prompt sections of
 * our own; pi lists connected servers in its own `mcp_servers`/codemode sections, exactly as it
 * would for servers from mcp.json.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { psQuote, quote, resolveBackend, runPosixScript, runPowerShell, sshProgram, type RemoteExecConfig } from "./remote-ops.ts";

const NAME_RE = /^[A-Za-z0-9_-]+$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------------------------
// Fetch B's mcp.json files
// ---------------------------------------------------------------------------------------------

function posixFetchScript(mappedCwd: string): string {
	return `AGENT_DIR="\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
emit() {
  if [ -f "$1" ]; then printf '%s %s\\n' "$2" "$(base64 < "$1" | tr -d '\\n')"; else printf '%s none\\n' "$2"; fi
}
emit "$AGENT_DIR/mcp.json" MCPU
emit ${quote(join(mappedCwd, ".pi", "mcp.json"))} MCPP
`;
}

function psFetchScript(mappedCwd: string): string {
	return `$ErrorActionPreference = 'SilentlyContinue'
$agentDir = $env:PI_CODING_AGENT_DIR
if (-not $agentDir) { $agentDir = Join-Path $HOME '.pi/agent' }
function Out64([string]$s) { return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)) }
function Emit([string]$path, [string]$tag) {
  if (Test-Path -LiteralPath $path -PathType Leaf) {
    [Console]::Out.WriteLine($tag + ' ' + (Out64 ([IO.File]::ReadAllText($path))))
  } else {
    [Console]::Out.WriteLine($tag + ' none')
  }
}
Emit (Join-Path $agentDir 'mcp.json') 'MCPU'
Emit (Join-Path (Join-Path ${psQuote(mappedCwd)} '.pi') 'mcp.json') 'MCPP'
`;
}

function decodeB64(v: string): string {
	let text = Buffer.from(v, "base64").toString("utf8");
	if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
	return text;
}

function parseMcpJson(b64: string): Json | null {
	if (!b64 || b64 === "none") return null;
	try {
		const parsed = JSON.parse(decodeB64(b64));
		if (!isObj(parsed)) return null;
		const servers = parsed.mcpServers;
		return isObj(servers) ? servers : parsed;
	} catch {
		return null;
	}
}

/** Fetch B's user-level and project-level mcp.json and merge them with pi's precedence rules. */
export async function fetchRemoteMcpConfigs(config: RemoteExecConfig, mappedCwd: string): Promise<Json> {
	const backend = await resolveBackend(config);
	const result =
		backend === "powershell"
			? await runPowerShell(config, psFetchScript(mappedCwd), { timeout: 30 })
			: await runPosixScript(config, posixFetchScript(mappedCwd), { timeout: 30 });
	if (result.exitCode !== 0) {
		throw new Error(`pi-remote-exec: remote mcp.json fetch failed (exit ${result.exitCode})`);
	}
	let user: Json = {};
	let project: Json = {};
	for (const rawLine of result.stdout.toString("utf8").split("\n")) {
		const line = rawLine.replace(/\r$/, "");
		if (!line) continue;
		const sp = line.indexOf(" ");
		const tag = sp === -1 ? line : line.slice(0, sp);
		const payload = sp === -1 ? "none" : line.slice(sp + 1);
		const parsed = parseMcpJson(payload);
		if (tag === "MCPU" && parsed) user = parsed;
		if (tag === "MCPP" && parsed) project = parsed;
	}
	return mergeMcpConfigs(user, project);
}

/**
 * pi's merge rule: a project entry replaces the user-level entry with the same name, UNLESS it has
 * no command/url/type — then it only overrides enabled/exposure/toolExposure and keeps the rest.
 */
export function mergeMcpConfigs(user: Json, project: Json): Json {
	const out: Json = { ...user };
	for (const [name, pEntry] of Object.entries(project)) {
		if (!isObj(pEntry)) continue;
		const uEntry = out[name];
		const isFull = pEntry.command !== undefined || pEntry.url !== undefined || pEntry.type !== undefined;
		if (isObj(uEntry) && !isFull) {
			const merged: Json = { ...uEntry };
			for (const key of ["enabled", "exposure", "toolExposure"]) {
				if (key in pEntry) merged[key] = pEntry[key];
			}
			out[name] = merged;
		} else {
			out[name] = pEntry;
		}
	}
	return out;
}

// ---------------------------------------------------------------------------------------------
// Planning: which entries become which registrations
// ---------------------------------------------------------------------------------------------

export interface McpPlanEntry {
	name: string;
	/** Config to hand to pi.registerMcpServer (url of a loopback http entry is still the original). */
	config: Json;
	/** Set for http entries whose url points at B's loopback: open ssh -L to here. */
	tunnel?: { hostname: string; port: number };
}

export interface McpPlan {
	entries: McpPlanEntry[];
	skipped: Array<{ name: string; reason: string }>;
	warnings: string[];
}

/** Quote one path-ish token for the remote login shell, expanding a leading `~/` to B's $HOME. */
export function remoteToken(value: string): string {
	if (value === "~") return '"$HOME"';
	if (value.startsWith("~/")) {
		const rest = value.slice(2);
		// Fast path for plain paths keeps the remote command readable; anything with shell-special
		// characters gets each path segment single-quoted (spaces, quotes, globs, $, … stay literal).
		if (!/[\s'"$`\\*?\[\](){}|;&<>#]/.test(rest)) return `"$HOME"/${rest}`;
		const segs = rest.split("/");
		return `"$HOME"/${segs.map((s) => quote(s)).join("/")}`;
	}
	return quote(value);
}

/** Export line for one entry env value; `$`/backtick are left for B's shell to expand. */
function exportLine(key: string, value: string): string {
	const esc = String(value).replace(/[\\"]/g, (m) => `\\${m}`);
	return `export ${key}="${esc}"`;
}

function resolveRemoteCwd(entryCwd: unknown, mappedCwd: string): string {
	if (typeof entryCwd !== "string" || entryCwd.trim() === "") return mappedCwd;
	if (entryCwd.startsWith("~/") || entryCwd === "~") return entryCwd; // expanded by remoteToken on B
	if (entryCwd.startsWith("/")) return entryCwd;
	return `${mappedCwd.replace(/[/\\]+$/, "")}/${entryCwd}`;
}

/**
 * Turn merged mcp.json entries into registration plans. Pure apart from building strings —
 * tunnels are opened later by the caller so this stays unit-testable.
 */
export function planMcpServers(
	config: RemoteExecConfig,
	mappedCwd: string,
	merged: Json,
	localNames: Set<string>,
): McpPlan {
	const entries: McpPlanEntry[] = [];
	const skipped: Array<{ name: string; reason: string }> = [];
	const warnings: string[] = [];

	for (const [name, raw] of Object.entries(merged)) {
		if (!NAME_RE.test(name)) {
			skipped.push({ name, reason: "invalid server name (letters, digits, _ and - only)" });
			continue;
		}
		if (!isObj(raw)) {
			skipped.push({ name, reason: "entry is not an object" });
			continue;
		}
		if (raw.enabled === false) {
			skipped.push({ name, reason: "enabled: false" });
			continue;
		}
		if (localNames.has(name)) {
			skipped.push({
				name,
				reason: "already defined on A — an A mcp.json server takes precedence over extension registrations; remove it on A (or run pi with --no-mcp) to use B's",
			});
			continue;
		}
		const config0: Json = { ...raw };
		if (typeof raw.command === "string" && raw.command !== "") {
			// stdio: wrap into ssh so the server process starts on B.
			const cmdToken = remoteToken(raw.command);
			const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : [];
			const argTokens = args.map(remoteToken).join(" ");
			const cwdToken = remoteToken(resolveRemoteCwd(raw.cwd, mappedCwd));
			const env = isObj(raw.env) ? raw.env : {};
			const envLines = Object.entries(env)
				.filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
				.map(([k, v]) => exportLine(k, typeof v === "string" ? v : String(v)));
			for (const k of Object.keys(env)) {
				if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) warnings.push(`server '${name}': env key '${k}' is not a valid shell identifier — dropped`);
			}
			const prefix = envLines.length > 0 ? `${envLines.join("; ")}; ` : "";
			const remoteCmd = `${prefix}cd ${cwdToken} || exit 126; exec ${cmdToken}${argTokens ? ` ${argTokens}` : ""}`;
			// No ControlMaster here: the server is a long-lived channel; a mux master exit must
			// not take it down. Each wrapped server keeps its own ssh connection for its lifetime.
			const sshArgs = [...(config.sshArgs ?? []), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=accept-new"];
			// The original stdio fields describe the B-side process; the local process is ssh itself.
			const wrapped: Json = { ...config0 };
			delete wrapped.command;
			delete wrapped.args;
			delete wrapped.cwd;
			delete wrapped.env;
			wrapped.type = "stdio";
			wrapped.command = sshProgram();
			wrapped.args = [...sshArgs, config.host, remoteCmd];
			entries.push({ name, config: wrapped });
			continue;
		}
		if (typeof raw.url === "string" && raw.url !== "") {
			let u: URL;
			try {
				u = new URL(raw.url);
			} catch {
				skipped.push({ name, reason: `invalid url: ${raw.url}` });
				continue;
			}
			if (LOOPBACK_HOSTS.has(u.hostname)) {
				entries.push({
					name,
					config: config0,
					tunnel: { hostname: u.hostname === "localhost" ? "127.0.0.1" : u.hostname, port: u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80 },
				});
			} else {
				entries.push({ name, config: config0 });
			}
			continue;
		}
		skipped.push({ name, reason: "entry has neither command nor url" });
	}
	return { entries, skipped, warnings };
}

// ---------------------------------------------------------------------------------------------
// Registration lifecycle
// ---------------------------------------------------------------------------------------------

export interface RemoteMcpState {
	registered: string[];
	tunnels: ChildProcess[];
}

/** Names defined in A's own mcp.json files (user-level + project-level), best effort. */
export function loadLocalMcpNames(sessionCwd: string): Set<string> {
	const names = new Set<string>();
	const candidates = [join(getAgentDir(), "mcp.json"), join(sessionCwd, ".pi", "mcp.json")];
	for (const file of candidates) {
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8"));
			const servers = isObj(parsed) && isObj(parsed.mcpServers) ? parsed.mcpServers : isObj(parsed) ? parsed : null;
			if (servers) for (const name of Object.keys(servers)) names.add(name);
		} catch {
			// missing or unreadable — ignore
		}
	}
	return names;
}

function freeLocalPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const port = (srv.address() as { port: number }).port;
			srv.close(() => resolve(port));
		});
	});
}

function waitForTunnel(port: number, child: ChildProcess, timeoutMs = 5000): Promise<boolean> {
	return new Promise((resolve) => {
		const deadline = Date.now() + timeoutMs;
		let settled = false;
		const done = (ok: boolean) => {
			if (settled) return;
			settled = true;
			resolve(ok);
		};
		const tryConnect = () => {
			const sock = createConnection({ host: "127.0.0.1", port });
			sock.once("connect", () => {
				sock.destroy();
				done(true);
			});
			sock.once("error", () => {
				sock.destroy();
				if (child.exitCode !== null || Date.now() > deadline) done(false);
				else setTimeout(tryConnect, 100);
			});
		};
		child.once("exit", () => done(false));
		tryConnect();
	});
}

/**
 * Register B's MCP servers with pi. Returns the state needed to undo it (`disableRemoteMcp`).
 * Never throws for individual servers — problems are reported through `notify` and skipped.
 */
export async function enableRemoteMcp(
	pi: ExtensionAPI,
	config: RemoteExecConfig,
	mappedCwd: string,
	sessionCwd: string,
	notify: (message: string, level: "info" | "warning" | "error") => void,
): Promise<RemoteMcpState | null> {
	if (process.argv.some((a) => a === "--no-mcp")) {
		notify(
			"pi-remote-exec: --no-mcp disables MCP entirely, so B's MCP servers are not registered. Re-run pi without --no-mcp to get them on B.",
			"warning",
		);
		return null;
	}
	let merged: Json;
	try {
		merged = await fetchRemoteMcpConfigs(config, mappedCwd);
	} catch (err) {
		notify(`pi-remote-exec: could not fetch B's mcp.json — MCP stays local-only: ${(err as Error).message}`, "warning");
		return null;
	}
	const names = Object.keys(merged);
	if (names.length === 0) {
		notify("pi-remote-exec: no MCP servers configured on B.", "info");
		return { registered: [], tunnels: [] };
	}
	const plan = planMcpServers(config, mappedCwd, merged, loadLocalMcpNames(sessionCwd));
	for (const w of plan.warnings) notify(`pi-remote-exec: ${w}`, "warning");
	for (const s of plan.skipped) notify(`pi-remote-exec: MCP server '${s.name}' skipped — ${s.reason}.`, "info");

	const state: RemoteMcpState = { registered: [], tunnels: [] };
	for (const entry of plan.entries) {
		let cfg = entry.config;
		if (entry.tunnel) {
			try {
				const lport = await freeLocalPort();
				const child = spawn(
					sshProgram(),
					[
						...(config.sshArgs ?? []),
						"-o",
						"BatchMode=yes",
						"-o",
						"ConnectTimeout=10",
						"-o",
						"StrictHostKeyChecking=accept-new",
						"-o",
						"ExitOnForwardFailure=yes",
						"-N",
						"-L",
						`127.0.0.1:${lport}:${entry.tunnel.hostname}:${entry.tunnel.port}`,
						config.host,
					],
					{ stdio: "ignore" },
				);
				child.on("error", () => notify(`pi-remote-exec: MCP tunnel for '${entry.name}' failed to start.`, "error"));
				const ok = await waitForTunnel(lport, child);
				if (!ok) {
					child.kill("SIGTERM");
					notify(`pi-remote-exec: MCP tunnel for '${entry.name}' (B ${entry.tunnel.hostname}:${entry.tunnel.port}) could not be established — server skipped.`, "error");
					continue;
				}
				state.tunnels.push(child);
				const u = new URL(String(cfg.url));
				u.hostname = "127.0.0.1";
				u.port = String(lport);
				cfg = { ...cfg, url: u.toString() };
				notify(`pi-remote-exec: MCP server '${entry.name}' — ssh -L tunnel 127.0.0.1:${lport} → ${config.host}:${entry.tunnel.port}.`, "info");
			} catch (err) {
				notify(`pi-remote-exec: MCP tunnel setup for '${entry.name}' failed: ${(err as Error).message}`, "error");
				continue;
			}
		}
		try {
			pi.registerMcpServer(entry.name, cfg as never);
			state.registered.push(entry.name);
		} catch (err) {
			notify(`pi-remote-exec: could not register MCP server '${entry.name}': ${(err as Error).message}`, "error");
		}
	}
	if (state.registered.length > 0) {
		const stdioCount = plan.entries.filter(
			(e) => state.registered.includes(e.name) && e.config.command === sshProgram(),
		).length;
		notify(
			`pi-remote-exec: ${state.registered.length} MCP server(s) from B registered (${stdioCount} stdio wrapped over ssh): ${state.registered.join(", ")}.`,
			"info",
		);
	}
	return state;
}

/** Undo enableRemoteMcp: unregister every server we registered and close the tunnels. */
export function disableRemoteMcp(pi: ExtensionAPI, state: RemoteMcpState | null): void {
	if (!state) return;
	for (const name of state.registered) {
		try {
			pi.unregisterMcpServer(name);
		} catch {
			// best effort
		}
	}
	for (const child of state.tunnels) {
		try {
			child.kill("SIGTERM");
		} catch {
			// best effort
		}
	}
}