/**
 * End-to-end integration test: a REAL `pi` process (print mode) + this extension + a mock
 * OpenAI-compatible LLM server. The mock model asks pi to call the `bash` tool; the tool call must
 * execute on the remote target (machine B) through the extension, and the proof printed by that
 * command must come back in the session output.
 *
 * Usage: node test/integration-pi-e2e.ts [ssh-target] [port]
 * Defaults to localhost; for a throwaway musl container: `node test/integration-pi-e2e.ts root@localhost 2222`.
 *
 * Requires `pi` on PATH and a reachable SSH target. The "shadow" check at the end verifies the
 * proof is a real remote execution: the command writes a marker file on B which we inspect with ssh.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const host = process.argv[2] ?? "localhost";
const port = process.argv[3] ?? "22";
const sshArgs = [
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"StrictHostKeyChecking=no",
	...(port === "22" ? [] : ["-p", port]),
].join(" ");

const MARKER = `PIREMOTE_E2E_${Date.now()}`;
const E2E_DIR = "/tmp/pi-e2e-work";

/** Mock OpenAI chat-completions server: first turn = bash tool call, second turn = final text. */
function startMockLlm() {
	const requests: any[] = [];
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
			const msgs: any[] = Array.isArray(parsed.messages) ? parsed.messages : [];
			const toolMsgs = msgs.filter((m) => m.role === "tool");
			const wantsStream = parsed.stream !== false;

			if (toolMsgs.length < 3) {
				// Multi-turn tool sequence through the real pi runtime:
				//  1) bash (remote command proof)  2) write  3) read
				const step = toolMsgs.length;
				const call =
					step === 0
						? {
								name: "bash",
								args: {
									command: `echo ${MARKER} && hostname && uname -s && echo file-from-remote > ${E2E_DIR}/marker.txt`,
								},
							}
						: step === 1
							? { name: "write", args: { path: "e2e-written.txt", content: "REAL_PI_WRITE_OK\n" } }
							: { name: "read", args: { path: "e2e-written.txt" } };
				const toolCall = {
					id: `call_e2e_${step + 1}`,
					type: "function",
					function: { name: call.name, arguments: JSON.stringify(call.args) },
				};
				if (wantsStream) {
					res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
					const chunk = (delta: any, finish: string | null = null) =>
						res.write(
							`data: ${JSON.stringify({
								id: "e2e-1",
								object: "chat.completion.chunk",
								created: 0,
								model: parsed.model ?? "mock-model",
								choices: [{ index: 0, delta, finish_reason: finish }],
							})}\n\n`,
						);
					chunk({ role: "assistant", tool_calls: [{ index: 0, ...toolCall }] });
					chunk({}, "tool_calls");
					res.write("data: [DONE]\n\n");
					res.end();
				} else {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							id: "e2e-1",
							object: "chat.completion",
							created: 0,
							model: parsed.model ?? "mock-model",
							choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
							usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
						}),
					);
				}
				return;
			}

			// Final turn: summarize the accumulated tool outputs as the final answer.
			const toolText = toolMsgs
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join(" | ");
			const answer = `E2E_DONE tool_output=${toolText.replace(/\s+/g, " ").slice(0, 400)}`;
			if (wantsStream) {
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const chunk = (delta: any, finish: string | null = null) =>
					res.write(
						`data: ${JSON.stringify({
							id: "e2e-2",
							object: "chat.completion.chunk",
							created: 0,
							model: parsed.model ?? "mock-model",
							choices: [{ index: 0, delta, finish_reason: finish }],
						})}\n\n`,
					);
				chunk({ role: "assistant", content: answer });
				chunk({}, "stop");
				res.write("data: [DONE]\n\n");
				res.end();
			} else {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: "e2e-2",
						object: "chat.completion",
						created: 0,
						model: parsed.model ?? "mock-model",
						choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
				);
			}
		});
	});
	return new Promise<{ port: number; close: () => void; requests: any[] }>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address() as any;
			resolve({ port: addr.port, close: () => server.close(), requests });
		});
	});
}

