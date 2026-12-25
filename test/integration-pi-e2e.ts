/**
 * End-to-end integration test: a REAL `pi` process (print mode) + this extension + a mock
 * OpenAI-compatible LLM server. Two scenarios:
 *
 *  1. "basic": the mock model issues three tool calls in sequence (bash -> write -> read); all
 *     must execute on machine B through the extension.
 *  2. "codemode": pi is started with `--tools +codemode`; the mock model calls `codemode` with a
 *     script that calls tools.write / tools.read / tools.bash. Codemode's QuickJS sandbox runs
 *     locally, but the tools it invokes go through pi's registry — so they must land on B with no
 *     extra code from this extension.
 *
 * Usage: node test/integration-pi-e2e.ts [ssh-target] [port]
 * Defaults to localhost; for a throwaway musl container:
 *   node test/integration-pi-e2e.ts root@localhost 2222
 *
 * Requires `pi` on PATH and a reachable SSH target. Shadow checks verify via ssh that files were
 * really written on B.
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeCapabilities, resolveSshProgram, type RemoteExecConfig } from "../src/remote-ops.ts";

const host = process.argv[2] ?? "localhost";
const port = process.argv[3] ?? "22";
const sshArgList = [
	"-o",
	"BatchMode=yes",
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"StrictHostKeyChecking=no",
	...(port === "22" ? [] : ["-p", port]),
];
const sshArgs = sshArgList.join(" ");
// Target-agnostic scratch dir: overridable for hosts whose root fs is read-only
// (Termux) or whose /tmp is unusable; defaults to the POSIX /tmp.
const E2E_DIR = process.env.PIREMOTE_TEST_REMOTE_DIR?.trim() || "/tmp/pi-e2e-work";

type Scenario = "basic" | "codemode" | "rpc";
type ExtensionMode = "flag" | "discovered";

/** Mock OpenAI chat-completions server driven by a tiny scripted scenario. */
function startMockLlm(scenario: Scenario, marker: string) {
	const requests: any[] = [];

	const sse = (res: ServerResponse) => {
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const send = (model: string, delta: any, finish: string | null = null) =>
			res.write(
				`data: ${JSON.stringify({
					id: `e2e-${scenario}`,
					object: "chat.completion.chunk",
					created: 0,
					model,
					choices: [{ index: 0, delta, finish_reason: finish }],
				})}\n\n`,
			);
		const end = () => {
			res.write("data: [DONE]\n\n");
			res.end();
		};
		return { send, end };
	};

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
			res.writeHead(404);
			res.end();
			return;
		}
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			let parsed: any = {};
			try {
				parsed = JSON.parse(body);
			} catch {
				// keep {}
			}
			requests.push(parsed);
			const model = parsed.model ?? "mock-1";
			const msgs: any[] = Array.isArray(parsed.messages) ? parsed.messages : [];
			const toolMsgs = msgs.filter((m) => m.role === "tool");
			const stream = sse(res);

			const toolCall = (name: string, args: unknown, id: string) => {
				stream.send(model, {
					role: "assistant",
					tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
				});
				stream.send(model, {}, "tool_calls");
				stream.end();
			};
			const answer = (text: string) => {
				stream.send(model, { role: "assistant", content: text });
				stream.send(model, {}, "stop");
				stream.end();
			};

			if (scenario === "basic") {
				if (toolMsgs.length === 0) {
					return toolCall(
						"bash",
						{
							command: `echo ${marker} && hostname && uname -s && echo "PIENV=$PI_MODEL/$PI_PROVIDER" && echo "LEAK=\${PIREMOTE_SECRET_TEST:-none}" && echo "SSHENV=$(env | grep -c '^SSH_' || true)" && echo file-from-remote > ${E2E_DIR}/marker.txt`,
						},
						"call_basic_1",
					);
				}
				if (toolMsgs.length === 1) {
					return toolCall("write", { path: "e2e-written.txt", content: "REAL_PI_WRITE_OK\n" }, "call_basic_2");
				}
				if (toolMsgs.length === 2) {
					return toolCall("read", { path: "e2e-written.txt" }, "call_basic_3");
				}
				const out = toolMsgs
					.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
					.join(" | ");
				return answer(`E2E_DONE tool_output=${out.replace(/\s+/g, " ").slice(0, 400)}`);
			}

			if (scenario === "rpc") {
				if (toolMsgs.length === 0) {
					return toolCall(
						"bash",
						{ command: `echo ${marker} && hostname && echo "PIENV=$PI_MODEL/$PI_PROVIDER"` },
						"call_rpc_1",
					);
				}
				return answer("RPC_DONE");
			}

			// codemode scenario: one script that uses the remote-backed tools.
			if (toolMsgs.length === 0) {
				const code = [
					`await tools.write({ path: "codemode-written.txt", content: "CODE_WRITE_OK\\n" });`,
					`const rd = await tools.read({ path: "codemode-written.txt" });`,
					`const sh = await tools.bash({ command: "echo ${marker} && hostname" });`,
					`text("CODE_READ=" + String(rd));`,
					// JS pi's codemode resolves tools.bash() to { output, exit_code }; pi-rust's
					// QuickJS host resolves tool calls to their text when the declaration has no
					// output schema. Accept both so the assertion checks REMOTE EXECUTION.
					`const shOut = typeof sh === "string" ? sh : String(sh.output ?? sh.stdout ?? "");`,
					`text("CODE_BASH=" + shOut);`,
				].join("\n");
				return toolCall("codemode", { code }, "call_code_1");
			}
			const out = toolMsgs
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join(" | ");
			return answer(`E2E_CODEMODE_DONE output=${out.replace(/\s+/g, " ").slice(0, 600)}`);
		});
	});
	return new Promise<{ port: number; close: () => void; requests: any[] }>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			resolve({ port: (server.address() as any).port, close: () => server.close(), requests });
		});
	});
}

interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	agentDir: string;
}

async function runPi(
	scenario: Scenario,
	marker: string,
	extraArgs: string[],
	extensionMode: ExtensionMode = "flag",
	noHostEnv = false,
	withResources = false,
): Promise<{ result: RunResult; requests: any[] }> {
	const llm = await startMockLlm(scenario, marker);
	const agentDir = mkdtempSync(join(tmpdir(), "pire-e2e-agent-"));
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				mock: {
					baseUrl: `http://127.0.0.1:${llm.port}/v1`,
					api: "openai-completions",
					apiKey: "mock-key",
					models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
				},
			},
		}),
	);
	if (extensionMode === "discovered") {
		// Install the extension the same way a user would: <agent-dir>/extensions/<name>/ with
		// package.json ("pi": {"extensions": ["./src/index.ts"]}) + src. No -e flag.
		const extDir = join(agentDir, "extensions", "pi-remote-exec");
		mkdirSync(extDir, { recursive: true });
		cpSync(join(process.cwd(), "package.json"), join(extDir, "package.json"));
		cpSync(join(process.cwd(), "src"), join(extDir, "src"), { recursive: true });
	}
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_CODING_AGENT_DIR: agentDir,
		PI_REMOTE_EXEC_HOME: agentDir, // isolate the extension's own config dir (no real ~/.pi/pi-remote-exec)
		PI_REMOTE_EXEC_SSH_ARGS: sshArgs,
		PI_REMOTE_EXEC_PATH_MAP: `${process.cwd()}=${E2E_DIR}`,
		// Exercise the login-shell (busybox ash) path on POSIX; Windows B auto-selects Git Bash.
		...(IS_WINDOWS_B ? {} : { PI_REMOTE_EXEC_SHELL: "login" }),
		PIREMOTE_SECRET_TEST: "topsecret-local", // must NOT reach the remote shell
	};
	// Transport override: the adb lane is exercised against a real device with
	// PIREMOTE_TEST_TRANSPORT=adb PIREMOTE_TEST_ADB_SERIAL=<serial>.
	// PIREMOTE_TEST_PROFILE=1 activates through the per-host profile file instead
	// of env (the documented user flow: /remote-exec setup <alias> transport=adb …).
	if (process.env.PIREMOTE_TEST_TRANSPORT?.trim() === "adb" && process.env.PIREMOTE_TEST_PROFILE?.trim() !== "1") {
		env.PI_REMOTE_EXEC_TRANSPORT = "adb";
		if (process.env.PIREMOTE_TEST_ADB_SERIAL?.trim()) env.PI_REMOTE_EXEC_ADB_SERIAL = process.env.PIREMOTE_TEST_ADB_SERIAL.trim();
	}
	if (process.env.PIREMOTE_TEST_PROFILE?.trim() === "1") {
		writeFileSync(
			join(agentDir, "config.json"),
			JSON.stringify(
				{
					hosts: {
						[host]: {
							transport: "adb",
							adbSerial: process.env.PIREMOTE_TEST_ADB_SERIAL?.trim() || host,
						},
					},
				},
				null,
				2,
			),
		);
	}
	if (!noHostEnv) env.PI_REMOTE_EXEC_HOST = host;
	else delete env.PI_REMOTE_EXEC_HOST;
	const result = await new Promise<RunResult>((resolve) => {
		const child = spawn(
			"pi",
			[
				"--agent-dir",
				agentDir,
				...(extensionMode === "flag" ? ["-e", join(process.cwd(), "src/index.ts")] : []),
				"--provider",
				"mock",
				"--model",
				"mock-1",
				"--mode",
				"json",
				"--print",
				"--no-session",
				...(withResources ? [] : ["--no-context-files", "--no-skills"]),
				"--no-prompt-templates",
				"--thinking",
				"off",
				...extraArgs,
				"Verify remote execution.",
			],
			{ cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c) => (stdout += c));
		child.stderr.on("data", (c) => (stderr += c));
		const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr, agentDir });
		});
	});
	llm.close();
	return { result, requests: llm.requests };
}

