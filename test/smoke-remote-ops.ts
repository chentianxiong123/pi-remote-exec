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
import { closeControlMaster, controlMasterSocket, createRemoteBashOperations, powershellProbeScript, runPowerShell } from "../src/remote-ops.ts";

const host = process.argv[2] ?? "localhost";
const port = process.argv[3];
// Isolate host-key checking so a stale/changed known_hosts entry can't break the test.
const sshArgs = [
	"-o",
	"BatchMode=yes",
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"StrictHostKeyChecking=no",
	...(port ? ["-p", port] : []),
];

// Transport override: the adb lane is exercised against a real device with
// PIREMOTE_TEST_TRANSPORT=adb PIREMOTE_TEST_ADB_SERIAL=<serial>.
const adbTransport = process.env.PIREMOTE_TEST_TRANSPORT?.trim() === "adb";
const config = adbTransport
	? { host, transport: "adb" as const, adbSerial: process.env.PIREMOTE_TEST_ADB_SERIAL?.trim() || undefined }
	: { host, sshArgs };
// Target-agnostic remote cwd: /tmp on POSIX remotes, overridable for read-only-root
// targets (adb/Termux devices).
const remoteCwd = process.env.PIREMOTE_TEST_REMOTE_DIR?.trim() || "/tmp";
const ops = createRemoteBashOperations(config);

