/**
 * Extension entry-point tests against a fake pi API:
 *  - zero-awareness: registered tool metadata (schema/description/promptSnippet/guidelines/renderers)
 *    is byte-identical to pi's own local factory output;
 *  - activation: env/flag auto-start, `/remote-exec status|on|off` runtime toggling (off restores
 *    local tools, on re-registers remote tools), inert by default when nothing is configured;
 *  - end-to-end execution through the registered tools (remote + local restore).
 *
 * Usage: node test/smoke-extension.ts [ssh-target] [port]
 */
import { spawnSync } from "node:child_process";
import { resolveSshProgram } from "../src/remote-ops.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";

const host = process.argv[2] ?? "localhost";
const port = process.argv[3];
const sshArgs = [
	"-o",
	"BatchMode=yes",
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"StrictHostKeyChecking=no",
	...(port ? ["-p", port] : []),
].join(" ");

process.env.PI_REMOTE_EXEC_HOST = host;
// Transport override: the adb lane is exercised against a real device with
// PIREMOTE_TEST_TRANSPORT=adb PIREMOTE_TEST_ADB_SERIAL=<serial>.
const adbTransport = process.env.PIREMOTE_TEST_TRANSPORT?.trim() === "adb";
if (adbTransport) {
	process.env.PI_REMOTE_EXEC_TRANSPORT = "adb";
	delete process.env.PI_REMOTE_EXEC_SSH_ARGS;
	if (process.env.PIREMOTE_TEST_ADB_SERIAL?.trim())
		process.env.PI_REMOTE_EXEC_ADB_SERIAL = process.env.PIREMOTE_TEST_ADB_SERIAL.trim();
} else {
	process.env.PI_REMOTE_EXEC_SSH_ARGS = sshArgs;
}
// Target-agnostic remote scratch dir (read-only-root targets like Termux/adb
// devices override it with PIREMOTE_TEST_REMOTE_DIR).
const remoteExtWork = process.env.PIREMOTE_TEST_REMOTE_DIR?.trim() || "/tmp/ext-work";
process.env.PI_REMOTE_EXEC_PATH_MAP = `/ext-work=${remoteExtWork}`;
// Isolate the per-host config file: point the extension's own dir at an empty temp dir so a real
// ~/.pi/pi-remote-exec/config.json on the test machine can't influence results.
const extHome = mkdtempSync(join(tmpdir(), "pire-ext-home-"));
process.env.PI_REMOTE_EXEC_HOME = extHome;
if (process.env.PIREMOTE_TEST_BACKEND) process.env.PI_REMOTE_EXEC_BACKEND = process.env.PIREMOTE_TEST_BACKEND;
if (process.env.PIREMOTE_TEST_PWSH) process.env.PI_REMOTE_EXEC_POWERSHELL = process.env.PIREMOTE_TEST_PWSH;

type Registered = { definition: any };