function extractToolResults(stdout: string): string[] {
	const texts: string[] = [];
	const visit = (node: any) => {
		if (!node || typeof node !== "object") return;
		if (node.role === "toolResult") {
			for (const c of node.content ?? []) if (c?.type === "text") texts.push(String(c.text ?? ""));
		}
		for (const v of Object.values(node)) visit(v);
	};
	for (const line of stdout.split("\n")) {
		if (!line.trim().startsWith("{")) continue;
		try {
			visit(JSON.parse(line));
		} catch {
			// ignore non-JSON lines
		}
	}
	return texts;
}

function sshcRun(cmd: string): string {
	return sshRun(cmd);
}

// Shadow check: read state on B through the same transport the extension uses
// (ssh by default, adb when PIREMOTE_TEST_TRANSPORT=adb).
const SHADOW_TRANSPORT = process.env.PIREMOTE_TEST_TRANSPORT?.trim() || "ssh";
const SHADOW_SERIAL = process.env.PIREMOTE_TEST_ADB_SERIAL?.trim() || host;
// Probe the target once so the test knows the execution lane (POSIX vs Windows)
// and can adapt its own scaffolding + shadow checks (the extension already adapts).
const targetCaps = await probeCapabilities({
	host,
	...(SHADOW_TRANSPORT === "adb" ? { transport: "adb" as const, adbSerial: SHADOW_SERIAL } : { sshArgs: sshArgList }),
} as RemoteExecConfig);
const IS_WINDOWS_B = targetCaps.backend === "powershell";
// Use the same ssh client the extension uses (on Windows A that is Git's ssh;
// the built-in OpenSSH hangs when stdout is a pipe).
const SSH_BIN = await resolveSshProgram({ host, sshArgs: sshArgList } as RemoteExecConfig, process.platform);

function shadowRun(cmd: string): string {
	if (SHADOW_TRANSPORT === "adb") {
		return (spawnSync("adb", ["-s", SHADOW_SERIAL, "shell", cmd], { encoding: "utf8" }).stdout ?? "").trim();
	}
	return (spawnSync(SSH_BIN, [...sshArgList, host, cmd], { encoding: "utf8" }).stdout ?? "").trim();
}
/** Run a PowerShell script on B (Windows targets) via ssh + -EncodedCommand. */
function shadowPs(script: string): string {
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	const out = spawnSync(SSH_BIN, [...sshArgList, host, `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`], {
		encoding: "utf8",
	});
	return (out.stdout ?? "").trim();
}
const psq = (v: string) => `'${v.replace(/'/g, "''")}'`;