async function main() {
	const llm = await startMockLlm();
	const agentDir = mkdtempSync(join(tmpdir(), "pire-e2e-agent-"));
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify(
			{
				providers: {
					mock: {
						baseUrl: `http://127.0.0.1:${llm.port}/v1`,
						api: "openai-completions",
						apiKey: "mock-key",
						models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
					},
				},
			},
			null,
			2,
		),
	);

	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: agentDir,
		PI_REMOTE_EXEC_HOST: host,
		PI_REMOTE_EXEC_SSH_ARGS: sshArgs,
		PI_REMOTE_EXEC_PATH_MAP: `${process.cwd()}=${E2E_DIR}`,
		PI_REMOTE_EXEC_SHELL: "login", // exercise the login-shell (busybox ash) path
	};

	// The session cwd (repo root) is mapped to E2E_DIR on B; make sure it exists before pi runs.
	spawnSync("ssh", [...sshArgs.split(/\s+/), host, `mkdir -p ${E2E_DIR}`], { encoding: "utf8" });

	console.log(`\n=== running real pi --print with mock LLM (remote=${host} port=${port}) ===`);
	const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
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
				"json",
				"--print",
				"--no-session",
				"--no-context-files",
				"--no-skills",
				"--no-prompt-templates",
				"--no-mcp",
				"--thinking",
				"off",
				"Run the bash command to verify remote execution.",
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
			resolve({ code, stdout, stderr });
		});
	});

	llm.close();
	let passed = 0;
	const expect = (cond: boolean, label: string, detail = "") => {
		if (cond) {
			passed++;
			console.log(`  PASS  ${label}`);
		} else {
			console.error(`  FAIL  ${label}${detail ? `: ${detail}` : ""}`);
			process.exit(1);
		}
	};

	const all = result.stdout + "\n" + result.stderr;
	// Extract the actual toolResult text from the JSON event stream (not the echoed command).
	const toolResultTexts: string[] = [];
	const visit = (node: any) => {
		if (!node || typeof node !== "object") return;
		if (node.role === "toolResult") {
			for (const c of node.content ?? []) if (c?.type === "text") toolResultTexts.push(String(c.text ?? ""));
		}
		for (const v of Object.values(node)) visit(v);
	};
	for (const line of result.stdout.split("\n")) {
		if (!line.trim().startsWith("{")) continue;
		try {
			visit(JSON.parse(line));
		} catch {
			// ignore non-JSON lines
		}
	}
	const toolText = toolResultTexts.join("\n");
	expect(llm.requests.length >= 2, "mock LLM received tool turn + final turn", `requests=${llm.requests.length}`);
	expect(result.code === 0, "pi --print exited 0", `code=${result.code} stderr=${result.stderr.slice(-800)}`);
	expect(toolText.includes(MARKER), "tool result contains remote command marker", toolText);
	expect(toolText.includes("Successfully wrote to e2e-written.txt"), "registered write tool executed remotely via real pi", toolText);
	expect(toolText.includes("REAL_PI_WRITE_OK"), "registered read tool read it back remotely via real pi", toolText);
	expect(all.includes("E2E_DONE"), "final assistant answer rendered", all.slice(-500));

	// Shadow check: the command really ran on B — inspect the remote file via ssh, and compare hostname.
	const remoteHostname = spawnSync(
		"ssh",
		[...sshArgs.split(/\s+/), host, "cat /etc/hostname 2>/dev/null || hostname"],
		{ encoding: "utf8" },
	);
	const hn = (remoteHostname.stdout || "").trim();
	expect(Boolean(hn) && toolText.includes(hn), "tool result contains machine B hostname", `hn=${hn} toolText=${toolText}`);
	const markerFile = spawnSync("ssh", [...sshArgs.split(/\s+/), host, `cat ${E2E_DIR}/marker.txt`], { encoding: "utf8" });
	expect((markerFile.stdout || "").trim() === "file-from-remote", "marker file written on B (shadow check via ssh)", markerFile.stdout);
	const writtenFile = spawnSync("ssh", [...sshArgs.split(/\s+/), host, `cat ${E2E_DIR}/e2e-written.txt`], { encoding: "utf8" });
	expect((writtenFile.stdout || "").trim() === "REAL_PI_WRITE_OK", "pi's write tool created the file on B (shadow check via ssh)", writtenFile.stdout);

	console.log(`\nALL PI E2E INTEGRATION TESTS PASSED (${passed} checks)`);
}

main().catch((err) => {
	console.error("PI E2E INTEGRATION TEST FAILED:", err);
	process.exit(1);
});
