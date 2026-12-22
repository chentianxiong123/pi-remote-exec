/**
 * End-to-end smoke test for the remote read/write/edit operations — exercises pi's REAL tool
 * definitions (`createReadToolDefinition` etc.) with remote operations injected, exactly like the
 * extension does at runtime.
 *
 * Usage: node test/smoke-file-ops.ts [ssh-target] [port]
 * Defaults to localhost. A throwaway container works too: `node test/smoke-file-ops.ts root@localhost 2222`.
 *
 * Uses a pathMap ("/pi-work" -> "<remote-tmp>/pi-work") to verify A-side paths are translated to B.
 */
// Import .ts sources directly: Node's type stripping does not rewrite `.js` specifiers (pi's loader does).
import {
	createEditToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	createRemoteEditOperations,
	createRemoteLsOperations,
	createRemoteReadOperations,
	createRemoteWriteOperations,
} from "../src/remote-file-ops.ts";
import {
	createRemoteBashOperations,
	mapPath,
	probeCapabilities,
	quote,
	runRemote,
	type RemoteExecConfig,
} from "../src/remote-ops.ts";

const host = process.argv[2] ?? "localhost";
const port = process.argv[3];
const sshArgs = [
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"StrictHostKeyChecking=no",
	...(port ? ["-p", port] : []),
];

// Map the A-side working directory /pi-work to a scratch dir on B (inside the container's tmpfs).
const remoteWork = "/tmp/pi-work";
const config: RemoteExecConfig = {
	host,
	sshArgs,
	pathMap: [["/pi-work", remoteWork]],
	// Optional overrides for exercising the PowerShell backend against a local pwsh:
	//   PIREMOTE_TEST_BACKEND=powershell PIREMOTE_TEST_PWSH=/tmp/pwsh-portable/pwsh
	backend: (process.env.PIREMOTE_TEST_BACKEND as RemoteExecConfig["backend"]) || undefined,
	powershellPath: process.env.PIREMOTE_TEST_PWSH || undefined,
};

const ctx = { cwd: "/pi-work" } as any;
const readTool = createReadToolDefinition("/pi-work", { operations: createRemoteReadOperations(config) });
const writeTool = createWriteToolDefinition("/pi-work", { operations: createRemoteWriteOperations(config) });
const editTool = createEditToolDefinition("/pi-work", { operations: createRemoteEditOperations(config) });
const lsTool = createLsToolDefinition("/pi-work", { operations: createRemoteLsOperations(config) });
const bashOps = createRemoteBashOperations(config);

let passed = 0;
function ok(label: string) {
	passed++;
	console.log(`  PASS  ${label}`);
}
function fail(label: string, detail: string): never {
	console.error(`  FAIL  ${label}: ${detail}`);
	process.exit(1);
}
function expect(cond: boolean, label: string, detail: string) {
	if (cond) ok(label);
	else fail(label, detail);
}

function textOf(result: any): string {
	return result?.content?.map((b: any) => (b.type === "text" ? b.text : `<${b.type}>`)).join("") ?? "";
}

