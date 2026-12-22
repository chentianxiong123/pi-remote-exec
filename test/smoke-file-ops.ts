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
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	createRemoteEditOperations,
	createRemoteReadOperations,
	createRemoteWriteOperations,
} from "../src/remote-file-ops.ts";
import {
	createRemoteBashOperations,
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
};

const ctx = { cwd: "/pi-work" } as any;
const readTool = createReadToolDefinition("/pi-work", { operations: createRemoteReadOperations(config) });
const writeTool = createWriteToolDefinition("/pi-work", { operations: createRemoteWriteOperations(config) });
const editTool = createEditToolDefinition("/pi-work", { operations: createRemoteEditOperations(config) });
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
	console.log(`\n=== capability probe ===`);
	const caps = await probeCapabilities(config);
	console.log(JSON.stringify(caps));
	expect(caps.os === "Linux" || caps.os === "Darwin", "probe identifies remote OS", JSON.stringify(caps));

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