function expect(cond: boolean, label: string, detail = "") {
	if (cond) {
		process.stdout.write(`  PASS  ${label}\n`);
		return;
	}
	throw new Error(`${label}: ${detail}`);
}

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
	const r2 = await run("cwd", "pwd", remoteCwd);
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

	// 5. abort signal throws `aborted` — and quickly. With ControlMaster, killing the ssh client can
	// leave the stdio pipes held by the mux persistence process, so 'close'-based settling hung until
	// the remote command finished naturally (real-machine Win11 finding: Esc looked dead). Forced
	// termination must settle on 'exit'. The old test didn't measure, so the hang went unnoticed.
	const abortT0 = Date.now();
	try {
		const ac = new AbortController();
		const p = ops.exec("sleep 5", "/", { onData: () => {}, signal: ac.signal });
		setTimeout(() => ac.abort(), 150);
		await p;
		throw new Error("expected abort error");
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (msg !== "aborted") throw new Error(`expected aborted, got: ${msg}`);
		const elapsedMs = Date.now() - abortT0;
		if (elapsedMs > 2500) {
			throw new Error(`abort took ${elapsedMs}ms — forced termination must settle on 'exit', not 'close'`);
		}
		process.stdout.write(`\n=== abort ===\n(abort correctly threw: aborted, in ${elapsedMs}ms)\n`);
	}

	// 5b. env forwarding policy: pi session vars only (+ explicit PI_REMOTE_EXEC_ENV); never A's env
	console.log("\n=== env forwarding policy ===");
	const spawnEnv = {
		...process.env,
		PI_MODEL: "test-model",
		PI_PROVIDER: "prov",
		PI_SESSION_ID: "sess-123",
		PI_SESSION_FILE: "/local/sess/s1.jsonl",
		MY_FWD: "fwd-val",
		MY_SET: "orig",
		SECRET_TOKEN: "topsecret",
		SSH_AUTH_SOCK: "/tmp/agent.sock",
	};
	const envCmd = `printf 'M=%s|P=%s|ID=%s|F=%s|FWD=%s|SET=%s|SEC=%s|SOCK=%s' "$PI_MODEL" "$PI_PROVIDER" "$PI_SESSION_ID" "$PI_SESSION_FILE" "$MY_FWD" "$MY_SET" "$SECRET_TOKEN" "$SSH_AUTH_SOCK"`;
	const capture = async (c: any, envArg?: NodeJS.ProcessEnv) => {
		let out = "";
		const res = await createRemoteBashOperations(c).exec(envCmd, "/", { onData: (b) => (out += b.toString()), env: envArg });
		if (res.exitCode !== 0) throw new Error(`env test exit ${res.exitCode}: ${out}`);
		return out.trim();
	};
	const envCfgA: any = { host, pathMap: [["/local/sess", "/remote/sess"]] as [string, string][] };
	if (adbTransport) {
		envCfgA.transport = "adb";
		if (process.env.PIREMOTE_TEST_ADB_SERIAL?.trim()) envCfgA.adbSerial = process.env.PIREMOTE_TEST_ADB_SERIAL.trim();
	} else {
		envCfgA.sshArgs = sshArgs;
	}
	const outA = await capture(envCfgA, spawnEnv);
	expect(
		outA === "M=test-model|P=prov|ID=sess-123|F=/remote/sess/s1.jsonl|FWD=|SET=|SEC=|SOCK=",
		"pi session vars forwarded (PI_SESSION_FILE mapped); A's env is NOT forwarded",
		outA,
	);
	const envCfgB = { ...envCfgA, envForward: ["MY_FWD"], envSet: { MY_SET: "override" } };
	const outB = await capture(envCfgB, spawnEnv);
	expect(
		outB.includes("FWD=fwd-val") && outB.includes("SET=override") && outB.includes("SEC=|SOCK="),
		"explicit envForward/envSet applied; secrets still blocked",
		outB,
	);
	const envCfgC = { ...envCfgA, piEnv: false };
	const outC = await capture(envCfgC, spawnEnv);
	expect(outC.startsWith("M=|P=|ID=|F=|"), "piEnv:false disables pi session vars", outC);
	const outD = await capture(envCfgA, undefined);
	expect(outD.startsWith("M=|P=|ID=|F=|"), "no spawn env -> nothing injected", outD);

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

	// Windows command-plane wrapper regression (real-machine Win11 finding): on a PowerShell backend an
	// explicit remoteShell routes the command through `powershell/pwsh -EncodedCommand` (base64 UTF-16LE),
	// so the login shell never parses POSIX syntax and exit codes propagate explicitly. Reproducible on
	// localhost: force the PS backend via pwsh + remoteShell=bash — the same code path the real Windows
	// acceptance used for Git Bash ("C:\Program Files\Git\bin\bash.exe" via EncodedCommand).
	if (process.env.PIREMOTE_TEST_BACKEND === "powershell" && process.env.PIREMOTE_TEST_PWSH) {
		console.log("\n=== PS-wrapped command plane (remoteShell via -EncodedCommand) ===");
		const wrapped = createRemoteBashOperations({
			host,
			sshArgs,
			backend: "powershell",
			powershellPath: process.env.PIREMOTE_TEST_PWSH,
			remoteShell: "bash",
			controlMaster: false,
		} as any);
		let wrappedOut = "";
		const wrappedRes = await wrapped.exec("echo WRAPPED_OK && exit 7", undefined, {
			onData: (d: string) => (wrappedOut += d),
		});
		expect(wrappedRes.exitCode === 7, "PS-wrapped shell propagates exit code", `${wrappedRes.exitCode} ${wrappedOut}`);
		expect(
			wrappedOut.includes("WRAPPED_OK") && !wrappedOut.includes("CLIXML"),
			"PS-wrapped shell output is clean (no CLIXML progress noise)",
			JSON.stringify(wrappedOut),
		);

		// Regression: commands with double quotes / $() / semicolons / unicode / multiline must
		// reach bash verbatim. Windows PowerShell 5.1 mangles embedded double quotes when building a
		// native argv (real-machine finding: `echo "double quote test"; ...` swallowed the rest),
		// so the wrapper passes the command via a UTF-8 temp file instead of `-c '<command>'`.
		let quoteOut = "";
		const tricky = [
			`echo "double quote test"; echo "after-semicolon"`,
			`echo "sub=$(echo inner)"`,
			`printf '%s' "a  b"`,
			`echo "unicode 中文 🚀"`,
			`for i in 1 2; do echo "loop-$i"; done`,
		].join("\n");
		const quoteRes = await wrapped.exec(tricky, undefined, { onData: (d: string) => (quoteOut += d) });
		expect(quoteRes.exitCode === 0, "PS-wrapped quotes command exits 0", `${quoteRes.exitCode} ${quoteOut}`);
		expect(
			quoteOut.includes("double quote test") &&
				quoteOut.includes("after-semicolon") &&
				quoteOut.includes("sub=inner") &&
				quoteOut.includes("a  b") &&
				quoteOut.includes("unicode 中文 🚀") &&
				quoteOut.includes("loop-1") &&
				quoteOut.includes("loop-2"),
			"PS-wrapped shell preserves double quotes, $(), semicolons, unicode, multiline",
			JSON.stringify(quoteOut),
		);

		// The Windows capability-probe script (rg detection + Git Bash via standard paths / git var /
		// PATH) must run cleanly on PowerShell — validates syntax/flow without a Windows machine.
		const probeConfig = {
			host,
			sshArgs,
			powershellPath: process.env.PIREMOTE_TEST_PWSH,
			controlMaster: false,
		} as any;
		const probeRes = await runPowerShell(probeConfig, powershellProbeScript(), { timeout: 20 });
		const probeOut = probeRes.stdout.toString("utf8");
		expect(
			probeRes.exitCode === 0 &&
				probeOut.includes("PIREMOTE_PS_OK") &&
				/^rg=(yes|no)\s*$/m.test(probeOut) &&
				/^gitbash=.*$/m.test(probeOut),
			"PowerShell capability probe script runs (PIREMOTE_PS_OK / rg= / gitbash=)",
			`${probeRes.exitCode} ${JSON.stringify(probeOut)}`,
		);
	}

	process.stdout.write("\nALL SMOKE TESTS PASSED\n");
}

main().catch((e) => {
	console.error("SMOKE TEST FAILED:", e);
	process.exit(1);
});