/**
 * Zero-awareness check + end-to-end registration test for the extension entry point.
 *
 * Registers the extension against a fake pi API and asserts that the four remote-backed tools are
 * registered under the built-in names with byte-identical metadata (schema, description, prompt
 * snippet, guidelines, renderers) compared to pi's own local new-ing of the same factories.
 * Then executes the registered write/read tools against the remote host.
 *
 * Usage: node test/smoke-extension.ts [ssh-target] [port]
 */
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
	"UserKnownHostsFile=/dev/null",
	"-o",
	"StrictHostKeyChecking=no",
	...(port ? ["-p", port] : []),
].join(" ");

process.env.PI_REMOTE_EXEC_HOST = host;
process.env.PI_REMOTE_EXEC_SSH_ARGS = sshArgs;
process.env.PI_REMOTE_EXEC_PATH_MAP = "/ext-work=/tmp/ext-work";
if (process.env.PIREMOTE_TEST_BACKEND) process.env.PI_REMOTE_EXEC_BACKEND = process.env.PIREMOTE_TEST_BACKEND;
if (process.env.PIREMOTE_TEST_PWSH) process.env.PI_REMOTE_EXEC_POWERSHELL = process.env.PIREMOTE_TEST_PWSH;

type Registered = { definition: any };
const registered = new Map<string, Registered>();
const events: string[] = [];
const handlers = new Map<string, any>();
const pi = {
	registerTool(tool: any) {
		// pi's registerTool stores the ToolDefinition object (definition === tool).
		registered.set(tool.name, { definition: tool });
	},
	on(event: string, handler: any) {
		events.push(event);
		handlers.set(event, handler);
	},
} as any;

extension(pi);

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

console.log("=== registered names & metadata parity ===");
for (const name of ["bash", "read", "write", "edit"]) {
	const def = registered.get(name)?.definition;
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
const lsDef = registered.get("ls")?.definition;
expect(Boolean(lsDef), "ls registered (opt-in)");
expect(lsDef.defaultActive === false, "ls defaultActive=false so the agent's visible toolset is unchanged");
for (const field of ["name", "label", "description", "promptSnippet", "promptGuidelines"]) {
	expect(JSON.stringify(lsDef[field]) === JSON.stringify(locals.ls[field]), `ls.${field} identical to built-in`);
}
expect(JSON.stringify(lsDef.parameters) === JSON.stringify(locals.ls.parameters), "ls.parameters schema identical");
const findDef = registered.get("find")?.definition;
expect(Boolean(findDef), "find registered (opt-in)");
expect(findDef.defaultActive === false, "find defaultActive=false so the agent's visible toolset is unchanged");
for (const field of ["name", "label", "description", "promptSnippet", "promptGuidelines"]) {
	expect(JSON.stringify(findDef[field]) === JSON.stringify(locals.find[field]), `find.${field} identical to built-in`);
}
expect(JSON.stringify(findDef.parameters) === JSON.stringify(locals.find.parameters), "find.parameters schema identical");
const grepDef = registered.get("grep")?.definition;
expect(Boolean(grepDef), "grep registered (opt-in)");
expect(grepDef.defaultActive === false, "grep defaultActive=false so the agent's visible toolset is unchanged");
for (const field of ["name", "label", "description", "promptSnippet", "promptGuidelines"]) {
	expect(JSON.stringify(grepDef[field]) === JSON.stringify(locals.grep[field]), `grep.${field} identical to built-in`);
}
expect(JSON.stringify(grepDef.parameters) === JSON.stringify(locals.grep.parameters), "grep.parameters schema identical");
expect(typeof grepDef.renderCall === "function" && typeof grepDef.renderResult === "function", "grep renderers present");
expect(events.includes("session_start"), "session_start handler registered");

console.log("=== end-to-end through the registered remote tools ===");
const ctx = { cwd } as any;
const writeDef = registered.get("write")!.definition;
const readDef = registered.get("read")!.definition;

const w = await writeDef.execute("e1", { path: "ext.txt", content: "via registered tool\n" }, undefined, undefined, ctx);
expect(JSON.stringify(w).includes("Successfully wrote to ext.txt"), "registered write executes remotely", JSON.stringify(w));
const r = await readDef.execute("e2", { path: "ext.txt" }, undefined, undefined, ctx);
const text = r?.content?.map((b: any) => (b.type === "text" ? b.text : "")).join("") ?? "";
expect(text.includes("via registered tool"), "registered read executes remotely", text);

console.log("=== session_start capability report ===");
const notifications: { msg: string; level: string }[] = [];
const fakeCtx = { cwd, ui: { notify: (msg: string, level: string) => notifications.push({ msg, level }) } } as any;
const sessionStart = handlers.get("session_start");
expect(typeof sessionStart === "function", "session_start handler exists");
await sessionStart({}, fakeCtx);
const infoMsg = notifications.find((n) => n.msg.includes("bash/read/write/edit/ls/find/grep →"))?.msg ?? "";
expect(
	infoMsg.includes(`→ ${host}`) && /os=(Linux|Darwin)/.test(infoMsg) && infoMsg.includes(`backend=${process.env.PI_REMOTE_EXEC_BACKEND ?? "posix"}`),
	"session_start reports host/os/backend",
	JSON.stringify(notifications),
);
expect(infoMsg.includes(" rg]"), "session_start reports rg availability", infoMsg);
expect(!notifications.some((n) => n.msg.includes("ripgrep (rg) not found")), "no rg warning when rg present (localhost has rg)");

console.log(`\nALL EXTENSION SMOKE TESTS PASSED (${passed} checks)`);
