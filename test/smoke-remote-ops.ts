/**
 * Standalone smoke test for createRemoteBashOperations — runs without the pi runtime
 * (remote-ops.ts only has type-only imports from pi, which type-stripping erases).
 *
 * Usage: node test/smoke-remote-ops.ts [ssh-target] [port]
 * Defaults to ssh'ing into localhost (needs local sshd). Pass a host (and optional port) to test a
 * real remote — e.g. a throwaway container: `node test/smoke-remote-ops.ts localhost 2222`.
 */
// Import the .ts source directly: this standalone test runs under Node's type-stripping, which does
// not rewrite `.js` specifiers to `.ts` (pi's own extension loader does that at runtime).
import { existsSync } from "node:fs";
import { closeControlMaster, controlMasterSocket, createRemoteBashOperations } from "../src/remote-ops.ts";

const host = process.argv[2] ?? "localhost";
const port = process.argv[3];
// Isolate host-key checking so a stale/changed known_hosts entry can't break the test.
const sshArgs = [
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"StrictHostKeyChecking=no",
	...(port ? ["-p", port] : []),
];

const config = { host, sshArgs };
const ops = createRemoteBashOperations(config);

async function run(label: string, command: string, cwd: string, timeout?: number) {
	let streamed = "";
	process.stdout.write(`\n=== ${label} ===\n$ ${command}   (cwd=${cwd})\n`);
	const t0 = performance.now();
	const result = await ops.exec(command, cwd, {
		onData: (buf) => {
			streamed += buf.toString();
		},
		timeout,
	});
	const wall = ((performance.now() - t0) / 1000).toFixed(2);
	process.stdout.write(`--- streamed ${streamed.length} bytes, exitCode=${result.exitCode}, wall=${wall}s\n`);
	if (streamed.trim()) process.stdout.write(`--- output:\n${streamed}`);
	return result;
}

async function main() {
	// 1. basic echo + which machine (hostname) proves it ran on the target's CPU
	const r1 = await run("basic", "echo REMOTE_EXEC_PROOF && hostname && whoami", "/");
	if (r1.exitCode !== 0) throw new Error(`expected exit 0, got ${r1.exitCode}`);

	// 2. cwd is honored
	const r2 = await run("cwd", "pwd", "/tmp");
	if (!r2 || r2.exitCode !== 0) throw new Error("cwd test failed");

	// 3. non-zero exit propagates
	const r3 = await run("exit-code", "exit 42", "/");
	if (r3.exitCode !== 42) throw new Error(`expected 42, got ${r3.exitCode}`);

	// 4. timeout throws `timeout:<s>`
	try {
		await run("timeout", "sleep 5", "/", 1);
		throw new Error("expected timeout error");
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (!msg.startsWith("timeout:")) throw new Error(`expected timeout: error, got: ${msg}`);
		process.stdout.write(`(timeout correctly threw: ${msg})\n`);
	}

	// 5. abort signal throws `aborted`
	try {
		const ac = new AbortController();
		const p = ops.exec("sleep 5", "/", { onData: () => {}, signal: ac.signal });
		setTimeout(() => ac.abort(), 150);
		await p;
		throw new Error("expected abort error");
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (msg !== "aborted") throw new Error(`expected aborted, got: ${msg}`);
		process.stdout.write("\n=== abort ===\n(abort correctly threw: aborted)\n");
	}

	// 6. ControlMaster socket is created during calls and closeControlMaster() removes it
	const sock = controlMasterSocket(config);
	if (sock) {
		if (!existsSync(sock)) throw new Error(`expected control socket to exist: ${sock}`);
		process.stdout.write(`\n=== control-master ===\nsocket exists: ${sock}\n`);
		await closeControlMaster(config);
		let gone = false;
		for (let i = 0; i < 40; i++) {
			if (!existsSync(sock)) {
				gone = true;
				break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		if (!gone) throw new Error("control socket still exists after closeControlMaster");
		process.stdout.write("(closeControlMaster removed the socket)\n");
	}

	process.stdout.write("\nALL SMOKE TESTS PASSED\n");
}

main().catch((e) => {
	console.error("SMOKE TEST FAILED:", e);
	process.exit(1);
});