/**
 * End-to-end smoke test for the remote read/write/edit operations — exercises pi's REAL tool
 * definitions (`createReadToolDefinition` etc.) with remote operations injected, exactly like the
 * extension does at runtime.
 *
 * Usage: node test/smoke-file-ops.ts [ssh-target] [port]
 * Defaults to localhost. A throwaway container works too: `node test/smoke-file-ops.ts root@localhost 2222`.
 *
 * Uses a pathMap ("/pi-work" -> "<remoteWork>") to verify A-side paths are translated to B.
 * `PIREMOTE_TEST_REMOTE_DIR` overrides the remote scratch dir (default /tmp/pi-work) — needed on
 * Android/Termux where /tmp does not exist (set it to e.g. $HOME/pire-smoke on the phone).
 * The grep section is skipped when the remote has no ripgrep.
 */
// Import .ts sources directly: Node's type stripping does not rewrite `.js` specifiers (pi's loader does).
// Set pi's managed-tool dir to an empty temp dir BEFORE importing pi modules: pi's tools-manager
// computes TOOLS_DIR at module load, and the local grep parity check must resolve rg from PATH
// (the user's ~/.pi/agent/bin/rg on some machines lacks the executable bit).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.PI_CODING_AGENT_DIR) {
	const ownAgentDir = mkdtempSync(join(tmpdir(), "pire-agent-"));
	process.env.PI_CODING_AGENT_DIR = ownAgentDir;
	process.on("exit", () => rmSync(ownAgentDir, { recursive: true, force: true }));
}

const {
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} = await import("@earendil-works/pi-coding-agent");
const { matchGlob } = await import("../src/glob.ts");
const { createRemoteGrepDefinition } = await import("../src/remote-grep.ts");
const {
	createRemoteEditOperations,
	createRemoteFindOperations,
	createRemoteLsOperations,
	createRemoteReadOperations,
	createRemoteWriteOperations,
} = await import("../src/remote-file-ops.ts");
const {
	createRemoteBashOperations,
	mapPath,
	probeCapabilities,
	psQuote,
	quote,
	runPowerShell,
	runRemote,
} = await import("../src/remote-ops.ts");
type RemoteExecConfig = import("../src/remote-ops.ts").RemoteExecConfig;

const host = process.argv[2] ?? "localhost";
const port = process.argv[3];
// Transport override: the adb lane is exercised against a real device with
// PIREMOTE_TEST_TRANSPORT=adb PIREMOTE_TEST_ADB_SERIAL=<serial>.
const adbTransport = process.env.PIREMOTE_TEST_TRANSPORT?.trim() === "adb";
const sshArgs = adbTransport
	? []
	: [
	"-o",
	"BatchMode=yes",
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"StrictHostKeyChecking=no",
	...(port ? ["-p", port] : []),
];

