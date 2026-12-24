/**
 * Read-only smoke test against any SSH host (POSIX / Android / Termux / Windows) — never writes to
 * the target.
 *
 * Usage: node test/smoke-readonly.ts [ssh-target] [port]
 * Defaults to localhost. Examples:
 *   node test/smoke-readonly.ts root@localhost 2222       # alpine container
 *   node test/smoke-readonly.ts redmi-phone               # Termux phone
 *   node test/smoke-readonly.ts meilan-phone1             # Android Debian userland
 *   node test/smoke-readonly.ts win11                     # Windows (PowerShell backend)
 *   PIREMOTE_TEST_BACKEND=powershell PIREMOTE_TEST_PWSH=/tmp/pwsh-portable/pwsh \
 *     node test/smoke-readonly.ts                         # exercise the PowerShell lane locally
 *
 * Exercises the extension's real operations in read-only mode:
 *  - capability probe + backend/shell resolution;
 *  - bash command plane (quotes, $(), spaces, unicode, multiline, stderr, exit code, PI_* env)
 *    — skipped on a Windows target that has no POSIX shell;
 *  - read / ls / find (exists, readdir, glob, ENOENT/EISDIR) — all read-only.
 */
import {
	probeCapabilities,
	resolveBackend,
	resolveRemoteShell,
	createRemoteBashOperations,
	type RemoteExecConfig,
} from "../src/remote-ops.ts";
import {
	createRemoteReadOperations,
	createRemoteLsOperations,
	createRemoteFindOperations,
} from "../src/remote-file-ops.ts";

const host = process.argv[2] ?? "localhost";
const port = process.argv[3];
const sshArgs = [
	"-o",
	"BatchMode=yes",
	"-o",
	"ConnectTimeout=8",
	"-o",
	"StrictHostKeyChecking=no",
	"-o",
	"UserKnownHostsFile=/dev/null",
	...(port ? ["-p", port] : []),
];
// Transport override: the adb lane is exercised against a real device with
// PIREMOTE_TEST_TRANSPORT=adb PIREMOTE_TEST_ADB_SERIAL=<serial>.
const adbTransport = process.env.PIREMOTE_TEST_TRANSPORT?.trim() === "adb";
const config: RemoteExecConfig = {
	host,
	...(adbTransport ? { transport: "adb" as const } : {}),
	...(adbTransport && process.env.PIREMOTE_TEST_ADB_SERIAL?.trim()
		? { adbSerial: process.env.PIREMOTE_TEST_ADB_SERIAL.trim() }
		: {}),
	sshArgs,
	// Optional overrides for exercising the PowerShell backend against a local pwsh:
	//   PIREMOTE_TEST_BACKEND=powershell PIREMOTE_TEST_PWSH=/tmp/pwsh-portable/pwsh
	backend: (process.env.PIREMOTE_TEST_BACKEND as RemoteExecConfig["backend"]) || undefined,
	powershellPath: process.env.PIREMOTE_TEST_PWSH || undefined,
};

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

console.log(`=== read-only probe: ${host}${port ? ":" + port : ""} ===`);
const caps = await probeCapabilities(config);
console.log("caps:", JSON.stringify(caps));
const backend = await resolveBackend(config);
const shell = await resolveRemoteShell(config);
console.log(`backend=${backend} shell=${shell ?? "(login shell)"}`);
expect(["Linux", "Darwin", "Windows"].includes(caps.os), "probe identifies known OS", JSON.stringify(caps));
expect(backend === "posix" || backend === "powershell", "resolveBackend resolves", backend);

// Target-appropriate read-only probe paths.
const isWindows = caps.os === "Windows";
const probeFile = isWindows ? "C:/Windows/System32/drivers/etc/hosts" : "/etc/hosts";
const probeDir = isWindows ? "C:/Windows/System32/drivers/etc" : "/etc";