function shadowMkdir(dir: string): void {
	if (IS_WINDOWS_B) {
		shadowPs(`if (Test-Path -LiteralPath ${psq(dir)}) { Remove-Item -LiteralPath ${psq(dir)} -Recurse -Force }; New-Item -ItemType Directory -Force -Path ${psq(dir)} | Out-Null`);
	} else {
		shadowRun(`rm -rf ${dir} && mkdir -p ${dir}`);
	}
}
function shadowWriteFile(file: string, content: string): void {
	if (IS_WINDOWS_B) {
		shadowPs(`[IO.File]::WriteAllText(${psq(file)}, ${psq(content)})`);
	} else {
		// base64 avoids every shell/ssh quoting rule (content has newlines/quotes).
		const b64 = Buffer.from(content, "utf8").toString("base64");
		shadowRun(`printf '%s' '${b64}' | base64 -d > '${file}'`);
	}
}
function shadowReadFile(file: string): string {
	if (IS_WINDOWS_B) return shadowPs(`[Console]::Out.Write([IO.File]::ReadAllText(${psq(file)}))`);
	return shadowRun(`cat ${file}`);
}
function shadowHostname(): string {
	if (IS_WINDOWS_B) return shadowPs(`[Console]::Out.Write((& hostname))`);
	return shadowRun("hostname");
}
function shadowHome(): string {
	if (IS_WINDOWS_B) return shadowPs(`[Console]::Out.Write($env:USERPROFILE)`);
	return shadowRun("echo $HOME");
}
function sshRun(cmd: string): string {
	return shadowRun(cmd);
}

/** Run pi in RPC mode, enable remote execution via the /remote-exec slash command, then prompt. */
async function runRpcManualToggle(marker: string) {
	const llm = await startMockLlm("rpc", marker);
	const agentDir = mkdtempSync(join(tmpdir(), "pire-e2e-agent-"));
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				mock: {
					baseUrl: `http://127.0.0.1:${llm.port}/v1`,
					api: "openai-completions",
					apiKey: "mock-key",
					models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
				},
			},
		}),
	);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_CODING_AGENT_DIR: agentDir,
		PI_REMOTE_EXEC_HOME: agentDir, // isolate the extension's own config dir (no real ~/.pi/pi-remote-exec)
		PI_REMOTE_EXEC_SSH_ARGS: sshArgs,
		PI_REMOTE_EXEC_PATH_MAP: `${process.cwd()}=${E2E_DIR}`,
		...(IS_WINDOWS_B ? {} : { PI_REMOTE_EXEC_SHELL: "login" }),
		PIREMOTE_SECRET_TEST: "topsecret-local", // must NOT reach the remote shell
	};
	// Same transport override as runPi (adb lane is exercised here too).
	if (SHADOW_TRANSPORT === "adb") {
		env.PI_REMOTE_EXEC_TRANSPORT = "adb";
		if (process.env.PIREMOTE_TEST_ADB_SERIAL?.trim()) env.PI_REMOTE_EXEC_ADB_SERIAL = process.env.PIREMOTE_TEST_ADB_SERIAL.trim();
	}
	// Inert by default: no host in env, activation only through the slash command.
	delete env.PI_REMOTE_EXEC_HOST;
	if (SHADOW_TRANSPORT !== "adb") delete env.PI_REMOTE_EXEC_TRANSPORT;
	delete env.PI_REMOTE_EXEC_BACKEND;
	delete env.PI_REMOTE_EXEC_POWERSHELL;

	const child = spawn(
		"pi",
		[
			"--agent-dir",
			agentDir,
			"-e",
			join(process.cwd(), "src/index.ts"),
			"--provider",
			"mock",
			"--model",
			"mock-1",
			"--mode",
			"rpc",
			"--no-session",
			"--no-context-files",
			"--no-skills",
			"--no-prompt-templates",
			"--thinking",
			"off",
		],
		{ cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] },
	);

	const records: any[] = [];
	let buffer = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		buffer += chunk.toString();
		let idx;
		while ((idx = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, idx).replace(/\r$/, "");
			buffer = buffer.slice(idx + 1);
			if (!line.trim().startsWith("{")) continue;
			try {
				records.push(JSON.parse(line));
			} catch {
				// ignore non-JSON diagnostics
			}
		}
	});
	child.stderr.on("data", (c) => (stderr += c));

	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const waitFor = async (pred: () => boolean, ms = 45_000) => {
		const start = Date.now();
		while (Date.now() - start < ms) {
			if (pred()) return true;
			await sleep(50);
		}
		return false;
	};

	// 1) enable remote execution at runtime via the slash command
	child.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: `/remote-exec on ${host}` }) + "\n");
	const ok1 = await waitFor(() => records.some((r) => r.type === "response" && r.id === "p1"));
	// 2) prompt the agent; the mock model calls the bash tool
	if (ok1) {
		child.stdin.write(JSON.stringify({ id: "p2", type: "prompt", message: "Verify remote execution." }) + "\n");
		await waitFor(() => records.some((r) => r.type === "agent_settled"));
	}
	child.stdin.end();
	const code = await new Promise<number | null>((resolve) => {
		const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
		child.on("close", (c) => {
			clearTimeout(timer);
			resolve(c);
		});
	});
	llm.close();
	return { records, code, stderr, agentDir };
}