function makeFakePi(flags: Record<string, unknown> = {}) {
	const registered = new Map<string, Registered>();
	const events: string[] = [];
	const handlers = new Map<string, any>();
	const commands = new Map<string, any>();
	const declaredFlags = new Map<string, any>();
	const flagValues = new Map<string, any>(Object.entries(flags));
	const pi = {
		registerTool(tool: any) {
			// pi's registerTool stores the ToolDefinition object (definition === tool).
			registered.set(tool.name, { definition: tool });
		},
		on(event: string, handler: any) {
			events.push(event);
			handlers.set(event, handler);
		},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
		registerFlag(name: string, options: any) {
			declaredFlags.set(name, options);
			if (!flagValues.has(name)) flagValues.set(name, options.default);
		},
		getFlag(name: string) {
			return flagValues.get(name);
		},
		// Minimal MCP stubs: real pi always provides these; the fake must too, otherwise activating
		// against a host whose mcp.json has non-conflicting servers reports registerMcpServer errors.
		registerMcpServer() {},
		unregisterMcpServer() {},
		getMcpServers() {
			return [];
		},
	} as any;
	return { pi, registered, events, handlers, commands, declaredFlags };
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

const cwd = "/ext-work";
const locals: Record<string, any> = {
	bash: createBashToolDefinition(cwd),
	read: createReadToolDefinition(cwd),
	write: createWriteToolDefinition(cwd),
	edit: createEditToolDefinition(cwd),
	ls: createLsToolDefinition(cwd),
	find: createFindToolDefinition(cwd),
	grep: createGrepToolDefinition(cwd),
};
const toolNames = ["bash", "read", "write", "edit", "ls", "find", "grep"] as const;

const notifications: { msg: string; level: string }[] = [];
const fakeCtx = {
	cwd,
	ui: { notify: (msg: string, level: string) => notifications.push({ msg, level }) },
} as any;
const lastMsg = () => notifications[notifications.length - 1]?.msg ?? "";

// ---------------------------------------------------------------------------------------------
// 1. env-configured startup: registers remote tools via session_start
// ---------------------------------------------------------------------------------------------
const main = makeFakePi();
extension(main.pi);
expect(main.commands.has("remote-exec"), "command /remote-exec registered");
expect(main.declaredFlags.has("remote-exec"), "flag --remote-exec registered");
expect(main.events.includes("session_start") && main.events.includes("session_shutdown"), "lifecycle handlers registered");

// Inert until session_start runs (activation happens there).
expect(main.registered.size === 0, "no tools registered before session_start");
await main.handlers.get("session_start")({}, fakeCtx);

console.log("=== registered names & metadata parity ===");
for (const name of toolNames) {
	const def = main.registered.get(name)?.definition;
	expect(Boolean(def), `${name} registered`);
	const local = locals[name];
	for (const field of ["name", "label", "description", "promptSnippet", "promptGuidelines"]) {
		expect(
			JSON.stringify(def[field]) === JSON.stringify(local[field]),
			`${name}.${field} identical to built-in`,
			`${JSON.stringify(def[field])} !== ${JSON.stringify(local[field])}`,
		);
	}
	expect(
		JSON.stringify(def.parameters) === JSON.stringify(local.parameters),
		`${name}.parameters schema identical`,
	);
	expect(typeof def.renderCall === "function" && typeof def.renderResult === "function", `${name} renderers present`);
}
for (const name of ["ls", "find", "grep"]) {
	expect(
		main.registered.get(name)!.definition.defaultActive === false,
		`${name} defaultActive=false so the agent's visible toolset is unchanged`,
	);
}

console.log("=== session_start capability report ===");
const infoMsg = notifications.find((n) => n.msg.includes("bash/read/write/edit/ls/find/grep →"))?.msg ?? "";
const expectedBackend = process.env.PI_REMOTE_EXEC_BACKEND ?? null;
expect(
	infoMsg.includes(`→ ${host}`) &&
		/os=(Linux|Darwin|Windows)/.test(infoMsg) &&
		(expectedBackend ? infoMsg.includes(`backend=${expectedBackend}`) : /backend=(posix|powershell)/.test(infoMsg)),
	"session_start reports host/os/backend",
	JSON.stringify(notifications),
);
const noRg = infoMsg.includes("no-rg]");
expect(infoMsg.includes(noRg ? "no-rg]" : " rg]"), "session_start reports rg availability", infoMsg);
expect(
	noRg
		? notifications.some((n) => n.msg.includes("ripgrep (rg) not found"))
		: !notifications.some((n) => n.msg.includes("ripgrep (rg) not found")),
	"rg warning matches rg availability of the target",
	JSON.stringify(notifications),
);

console.log("=== end-to-end through the registered remote tools ===");
const writeDef = () => main.registered.get("write")!.definition;
const readDef = () => main.registered.get("read")!.definition;
const w = await writeDef().execute("e1", { path: "ext.txt", content: "via registered tool\n" }, undefined, undefined, fakeCtx);
expect(JSON.stringify(w).includes("Successfully wrote to ext.txt"), "registered write executes remotely", JSON.stringify(w));
const r = await readDef().execute("e2", { path: "ext.txt" }, undefined, undefined, fakeCtx);
const textOf = (res: any) => res?.content?.map((b: any) => (b.type === "text" ? b.text : "")).join("") ?? "";
expect(textOf(r).includes("via registered tool"), "registered read executes remotely", textOf(r));

// ---------------------------------------------------------------------------------------------
// 2. runtime toggle: /remote-exec off -> local tools; /remote-exec on <host> -> remote again
// ---------------------------------------------------------------------------------------------
console.log("=== /remote-exec off restores local tools ===");
const runCommand = (args: string) => main.commands.get("remote-exec").handler(args, fakeCtx);
await runCommand("off");
expect(lastMsg().includes("OFF — tools are local again"), "off reports local restore", lastMsg());
expect(main.registered.size === 7, "all seven definitions remain registered after off");
const localDir = mkdtempSync(join(tmpdir(), "pire-local-"));
try {
	const localCtx = { cwd: localDir, ui: fakeCtx.ui } as any;
	const lw = await writeDef().execute("l1", { path: "local.txt", content: "written locally\n" }, undefined, undefined, localCtx);
	expect(JSON.stringify(lw).includes("Successfully wrote to local.txt"), "off: write reports success", JSON.stringify(lw));
	expect(readFileSync(join(localDir, "local.txt"), "utf8") === "written locally\n", "off: write really hit the local filesystem");
	expect(!existsSync(join(cwd, "local.txt")), "off: nothing written under the mapped remote path");
	const lr = await readDef().execute("l2", { path: "local.txt" }, undefined, undefined, localCtx);
	expect(textOf(lr).includes("written locally"), "off: read reads the local file", textOf(lr));
} finally {
	rmSync(localDir, { recursive: true, force: true });
}
notifications.length = 0;
await runCommand("status");
expect(lastMsg().includes("OFF — tools are local"), "status reports OFF", lastMsg());

console.log("=== /remote-exec on <host> re-enables remote at runtime ===");
notifications.length = 0;
await runCommand(`on ${host}`);
const onMsg = notifications.find((n) => n.msg.includes("bash/read/write/edit/ls/find/grep →"))?.msg ?? "";
expect(onMsg.includes(`→ ${host}`), "on reports the new remote host", JSON.stringify(notifications));
const rw = await writeDef().execute("r1", { path: "ext.txt", content: "remote again\n" }, undefined, undefined, fakeCtx);
expect(JSON.stringify(rw).includes("Successfully wrote to ext.txt"), "on: write succeeds", JSON.stringify(rw));
const rr = await readDef().execute("r2", { path: "ext.txt" }, undefined, undefined, fakeCtx);
expect(textOf(rr).includes("remote again"), "on: read returns remote content", textOf(rr));
expect(!existsSync(join(cwd, "ext.txt")), "on: file is not on the local filesystem");

console.log("=== re-activating a target while active (switch cleanup path) ===");
notifications.length = 0;
await runCommand(`on ${host}`);
const swMsg = notifications.find((n) => n.msg.includes("bash/read/write/edit/ls/find/grep →"))?.msg ?? "";
expect(swMsg.includes(`→ ${host}`), "re-activating while active reports the target", JSON.stringify(notifications));
expect(!notifications.some((n) => n.level === "error"), "re-activating while active emits no error", JSON.stringify(notifications));
const sw = await writeDef().execute("sw1", { path: "ext2.txt", content: "switch ok\n" }, undefined, undefined, fakeCtx);
expect(JSON.stringify(sw).includes("Successfully wrote to ext2.txt"), "after re-activation write still lands remotely", JSON.stringify(sw));

// ---------------------------------------------------------------------------------------------
// 3. inert by default: no env host, no flag -> nothing registered, silent
// ---------------------------------------------------------------------------------------------
console.log("=== inert by default (no env, no flag) ===");
const savedEnv = {
	host: process.env.PI_REMOTE_EXEC_HOST,
	args: process.env.PI_REMOTE_EXEC_SSH_ARGS,
	map: process.env.PI_REMOTE_EXEC_PATH_MAP,
	shell: process.env.PI_REMOTE_EXEC_SHELL,
	backend: process.env.PI_REMOTE_EXEC_BACKEND,
	pwsh: process.env.PI_REMOTE_EXEC_POWERSHELL,
};
delete process.env.PI_REMOTE_EXEC_HOST;
delete process.env.PI_REMOTE_EXEC_SSH_ARGS;
delete process.env.PI_REMOTE_EXEC_PATH_MAP;
delete process.env.PI_REMOTE_EXEC_SHELL;
delete process.env.PI_REMOTE_EXEC_BACKEND;
delete process.env.PI_REMOTE_EXEC_POWERSHELL;
try {
	const inert = makeFakePi();
	extension(inert.pi);
	const inertNotes: any[] = [];
	await inert.handlers.get("session_start")(
		{},
		{ cwd, ui: { notify: (msg: string, level: string) => inertNotes.push({ msg, level }) } } as any,
	);
	expect(inert.registered.size === 0, "inert: no tools registered by default");
	expect(inertNotes.length === 0, "inert: no notifications by default", JSON.stringify(inertNotes));
	expect(inert.commands.has("remote-exec"), "inert: /remote-exec command still available");
	const noHost = { cwd, ui: { notify: (msg: string, level: string) => inertNotes.push({ msg, level }) } } as any;
	await inert.commands.get("remote-exec").handler("on", noHost);
	expect(
		inertNotes.some((n) => n.msg.includes("Usage: /remote-exec") && n.msg.includes("on <user@host>")),
		"on without host shows usage",
		JSON.stringify(inertNotes),
	);
	expect(inert.registered.size === 0, "on without host registers nothing");
} finally {
	if (savedEnv.host !== undefined) process.env.PI_REMOTE_EXEC_HOST = savedEnv.host;
	if (savedEnv.args !== undefined) process.env.PI_REMOTE_EXEC_SSH_ARGS = savedEnv.args;
	if (savedEnv.map !== undefined) process.env.PI_REMOTE_EXEC_PATH_MAP = savedEnv.map;
	if (savedEnv.shell !== undefined) process.env.PI_REMOTE_EXEC_SHELL = savedEnv.shell;
	if (savedEnv.backend !== undefined) process.env.PI_REMOTE_EXEC_BACKEND = savedEnv.backend;
	if (savedEnv.pwsh !== undefined) process.env.PI_REMOTE_EXEC_POWERSHELL = savedEnv.pwsh;
}

// ---------------------------------------------------------------------------------------------
// 4. `--remote-exec <host>` flag activates at session_start; env (without HOST) supplies the rest
// ---------------------------------------------------------------------------------------------
console.log("=== --remote-exec flag activation (env has no host) ===");
const savedHost = process.env.PI_REMOTE_EXEC_HOST;
delete process.env.PI_REMOTE_EXEC_HOST;
try {
	const flagged = makeFakePi({ "remote-exec": host });
	extension(flagged.pi);
	const flagNotes: any[] = [];
	await flagged.handlers.get("session_start")(
		{},
		{ cwd, ui: { notify: (msg: string, level: string) => flagNotes.push({ msg, level }) } } as any,
	);
	expect(flagged.registered.size === 7, "flag: all seven tools registered", `size=${flagged.registered.size}`);
	expect(
		flagNotes.some((n) => n.msg.includes(`→ ${host}`)),
		"flag: report names the flag host",
		JSON.stringify(flagNotes),
	);
	// Env options (SSH_ARGS/PATH_MAP) must still apply when the host came from the flag.
	const fw = await flagged.registered
		.get("write")!
		.definition.execute("f1", { path: "flag.txt", content: "flag-mode remote\n" }, undefined, undefined, fakeCtx);
	expect(JSON.stringify(fw).includes("Successfully wrote to flag.txt"), "flag: write works via env SSH_ARGS + PATH_MAP", JSON.stringify(fw));
	const fr = await flagged.registered.get("read")!.definition.execute("f2", { path: "flag.txt" }, undefined, undefined, fakeCtx);
	expect(textOf(fr).includes("flag-mode remote"), "flag: read confirms remote write", textOf(fr));
} finally {
	if (savedHost !== undefined) process.env.PI_REMOTE_EXEC_HOST = savedHost;
}

// ---------------------------------------------------------------------------------------------
// 5. target manager: /remote-exec ls + setup + bare-alias activation
// ---------------------------------------------------------------------------------------------
console.log("\n=== target manager: ls / setup / bare alias ===");
{
	const savedSshCfg = process.env.PI_REMOTE_EXEC_SSH_CONFIG;
	const savedHome = process.env.PI_REMOTE_EXEC_HOME;
	const sshFixture = join(mkdtempSync(join(tmpdir(), "pire-sshh-")), "config");
	const homeDir = mkdtempSync(join(tmpdir(), "pire-home-"));
	writeFileSync(sshFixture, "Host pilotest\n  HostName localhost\nHost another-box\n");
	process.env.PI_REMOTE_EXEC_SSH_CONFIG = sshFixture;
	process.env.PI_REMOTE_EXEC_HOME = homeDir;
	try {
		// ls: fixture aliases listed with reach info, none profiled yet.
		notifications.length = 0;
		await runCommand("ls");
		const lsOut = lastMsg();
		expect(lsOut.includes("pilotest") && lsOut.includes("another-box"), "ls lists ssh config aliases", lsOut);
		expect(lsOut.includes("· pilotest") && lsOut.includes("no profile"), "ls marks alias without profile", lsOut);
		expect(lsOut.includes("localhost"), "ls shows reach (HostName) parsed from ssh config", lsOut);

		// setup key=value: writes a profile under PI_REMOTE_EXEC_HOME.
		notifications.length = 0;
		await runCommand("setup pilotest remoteCwd=C:/pire-work");
		expect(lastMsg().includes("saved") && lastMsg().includes("for pilotest"), "setup reports save", lastMsg());
		expect(existsSync(join(homeDir, "config.json")), "setup wrote config.json under PI_REMOTE_EXEC_HOME");

		// ls again: pilotest now ✓ with its remoteCwd.
		notifications.length = 0;
		await runCommand("ls");
		const lsOut2 = lastMsg();
		expect(lsOut2.includes("✓ pilotest") && lsOut2.includes("cwd=C:/pire-work"), "ls shows profile with remoteCwd", lsOut2);

		// setup key=value: explicit backend (the "win11 → powershell" case), merged with remoteCwd.
		notifications.length = 0;
		await runCommand("setup pilotest backend=powershell");
		expect(lastMsg().includes("backend=powershell"), "setup key=value reports save", lastMsg());
		notifications.length = 0;
		await runCommand("ls");
		const lsOut3 = lastMsg();
		expect(lsOut3.includes("backend=powershell(explicit)"), "ls shows explicit backend", lsOut3);
		expect(lsOut3.includes("cwd=C:/pire-work"), "ls keeps remoteCwd after backend merge", lsOut3);

		// setup transport=adb: profile records the transport lane + serial.
		notifications.length = 0;
		await runCommand("setup pilotest transport=adb adbSerial=192.168.31.124:5555");
		expect(lastMsg().includes("transport=adb"), "setup transport=adb reports save", lastMsg());
		notifications.length = 0;
		await runCommand("ls");
		const lsOutAdb = lastMsg();
		expect(lsOutAdb.includes("transport=adb"), "ls shows adb transport", lsOutAdb);
		expect(lsOutAdb.includes("serial=192.168.31.124:5555"), "ls shows adb serial", lsOutAdb);
		// setup rejects a bad transport value.
		notifications.length = 0;
		await runCommand("setup pilotest transport=carrier-pigeon");
		expect(lastMsg().includes("transport must be"), "setup rejects bad transport", lastMsg());

		// setup rejects unknown keys / bad values.
		notifications.length = 0;
		await runCommand("setup pilotest bogus=1");
		expect(lastMsg().includes("unknown key"), "setup rejects unknown key", lastMsg());
		notifications.length = 0;
		await runCommand("setup pilotest backend=cmd");
		expect(lastMsg().includes("backend must be"), "setup rejects bad backend value", lastMsg());
		expect(lsOut2.includes("· another-box"), "other alias still unprofiled", lsOut2);

		// Bare alias: `/remote-exec <host>` behaves like `on <host>` (host is a valid ssh target).
		notifications.length = 0;
		await runCommand(host);
		const bareMsg = notifications.find((n) => n.msg.includes("bash/read/write/edit/ls/find/grep →"))?.msg ?? "";
		expect(bareMsg.includes(`→ ${host}`), "bare alias activates (report names host)", JSON.stringify(notifications).slice(0, 300));
		await runCommand("off");
		expect(lastMsg().includes("OFF — tools are local again"), "off after bare alias", lastMsg());
	} finally {
		if (savedSshCfg === undefined) delete process.env.PI_REMOTE_EXEC_SSH_CONFIG;
		else process.env.PI_REMOTE_EXEC_SSH_CONFIG = savedSshCfg;
		if (savedHome === undefined) delete process.env.PI_REMOTE_EXEC_HOME;
		else process.env.PI_REMOTE_EXEC_HOME = savedHome;
		rmSync(sshFixture, { force: true });
		rmSync(dirname(sshFixture), { recursive: true, force: true });
		rmSync(homeDir, { recursive: true, force: true });
	}
}

// Leave no artifacts behind: remove the remote scratch dir and local temp dirs.
if (adbTransport) {
	const serial = process.env.PIREMOTE_TEST_ADB_SERIAL?.trim() || host;
	spawnSync("adb", ["-s", serial, "shell", `rm -rf ${remoteExtWork}`], { stdio: "ignore" });
} else {
	const sshBin = await resolveSshProgram({ host } as any, process.platform);
	spawnSync(
		sshBin,
		[
			"-o",
			"BatchMode=yes",
			"-o",
			"UserKnownHostsFile=/dev/null",
			"-o",
			"StrictHostKeyChecking=no",
			...(port ? ["-p", port] : []),
			host,
			`rm -rf ${remoteExtWork}`,
		],
		{ stdio: "ignore" },
	);
}
rmSync(extHome, { recursive: true, force: true });

console.log(`\nALL EXTENSION SMOKE TESTS PASSED (${passed} checks)`);