// Map the A-side working directory /pi-work to a scratch dir on B (inside the container's tmpfs
// by default; override for environments without /tmp, e.g. Termux: $HOME/pire-smoke).
const remoteWork = process.env.PIREMOTE_TEST_REMOTE_DIR?.trim() || "/tmp/pi-work";
const config: RemoteExecConfig = {
	host,
	...(adbTransport ? { transport: "adb" as const } : {}),
	...(adbTransport && process.env.PIREMOTE_TEST_ADB_SERIAL?.trim()
		? { adbSerial: process.env.PIREMOTE_TEST_ADB_SERIAL.trim() }
		: {}),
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
const findTool = createFindToolDefinition("/pi-work", { operations: createRemoteFindOperations(config) });
const remoteGrep = createRemoteGrepDefinition(config, "/pi-work");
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
	// Model gave an absolute Windows path; pi on A (POSIX) resolved it against the session cwd.
	expect(
		mapPath("/pi-work/C:/Users/a1/pire-work/x.txt", [["/pi-work", "C:/Users/a1/pire-work"]]) === "C:/Users/a1/pire-work/x.txt",
		"mangled absolute Windows path is unwrapped (not doubled)",
		mapPath("/pi-work/C:/Users/a1/pire-work/x.txt", [["/pi-work", "C:/Users/a1/pire-work"]]),
	);
	// A=Windows (pi resolves paths with win32 rules: `C:\proj\...`) → B POSIX or Windows.
	expect(
		mapPath("C:\\proj\\src\\a.ts", [["C:\\proj", "/home/x/proj"]]) === "/home/x/proj/src/a.ts",
		"windows A prefix → posix B",
		mapPath("C:\\proj\\src\\a.ts", [["C:\\proj", "/home/x/proj"]]),
	);
	expect(mapPath("C:\\proj", [["C:\\proj", "/home/x/proj"]]) === "/home/x/proj", "windows A prefix exact");
	expect(
		mapPath("C:\\proj\\x", [["C:\\proj", "D:\\work"]]) === "D:\\work\\x",
		"windows A → windows B",
		mapPath("C:\\proj\\x", [["C:\\proj", "D:\\work"]]),
	);

	console.log(`\n=== capability probe ===`);
	const caps = await probeCapabilities(config);
	console.log(JSON.stringify(caps));
	expect(["Linux", "Darwin", "Windows"].includes(caps.os), "probe identifies remote OS", JSON.stringify(caps));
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
	const rawBefore = (await createRemoteReadOperations(config).readFile("/pi-work/crlf.txt")).toString("utf8");
	expect(rawBefore === crlf, "write stored CRLF bytes exactly", JSON.stringify(rawBefore));
	await editTool.execute("t6", { path: "crlf.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, undefined, undefined, ctx);
	const rawAfter = (await createRemoteReadOperations(config).readFile("/pi-work/crlf.txt")).toString("utf8");
	expect(rawAfter === "a\r\nBETA\r\nc\r\n", "edit preserved CRLF on untouched lines", JSON.stringify(rawAfter));

	console.log(`\n=== path mapping (A /pi-work -> B ${remoteWork}) ===`);
	let mappedFound = false;
	try {
		await createRemoteReadOperations(config).access("/pi-work/hello.txt");
		mappedFound = true;
	} catch {
		/* not found */
	}
	expect(mappedFound, "files materialized under mapped remote dir");

	console.log(`\n=== bash sees the same mapped cwd/files ===`);
	let bashOut = "";
	const bres = await bashOps.exec("cat hello.txt", "/pi-work", {
		onData: (d) => (bashOut += d),
	});
	expect(bres.exitCode === 0 && bashOut.includes("BETA"), "bash runs in mapped cwd and sees edited file", `${bres.exitCode} ${bashOut}`);

	console.log(`\n=== command-plane guard (shell-less Windows remote) ===`);
	// On a native Windows remote with no POSIX shell, the bash tool must fail with clear guidance
	// instead of dumping garbled cmd.exe output (real-machine Windows acceptance finding).
	// Only when there is genuinely no POSIX shell at all: a Windows remote with Git Bash
	// auto-detected (gitBashPath) can run bash fine, so the guard does not apply.
	if (caps.hasPowerShell && !caps.hasBash && !caps.gitBashPath) {
		try {
			await bashOps.exec("echo x", "/pi-work", { onData: () => {} });
			fail("bash on a shell-less Windows remote throws a guidance error", "did not throw");
		} catch (e) {
			expect(String((e as Error).message).includes("POSIX shell"), "guidance error explains the POSIX shell requirement", String(e));
		}
	} else {
		expect(true, "command-plane guard check skipped (remote has a POSIX shell)");
	}

	console.log(`\n=== ls ===`);
	await bashOps.exec("mkdir -p sub && touch .hidden", "/pi-work", { onData: () => {} });
	const lsr = await lsTool.execute("t9", { path: "." }, undefined, undefined, ctx);
	const ltext = textOf(lsr);
	expect(
		ltext.includes("hello.txt") && ltext.includes("sub/") && ltext.includes(".hidden") && ltext.includes("crlf.txt"),
		"ls lists files, dirs (with / suffix) and dotfiles",
		ltext,
	);
	// Regression guard: PowerShell's WriteLine emits CRLF — entry names must not carry a stray \r
	// (found by real-machine Windows acceptance; substring includes() checks can't catch it).
	expect(!ltext.includes("\r"), "ls entry names carry no stray CR (PowerShell CRLF regression guard)", JSON.stringify(ltext.slice(0, 200)));
	const missingList = await lsTool.execute("t10", { path: "no-such-dir" }, undefined, undefined, ctx).catch((e) => e);
	expect(String(missingList).includes("Path not found"), "ls reports missing path", String(missingList));

	console.log(`\n=== find (operations.glob seam, no fd needed on remote) ===`);
	// Build a small tree: src/a.ts, src/nested/b.ts, src/nested/c.json, docs/readme.md, .hidden/secret.txt,
	// node_modules/pkg/index.js, .git/config, top.txt
	await bashOps.exec(
		"rm -rf src docs .hidden node_modules .git top.txt && mkdir -p src/nested docs .hidden node_modules/pkg .git && " +
			"printf 'a' > src/a.ts && printf 'b' > src/nested/b.ts && printf '{}' > src/nested/c.json && " +
			"printf 'r' > docs/readme.md && printf 's' > .hidden/secret.txt && printf 'j' > node_modules/pkg/index.js && " +
			"printf 'g' > .git/config && printf 't' > top.txt",
		"/pi-work",
		{ onData: () => {} },
	);
	const names = (r: any) =>
		textOf(r)
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l && !l.startsWith("["))
			.sort();

	const f1 = await findTool.execute("f1", { pattern: "*.ts" }, undefined, undefined, ctx);
	expect(
		JSON.stringify(names(f1)) === JSON.stringify(["src/a.ts", "src/nested/b.ts"]),
		"find *.ts matches basenames recursively",
		textOf(f1),
	);
	const f2 = await findTool.execute("f2", { pattern: "src/**/*.ts" }, undefined, undefined, ctx);
	expect(
		JSON.stringify(names(f2)) === JSON.stringify(["src/a.ts", "src/nested/b.ts"]),
		"find path pattern with ** matches nested",
		textOf(f2),
	);
	const f3 = await findTool.execute("f3", { pattern: "**/*.json" }, undefined, undefined, ctx);
	expect(JSON.stringify(names(f3)) === JSON.stringify(["src/nested/c.json"]), "find **/*.json", textOf(f3));
	const f4 = await findTool.execute("f4", { pattern: "*.js" }, undefined, undefined, ctx);
	expect(textOf(f4).includes("No files found matching pattern"), "find ignores node_modules/.git (ignore list)", textOf(f4));
	const f5 = await findTool.execute("f5", { pattern: "*.txt" }, undefined, undefined, ctx);
	expect(
		names(f5).includes(".hidden/secret.txt") && names(f5).includes("top.txt"),
		"find includes hidden entries (--hidden semantics)",
		textOf(f5),
	);
	const f6 = await findTool.execute("f6", { pattern: "*.ts", limit: 1 }, undefined, undefined, ctx);
	expect(textOf(f6).includes("1 results limit reached"), "find limit notice", textOf(f6));
	const f7 = await findTool.execute("f7", { pattern: "*", path: "nope-dir" }, undefined, undefined, ctx).catch((e) => e);
	expect(String(f7).includes("Path not found"), "find missing path errors", String(f7));

	// A symlink pointing back up the tree must be listed but not descended into (no infinite loop).
	// Skipped on real Windows where symlink creation needs extra privileges.
	if (caps.os !== "Windows") {
		console.log(`\n=== find does not follow symlink dirs ===`);
		const mk = await bashOps.exec("mkdir -p loopdir/a && ln -sfn .. loopdir/a/back", "/pi-work", { onData: () => {} });
		if (mk.exitCode === 0) {
			const lr = await findTool.execute("f8", { pattern: "**/*", path: "loopdir" }, undefined, undefined, ctx);
			const loopNames = names(lr);
			expect(
				loopNames.includes("a/back") && loopNames.length <= 4,
				"find lists symlink entry but does not recurse into it (no loop)",
				loopNames.join(","),
			);
		} else {
			console.log("  SKIP  symlink loop test (ln -s failed on this host)");
		}
	}

	if (!caps.hasRg) {
		console.log(`\n=== grep ===\n  SKIP  remote has no rg — skipping remote grep checks`);
	} else {
	console.log(`\n=== grep (remote execute override, rg on remote) ===`);
	await bashOps.exec(
		"printf 'needle one\\nfoo\\nneedle two\\n' > src/a.ts && " +
			"printf 'needle three\\nNEEDLE upper\\n' > src/nested/b.ts && " +
			"printf 'needle md\\n' > docs/readme.md && " +
			"printf 'needle ignored\\n' > node_modules/pkg/index.js",
		"/pi-work",
		{ onData: () => {} },
	);
	// Self-contained local fixture of the same tree for the parity comparison (must not depend on
	// leftover files on A — A != B on containers/phones).
	const localFixture = mkdtempSync(join(tmpdir(), "pire-grep-fix-"));
	mkdirSync(join(localFixture, "src/nested"), { recursive: true });
	mkdirSync(join(localFixture, "docs"), { recursive: true });
	mkdirSync(join(localFixture, "node_modules/pkg"), { recursive: true });
	writeFileSync(join(localFixture, "src/a.ts"), "needle one\nfoo\nneedle two\n");
	writeFileSync(join(localFixture, "src/nested/b.ts"), "needle three\nNEEDLE upper\n");
	writeFileSync(join(localFixture, "docs/readme.md"), "needle md\n");
	writeFileSync(join(localFixture, "node_modules/pkg/index.js"), "needle ignored\n");
	const localGrep = createGrepToolDefinition(localFixture);
	const grepQueries: Array<{ p: any; r: any; args: any }> = [
		{ args: { pattern: "needle" }, p: remoteGrep, r: localGrep },
		{ args: { pattern: "needle", literal: true }, p: remoteGrep, r: localGrep },
		{ args: { pattern: "needle", ignoreCase: true }, p: remoteGrep, r: localGrep },
		{ args: { pattern: "needle", glob: "*.ts" }, p: remoteGrep, r: localGrep },
		{ args: { pattern: "needle", context: 1, glob: "*.ts" }, p: remoteGrep, r: localGrep },
		{ args: { pattern: "needle", path: "docs" }, p: remoteGrep, r: localGrep },
		{ args: { pattern: "needle", path: "src/a.ts" }, p: remoteGrep, r: localGrep },
		{ args: { pattern: "zzz-not-found" }, p: remoteGrep, r: localGrep },
	];
	const sortedLines = (t: string) =>
		t
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean)
			.sort()
			.join("\n");
	for (const { args, p, r } of grepQueries) {
		const remoteRes = await p.execute("g", args, undefined, undefined, ctx);
		const localRes = await r.execute("g", args, undefined, undefined, { cwd: localFixture } as any);
		const remoteText = textOf(remoteRes);
		const localText = textOf(localRes);
		// ripgrep's parallel traversal order is nondeterministic, so compare as sorted lines.
		expect(
			sortedLines(remoteText) === sortedLines(localText) &&
				JSON.stringify(remoteRes.details) === JSON.stringify(localRes.details),
			`remote grep matches local grep for ${JSON.stringify(args)}`,
			`remote=${remoteText} local=${localText}`,
		);
	}
	// With limit the first match is traversal-order dependent (rg parallelism); check structure + details.
	const limitRes = await remoteGrep.execute("g", { pattern: "needle", limit: 1 }, undefined, undefined, ctx);
	const limitText = textOf(limitRes);
	expect(
		limitText.includes("1 matches limit reached") && limitRes.details?.matchLimitReached === 1,
		"grep limit notice + details",
		JSON.stringify(limitRes),
	);

	const grepMissing = await remoteGrep.execute("g", { pattern: "x", path: "no-such" }, undefined, undefined, ctx).catch(
		(e) => e,
	);
	expect(String(grepMissing).includes("Path not found"), "grep missing path errors", String(grepMissing));
	rmSync(localFixture, { recursive: true, force: true });
	}

	console.log(`\n=== glob matcher unit checks ===`);
	expect(matchGlob("*.ts", "a/b/c.ts") === true, "basename match for pattern without /");
	expect(matchGlob("*.ts", "a/b/c.js") === false, "basename mismatch");
	expect(matchGlob("src/**/*.ts", "src/a.ts") === true, "**/ matches zero dirs");
	expect(matchGlob("src/**/*.ts", "src/x/y/a.ts") === true, "**/ matches deep dirs");
	expect(matchGlob("**/node_modules/**", "node_modules/pkg/index.js") === true, "ignore leading **/");
	expect(matchGlob("**/node_modules/**", "a/node_modules/pkg/index.js") === true, "ignore nested");
	expect(matchGlob("*.{ts,js}", "x/a.js") === true, "brace alternation");
	expect(matchGlob("file[0-9].txt", "dir/file3.txt") === true, "char class");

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

	console.log(`\n=== write to missing parent directory → ENOENT ===`);
	// Operations-level check (pi's write tool mkdirs first, so this is only reachable directly).
	const writeOpsProbe = createRemoteWriteOperations(config);
	try {
		await writeOpsProbe.writeFile("/pi-work/no-such-dir-xyz/f.txt", "x");
		fail("write to missing parent throws", "did not throw");
	} catch (e) {
		expect((e as NodeJS.ErrnoException).code === "ENOENT", "write to missing parent reports ENOENT (not EACCES)", `${(e as Error).message}`);
	}

	console.log(`\n=== EACCES (permission denied) ===`);
	// root bypasses chmod 000 — only meaningful on a non-root POSIX remote (e.g. localhost as a1).
	// Windows ACLs are not expressible through chmod in Git Bash, so skip there too.
	let remoteUid = "";
	if (caps.os !== "Windows") {
		await bashOps.exec("id -u", "/pi-work", { onData: (d: string) => {
			remoteUid += d;
		} });
		remoteUid = remoteUid.trim();
	}
	if (caps.os === "Windows") {
		console.log("  SKIP  EACCES checks (Windows target — chmod 000 does not model ACLs)");
	} else if (remoteUid === "0") {
		console.log("  SKIP  EACCES checks (remote runs as root — chmod 000 does not deny root)");
	} else {
		await writeTool.execute("t17", { path: "locked.txt", content: "secret\n" }, undefined, undefined, ctx);
		await bashOps.exec("chmod 000 locked.txt", "/pi-work", { onData: () => {} });
		let readDenied = "";
		try {
			await readTool.execute("t18", { path: "locked.txt" }, undefined, undefined, ctx);
			fail("read on chmod 000 file errors", "read did not throw");
		} catch (e) {
			readDenied = e instanceof Error ? e.message : String(e);
		}
		expect(readDenied.includes("EACCES"), "read on unreadable file throws EACCES", readDenied);
		let editDenied = "";
		try {
			await editTool.execute("t19", { path: "locked.txt", edits: [{ oldText: "secret", newText: "x" }] }, undefined, undefined, ctx);
			fail("edit on chmod 000 file errors", "edit did not throw");
		} catch (e) {
			editDenied = e instanceof Error ? e.message : String(e);
		}
		expect(editDenied.includes("EACCES"), "edit on unwritable file reports EACCES", editDenied);
		await bashOps.exec("chmod 644 locked.txt", "/pi-work", { onData: () => {} });
	}

	console.log(`\n=== large file round-trip ===`);
	const bigContent = ("0123456789abcdef".repeat(64) + "\n").repeat(200); // ~234KB
	await writeTool.execute("t20", { path: "big.txt", content: bigContent }, undefined, undefined, ctx);
	const bigBuf = await readOps.readFile("/pi-work/big.txt");
	expect(bigBuf.equals(Buffer.from(bigContent, "utf8")), "large file (234KB) round-trips byte-exact", `len=${bigBuf.length}`);

	console.log(`\n=== error handling ===`);
	let missingMsg = "";
	try {
		await readTool.execute("t7", { path: "does-not-exist.txt" }, undefined, undefined, ctx);
		fail("missing file errors", "read did not throw");
	} catch (err) {
		missingMsg = err instanceof Error ? err.message : String(err);
	}
	expect(missingMsg.includes("ENOENT"), "missing file throws ENOENT with code", missingMsg);
	expect(
		missingMsg.includes(`'${remoteWork}/does-not-exist.txt'`) && !missingMsg.includes("'/pi-work/does-not-exist.txt'"),
		"ENOENT message shows the B-side mapped path, not A's path",
		missingMsg,
	);

	let editMissingMsg = "";
	try {
		await editTool.execute("t8", { path: "nope-edit.txt", edits: [{ oldText: "x", newText: "y" }] }, undefined, undefined, ctx);
		fail("edit missing file errors", "edit did not throw");
	} catch (err) {
		editMissingMsg = err instanceof Error ? err.message : String(err);
	}
	expect(editMissingMsg.includes("ENOENT"), "edit missing file reports ENOENT", editMissingMsg);
	expect(
		editMissingMsg.includes("nope-edit.txt") && !editMissingMsg.includes("/pi-work/"),
		"edit ENOENT message uses the model-facing path, no A-side path leak",
		editMissingMsg,
	);

	// Direct readdir on a missing path must carry .code ENOENT (Node-style) on both backends.
	const lsOpsDirect = createRemoteLsOperations(config);
	let readdirMissingCode: unknown = null;
	try {
		await lsOpsDirect.readdir("/pi-work/does-not-exist-dir");
		fail("readdir missing dir errors", "did not throw");
	} catch (err) {
		readdirMissingCode = (err as NodeJS.ErrnoException).code;
	}
	expect(readdirMissingCode === "ENOENT", "readdir missing dir reports ENOENT code", String(readdirMissingCode));

	// Leave the remote scratch dir as we found it (no leftover files on a real machine/phone).
	const cleanup =
		caps.hasPowerShell
			? await runPowerShell(config, `Remove-Item -LiteralPath ${psQuote(remoteWork)} -Recurse -Force -ErrorAction SilentlyContinue; exit 0`, { timeout: 30 })
			: await runRemote(config, `rm -rf ${quote(remoteWork)}`, { timeout: 30 });
	expect(cleanup.exitCode === 0, "cleanup: remote scratch dir removed", `${cleanup.exitCode} ${cleanup.stderr.toString()}`);

	console.log(`\nALL FILE-OP SMOKE TESTS PASSED (${passed} checks)`);
}

main().catch((err) => {
	console.error("FILE-OP SMOKE TEST FAILED:", err);
	process.exit(1);
});