let passed = 0;
function expect(cond: boolean, label: string, detail = "") {
	if (cond) {
		passed++;
		console.log(`  PASS  ${label}`);
	} else {
		console.error(`  FAIL  ${label}${detail ? `: ${detail}` : ""}`);
		process.exit(1);
	}
}

async function main() {
	// The session cwd (repo root) is mapped to E2E_DIR on B; make sure it exists before pi runs.
	shadowMkdir(E2E_DIR);
	const remoteHostname = shadowHostname();

	console.log(`\n=== scenario 1: basic tools via real pi --print (remote=${host} port=${port}) ===`);
	const basicMarker = `PIREMOTE_E2E_${Date.now()}`;
	const basic = await runPi("basic", basicMarker, []);
	try {
		const all = basic.result.stdout + "\n" + basic.result.stderr;
		const toolText = extractToolResults(basic.result.stdout).join("\n");
		expect(basic.requests.length >= 2, "mock LLM received tool turn + final turn", `requests=${basic.requests.length}`);
		expect(basic.result.code === 0, "pi --print exited 0", `code=${basic.result.code} stderr=${basic.result.stderr.slice(-800)}`);
		expect(toolText.includes(basicMarker), "tool result contains remote command marker", toolText);
		expect(/Successfully wrote(?: \d+ bytes)? to e2e-written\.txt/.test(toolText), "registered write tool executed remotely via real pi", toolText);
		expect(toolText.includes("REAL_PI_WRITE_OK"), "registered read tool read it back remotely via real pi", toolText);
		expect(all.includes("E2E_DONE"), "final assistant answer rendered", all.slice(-500));
		expect(toolText.includes("PIENV=mock-1/mock"), "pi session vars (PI_MODEL/PI_PROVIDER) forwarded to remote shell", toolText);
		expect(toolText.includes("LEAK=none"), "A's env (secret) is NOT forwarded to remote shell", toolText);
		expect(toolText.includes("SSHENV=0"), "sshd-injected SSH_* vars are stripped on B (zero-awareness fence)", toolText);
		expect(Boolean(remoteHostname) && toolText.includes(remoteHostname), "tool result contains machine B hostname", `hn=${remoteHostname} toolText=${toolText}`);
		expect(shadowReadFile(`${E2E_DIR}/marker.txt`) === "file-from-remote", "marker file written on B (shadow check via ssh)");
		expect(shadowReadFile(`${E2E_DIR}/e2e-written.txt`) === "REAL_PI_WRITE_OK", "pi's write tool created the file on B (shadow check via ssh)");
	} finally {
		rmSync(basic.result.agentDir, { recursive: true, force: true });
	}

	console.log(`\n=== scenario 2: codemode script calls remote tools via real pi --print ===`);
	const codeMarker = `PIREMOTE_CODEMODE_${Date.now()}`;
	const cm = await runPi("codemode", codeMarker, ["--tools", "+codemode"]);
	try {
		const all = cm.result.stdout + "\n" + cm.result.stderr;
		const toolText = extractToolResults(cm.result.stdout).join("\n");
		expect(cm.requests.length >= 2, "mock LLM received codemode turn + final turn", `requests=${cm.requests.length}`);
		expect(cm.result.code === 0, "pi --print (codemode) exited 0", `code=${cm.result.code} stderr=${cm.result.stderr.slice(-800)}`);
		expect(/Script completed|Script failed/.test(toolText), "codemode returned a Script result", toolText.slice(0, 400));
		expect(toolText.includes("Script completed"), "codemode script completed", toolText.slice(0, 600));
		expect(toolText.includes("CODE_READ=CODE_WRITE_OK"), "tools.write/read inside codemode hit B", toolText);
		expect(toolText.includes(codeMarker), "tools.bash inside codemode ran remotely", toolText);
		expect(Boolean(remoteHostname) && toolText.includes(remoteHostname), "codemode bash output contains machine B hostname", `hn=${remoteHostname} toolText=${toolText}`);
		expect(shadowReadFile(`${E2E_DIR}/codemode-written.txt`) === "CODE_WRITE_OK", "codemode's write landed on B (shadow check via ssh)");
		expect(all.includes("E2E_CODEMODE_DONE"), "final answer rendered for codemode scenario", all.slice(-400));
	} finally {
		rmSync(cm.result.agentDir, { recursive: true, force: true });
	}

	console.log(`\n=== scenario 3: extension auto-discovered from <agent-dir>/extensions/ ===`);
	const discMarker = `PIREMOTE_DISCOVERED_${Date.now()}`;
	const disc = await runPi("basic", discMarker, [], "discovered");
	try {
		const all = disc.result.stdout + "\n" + disc.result.stderr;
		const toolText = extractToolResults(disc.result.stdout).join("\n");
		expect(disc.result.code === 0, "pi --print (discovered extension) exited 0", `code=${disc.result.code} stderr=${disc.result.stderr.slice(-1200)}`);
		expect(toolText.includes(discMarker), "discovered extension executed bash remotely", toolText);
		expect(/Successfully wrote(?: \d+ bytes)? to e2e-written\.txt/.test(toolText), "discovered extension executed write remotely", toolText);
		expect(Boolean(remoteHostname) && toolText.includes(remoteHostname), "discovered extension output has machine B hostname", `hn=${remoteHostname} toolText=${toolText}`);
		expect(all.includes("E2E_DONE"), "final answer rendered for discovered extension", all.slice(-400));
	} finally {
		rmSync(disc.result.agentDir, { recursive: true, force: true });
	}

	console.log(`\n=== scenario 4: --remote-exec <host> CLI flag (no env host) ===`);
	const flagMarker = `PIREMOTE_FLAG_${Date.now()}`;
	const flagged = await runPi("basic", flagMarker, ["--remote-exec", host], "flag", true);
	try {
		const flagToolText = extractToolResults(flagged.result.stdout).join("\n");
		expect(flagged.result.code === 0, "pi --print --remote-exec exited 0", `code=${flagged.result.code} stderr=${flagged.result.stderr.slice(-800)}`);
		expect(flagToolText.includes(flagMarker), "--remote-exec flag: bash ran remotely", flagToolText);
		expect(Boolean(remoteHostname) && flagToolText.includes(remoteHostname), "--remote-exec flag: output has machine B hostname", `hn=${remoteHostname} toolText=${flagToolText}`);
	} finally {
		rmSync(flagged.result.agentDir, { recursive: true, force: true });
	}

	console.log(`\n=== scenario 5: /remote-exec on <host> toggled at runtime in RPC mode ===`);
	shadowMkdir(E2E_DIR);
	const rpcMarker = `PIREMOTE_RPC_${Date.now()}`;
	const rpc = await runRpcManualToggle(rpcMarker);
	try {
		const allRpc = rpc.records.map((r) => JSON.stringify(r)).join("\n");
		const rpcToolTexts: string[] = [];
		const visitRpc = (node: any) => {
			if (!node || typeof node !== "object") return;
			if (node.role === "toolResult") {
				for (const c of node.content ?? []) if (c?.type === "text") rpcToolTexts.push(String(c.text ?? ""));
			}
			for (const v of Object.values(node)) visitRpc(v);
		};
		for (const r of rpc.records) visitRpc(r);
		const rpcToolText = rpcToolTexts.join("\n");
		const onResp = rpc.records.find((r) => r.type === "response" && r.id === "p1");
		expect(Boolean(onResp && onResp.success === true && onResp.data?.disposition === "handled"), "/remote-exec on handled as extension command", JSON.stringify(onResp));
		expect(
			rpc.records.some((r) => r.type === "extension_ui_request" && r.method === "notify" && String(r.message ?? JSON.stringify(r)).includes("bash/read/write/edit/ls/find/grep →")),
			"/remote-exec on emitted capability report notification",
			allRpc.slice(-1200),
		);
		expect(rpcToolText.includes(rpcMarker), "runtime-enabled bash tool ran remotely", rpcToolText);
		expect(rpcToolText.includes("PIENV=mock-1/mock"), "runtime-enabled remote shell got PI_MODEL/PI_PROVIDER", rpcToolText);
		expect(Boolean(remoteHostname) && rpcToolText.includes(remoteHostname), "runtime-enabled output has machine B hostname", `hn=${remoteHostname} toolText=${rpcToolText}`);
		expect(rpc.code === 0, "rpc pi exited cleanly on stdin EOF", `code=${rpc.code} stderr=${rpc.stderr.slice(-600)}`);
	} finally {
		rmSync(rpc.agentDir, { recursive: true, force: true });
	}

	console.log(`\n=== scenario 6: no-trace prompt — remote cwd / AGENTS.md / skills fetched via ssh ===`);
	shadowMkdir(`${E2E_DIR}/.pi/skills/demo-skill`);
	shadowWriteFile(`${E2E_DIR}/AGENTS.md`, "REMOTE_AGENTS_MARKER_XYZ\n");
	shadowWriteFile(
		`${E2E_DIR}/.pi/skills/demo-skill/SKILL.md`,
		"---\nname: remote-demo-skill\ndescription: REMOTE_SKILL_DESC_XYZ\n---\nbody\n",
	);
	const promptMarker = `PIREMOTE_PROMPT_${Date.now()}`;
	const promptRun = await runPi("rpc", promptMarker, [], "flag", false, true);
	try {
		const body = promptRun.requests[0];
		const sysMsg = (body?.messages ?? []).find((m: any) => m.role === "system" || m.role === "developer");
		const sysText = typeof sysMsg?.content === "string" ? sysMsg.content : JSON.stringify(sysMsg?.content ?? "");
		const promptToolText = extractToolResults(promptRun.result.stdout).join("\n");
		expect(!sysText.includes("<docs>"), "<docs> section is dropped in remote mode (A's pi paths cannot be true on B)", sysText.slice(-500));
		// Windows B reports its own backslash paths (truthful to B); normalize separators
		// for the path assertions so the same checks work on POSIX and Windows targets.
		const norm = (v: string) => v.replace(/\\/g, "/");
		const sysNorm = norm(sysText);
		const e2eNorm = norm(E2E_DIR);
		expect(promptRun.result.code === 0, "pi --print (prompt no-trace) exited 0", `code=${promptRun.result.code} stderr=${promptRun.result.stderr.slice(-800)}`);
		expect(sysNorm.includes(`<cwd>\n${e2eNorm}\n</cwd>`), "<cwd> is the mapped remote cwd", sysText.slice(0, 600));
		expect(!sysNorm.includes(`<cwd>\n${norm(process.cwd())}`), "<cwd> no longer shows A's cwd", sysText.slice(0, 600));
		expect(
			sysNorm.includes("REMOTE_AGENTS_MARKER_XYZ") && sysNorm.includes(`<project_instructions path="${e2eNorm}/AGENTS.md">`),
			"<project_context> carries B's AGENTS.md with B path",
			sysText.slice(-1200),
		);
		expect(
			sysNorm.includes("remote-demo-skill") &&
				sysNorm.includes("REMOTE_SKILL_DESC_XYZ") &&
				sysNorm.includes(`<location>${e2eNorm}/.pi/skills/demo-skill/SKILL.md</location>`),
			"<skills> carries B's skill with B location",
			sysText.slice(-1200),
		);
		// Only meaningful when A and B are different machines: on a localhost B, B's own
		// $HOME/.agents/skills IS A's skill library, and pi's rules say it must be included.
		// On a shared-filesystem pair (A and B are different OSes on one box) the skill
		// NAMES may legitimately match, so the leak signal is A's HOME prefix appearing
		// in a skill <location>, not the name.
		const bHome = norm(shadowHome());
		const aHome = process.env.HOME ?? "";
		if (bHome && bHome !== aHome) {
			expect(!sysNorm.includes(norm(`${aHome}/.agents/skills`)), "A's skills are not leaked into the prompt", sysText.slice(-1200));
		} else {
			console.log("  SKIP  A-skills-leak check (B home == A home — same machine)");
		}
		expect(promptToolText.includes(promptMarker), "tools still execute remotely under the no-trace prompt", promptToolText);
		expect(Boolean(remoteHostname) && promptToolText.includes(remoteHostname), "no-trace run still lands on machine B", `hn=${remoteHostname} toolText=${promptToolText}`);
	} finally {
		rmSync(promptRun.result.agentDir, { recursive: true, force: true });
	}

	console.log(`\nALL PI E2E INTEGRATION TESTS PASSED (${passed} checks)`);
}

main().catch((err) => {
	console.error("PI E2E INTEGRATION TEST FAILED:", err);
	process.exit(1);
});