// --- bash command plane (read-only commands only) ---
const bashPlaneUsable = !(isWindows && !shell);
if (!bashPlaneUsable) {
	console.log("\n=== bash command plane: SKIP (Windows target without a POSIX shell) ===");
} else {
	const bash = createRemoteBashOperations(config);
	const runBash = async (cmd: string, env?: NodeJS.ProcessEnv) => {
		let out = "";
		const res = await bash.exec(cmd, undefined, {
			onData: (d: string) => (out += d),
			...(env ? { env } : {}),
		});
		return { out, code: res.exitCode };
	};

	console.log("\n=== bash command plane (read-only) ===");
	{
		const r = await runBash(`echo "double quote test"; echo "after-semicolon"`);
		expect(r.out.includes("double quote test") && r.out.includes("after-semicolon"), "double quotes + semicolon preserved", JSON.stringify(r.out));
	}
	{
		const r = await runBash(`echo "sub=$(echo inner)"`);
		expect(r.out.includes("sub=inner"), "command substitution $() works", JSON.stringify(r.out));
	}
	{
		const r = await runBash(`printf '%s' "a  b"`);
		expect(r.out === "a  b", "multiple spaces preserved", JSON.stringify(r.out));
	}
	{
		const r = await runBash(`echo "unicode 中文 🚀"`);
		expect(r.out.includes("unicode 中文 🚀"), "unicode round-trip", JSON.stringify(r.out));
	}
	{
		const r = await runBash(`for i in 1 2; do echo "loop-$i"; done`);
		expect(r.out.includes("loop-1") && r.out.includes("loop-2"), "multiline loop", JSON.stringify(r.out));
	}
	{
		const r = await runBash(`echo SEP; echo ERR >&2; echo DONE`);
		expect(r.out.includes("SEP") && r.out.includes("ERR") && r.out.includes("DONE"), "stderr captured alongside stdout", JSON.stringify(r.out));
	}
	{
		const r = await runBash(`exit 42`);
		expect(r.code === 42, "exit code propagates", String(r.code));
	}
	{
		const r = await runBash(`printf 'M=%s|ID=%s' "$PI_MODEL" "$PI_SESSION_ID"`, {
			...process.env,
			PI_MODEL: "probe-model",
			PI_SESSION_ID: "sess-ro",
		});
		expect(r.out === "M=probe-model|ID=sess-ro", "pi session env forwarded", JSON.stringify(r.out));
	}
}

// --- read ops (read-only) ---
console.log("\n=== read ops (read-only) ===");
const readOps = createRemoteReadOperations(config);
{
	const buf = await readOps.readFile(probeFile);
	const text = buf.toString("utf8");
	expect(text.length > 0, `read ${probeFile} returns content`, text.slice(0, 80));
}
{
	await readOps.access(probeFile);
	expect(true, `access ${probeFile}`);
}
{
	let code: unknown;
	try {
		await readOps.readFile("/no-such-readonly-probe-xyz");
	} catch (e) {
		code = (e as NodeJS.ErrnoException).code;
	}
	expect(code === "ENOENT", "missing file throws ENOENT code", String(code));
}
{
	let code: unknown;
	try {
		await readOps.readFile(probeDir);
	} catch (e) {
		code = (e as NodeJS.ErrnoException).code;
	}
	expect(code === "EISDIR", "reading a directory throws EISDIR code", String(code));
}

// --- ls ops (read-only) ---
console.log("\n=== ls ops (read-only) ===");
const lsOps = createRemoteLsOperations(config);
expect((await lsOps.exists(probeFile)) === true, "ls exists existing file");
expect((await lsOps.exists("/no-such-readonly-probe-xyz")) === false, "ls exists missing → false");
expect((await lsOps.stat(probeDir)).isDirectory() === true, `ls stat ${probeDir} is directory`);
{
	const names = await lsOps.readdir(probeDir);
	expect(names.length > 0, `ls readdir ${probeDir} returns entries`, names.slice(0, 6).join(","));
}
{
	let code: unknown;
	try {
		await lsOps.readdir("/no-such-readonly-probe-xyz");
	} catch (e) {
		code = (e as NodeJS.ErrnoException).code;
	}
	expect(code === "ENOENT", "readdir missing dir throws ENOENT code", String(code));
}

// --- find ops (bounded dirs only; never a whole-disk scan) ---
console.log("\n=== find ops (read-only, bounded dirs) ===");
const findOps = createRemoteFindOperations(config);
expect((await findOps.exists(probeFile)) === true, "find exists existing file");
{
	const res = await findOps.glob("*.conf", probeDir, { ignore: [], limit: 5 } as any);
	expect(Array.isArray(res), `find glob *.conf in ${probeDir} (limit 5)`, JSON.stringify(res));
}
{
	const res = await findOps.glob("**/*.conf", probeDir, { ignore: [], limit: 5 } as any);
	expect(Array.isArray(res), `find recursive glob **/*.conf bounded to ${probeDir}`, JSON.stringify(res));
}

console.log(`\nALL READ-ONLY SMOKE TESTS PASSED (${passed} checks)`);