async function main() {
	console.log(`\n=== pathMap unit checks ===`);
	expect(mapPath("/pi-work/a.txt", [["/pi-work", "/tmp/pi-work"]]) === "/tmp/pi-work/a.txt", "posix->posix map", mapPath("/pi-work/a.txt", [["/pi-work", "/tmp/pi-work"]]));
	expect(mapPath("/pi-work", [["/pi-work", "/tmp/pi-work"]]) === "/tmp/pi-work", "exact prefix map");
	expect(mapPath("C:\\work\\a\\b.txt", [["C:\\work", "/work"]]) === "/work/a/b.txt", "windows->posix map normalizes separators", mapPath("C:\\work\\a\\b.txt", [["C:\\work", "/work"]]));
	expect(mapPath("/work/a/b.txt", [["/work", "C:\\work"]]) === "C:\\work\\a\\b.txt", "posix->windows map normalizes separators", mapPath("/work/a/b.txt", [["/work", "C:\\work"]]));
	expect(mapPath("/other/a.txt", [["/pi-work", "/tmp/pi-work"]]) === "/other/a.txt", "unmatched path passes through");
	expect(mapPath("/pi-work-extra/a", [["/pi-work", "/tmp/pi-work"]]) === "/pi-work-extra/a", "prefix must match at separator boundary");

	console.log(`\n=== capability probe ===`);
	const caps = await probeCapabilities(config);
	console.log(JSON.stringify(caps));
	expect(caps.os === "Linux" || caps.os === "Darwin", "probe identifies remote OS", JSON.stringify(caps));
	console.log(`backend in use: ${config.backend && config.backend !== "auto" ? config.backend : caps.backend}`);

	console.log(`\n=== write ===`);
	const content = "alpha\nbeta\ngamma\n日本語 🚀\n";
	const w = await writeTool.execute("t1", { path: "hello.txt", content }, undefined, undefined, ctx);
	expect(textOf(w).includes("Successfully wrote to hello.txt"), "write reports success", textOf(w));

	console.log(`\n=== read ===`);
	const r = await readTool.execute("t2", { path: "hello.txt" }, undefined, undefined, ctx);
	const rt = textOf(r);
	expect(rt.includes("alpha") && rt.includes("beta") && rt.includes("日本語 🚀"), "read returns file text", rt);
	expect(rt.includes("gamma"), "read returns last line", rt);

	console.log(`\n=== edit ===`);
	const e = await editTool.execute(
		"t3",
		{ path: "hello.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
		undefined,
		undefined,
		ctx,
	);
	expect(textOf(e).includes("Successfully replaced 1 block(s)"), "edit reports success", textOf(e));
	const r2 = await readTool.execute("t4", { path: "hello.txt" }, undefined, undefined, ctx);
	expect(textOf(r2).includes("BETA") && !textOf(r2).includes("beta"), "edit changed content remotely", textOf(r2));

	console.log(`\n=== byte-exact CRLF preservation ===`);
	const crlf = "a\r\nbeta\r\nc\r\n";
	await writeTool.execute("t5", { path: "crlf.txt", content: crlf }, undefined, undefined, ctx);
	const rawBefore = await runRemote(config, `cat ${quote(remoteWork + "/crlf.txt")}`);
	expect(rawBefore.stdout.toString("utf8") === crlf, "write stored CRLF bytes exactly", JSON.stringify(rawBefore.stdout.toString("utf8")));
	await editTool.execute("t6", { path: "crlf.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, undefined, undefined, ctx);
	const rawAfter = await runRemote(config, `cat ${quote(remoteWork + "/crlf.txt")}`);
	expect(
		rawAfter.stdout.toString("utf8") === "a\r\nBETA\r\nc\r\n",
		"edit preserved CRLF on untouched lines",
		JSON.stringify(rawAfter.stdout.toString("utf8")),
	);

	console.log(`\n=== path mapping (A /pi-work -> B ${remoteWork}) ===`);
	const ls = await runRemote(config, `test -f ${quote(remoteWork + "/hello.txt")} && echo FOUND || echo MISSING`);
	expect(ls.stdout.toString().trim() === "FOUND", "files materialized under mapped remote dir", ls.stdout.toString());

	console.log(`\n=== bash sees the same mapped cwd/files ===`);
	let bashOut = "";
	const bres = await bashOps.exec("cat hello.txt", "/pi-work", {
		onData: (d) => (bashOut += d),
	});
	expect(bres.exitCode === 0 && bashOut.includes("BETA"), "bash runs in mapped cwd and sees edited file", `${bres.exitCode} ${bashOut}`);

	console.log(`\n=== ls ===`);
	await bashOps.exec("mkdir -p sub && touch .hidden", "/pi-work", { onData: () => {} });
	const lsr = await lsTool.execute("t9", { path: "." }, undefined, undefined, ctx);
	const ltext = textOf(lsr);
	expect(
		ltext.includes("hello.txt") && ltext.includes("sub/") && ltext.includes(".hidden") && ltext.includes("crlf.txt"),
		"ls lists files, dirs (with / suffix) and dotfiles",
		ltext,
	);
	const missingList = await lsTool.execute("t10", { path: "no-such-dir" }, undefined, undefined, ctx).catch((e) => e);
	expect(String(missingList).includes("Path not found"), "ls reports missing path", String(missingList));

	console.log(`\n=== edge cases ===`);
	// Paths with spaces + non-ASCII names.
	const weirdPath = "dir with space/файл 日本.txt";
	await writeTool.execute("t11", { path: weirdPath, content: "x\ny\nz\n" }, undefined, undefined, ctx);
	const wr = await readTool.execute("t12", { path: weirdPath }, undefined, undefined, ctx);
	expect(textOf(wr).includes("x") && textOf(wr).includes("z"), "spaces/unicode filename round-trips", textOf(wr));

	// read offset/limit (line window, same as local semantics).
	const wl = await readTool.execute("t13", { path: weirdPath, offset: 2, limit: 2 }, undefined, undefined, ctx);
	const wlt = textOf(wl);
	expect(wlt.includes("y") && wlt.includes("z") && !wlt.includes("x"), "read offset/limit returns the requested lines", wlt);

	// Raw binary bytes read through the read operations (cat capture must be byte-exact).
	await bashOps.exec("printf '\\000\\001\\377ABC' > bin.dat", "/pi-work", { onData: () => {} });
	const readOps = createRemoteReadOperations(config);
	const bin = await readOps.readFile("/pi-work/bin.dat");
	expect(bin.equals(Buffer.from([0, 1, 255, 0x41, 0x42, 0x43])), "binary read is byte-exact", bin.toString("hex"));

	// Multiple disjoint edits in one call.
	await writeTool.execute("t14", { path: "multi.txt", content: "one\ntwo\nthree\nfour\n" }, undefined, undefined, ctx);
	const me = await editTool.execute(
		"t15",
		{
			path: "multi.txt",
			edits: [
				{ oldText: "one", newText: "ONE" },
				{ oldText: "four", newText: "FOUR" },
			],
		},
		undefined,
		undefined,
		ctx,
	);
	expect(textOf(me).includes("Successfully replaced 2 block(s)"), "multi-block edit succeeds", textOf(me));
	const mr = await readTool.execute("t16", { path: "multi.txt" }, undefined, undefined, ctx);
	expect(textOf(mr).includes("ONE") && textOf(mr).includes("FOUR") && textOf(mr).includes("two"), "multi-block edit applied", textOf(mr));

	console.log(`\n=== error handling ===`);
	let missingMsg = "";
	try {
		await readTool.execute("t7", { path: "does-not-exist.txt" }, undefined, undefined, ctx);
		fail("missing file errors", "read did not throw");
	} catch (err) {
		missingMsg = err instanceof Error ? err.message : String(err);
	}
	expect(missingMsg.includes("ENOENT"), "missing file throws ENOENT with code", missingMsg);

	let editMissingMsg = "";
	try {
		await editTool.execute("t8", { path: "nope-edit.txt", edits: [{ oldText: "x", newText: "y" }] }, undefined, undefined, ctx);
		fail("edit missing file errors", "edit did not throw");
	} catch (err) {
		editMissingMsg = err instanceof Error ? err.message : String(err);
	}
	expect(editMissingMsg.includes("ENOENT"), "edit missing file reports ENOENT", editMissingMsg);

	console.log(`\nALL FILE-OP SMOKE TESTS PASSED (${passed} checks)`);
}

main().catch((err) => {
	console.error("FILE-OP SMOKE TEST FAILED:", err);
	process.exit(1);
});
