/**
 * Tests for remote-profile.ts: fetching pi's original prompt inputs (cwd context files + skills)
 * from the remote machine over SSH, for the POSIX and PowerShell backends.
 *
 * Usage: node test/smoke-profile.ts [ssh-target] [port]
 * (env PIREMOTE_TEST_BACKEND=powershell PIREMOTE_TEST_PWSH=/tmp/pwsh-portable/pwsh for pwsh)
 *
 * The fixture tree is uploaded through the extension's own write operations (no tar / shell
 * dependency on B), so the same test runs against POSIX, container and Windows targets.
 */
import { fetchRemoteProfile } from "../src/remote-profile.ts";
import {
	probeCapabilities,
	psQuote,
	quote,
	runPosixScript,
	runPowerShell,
	type RemoteExecConfig,
} from "../src/remote-ops.ts";
import { createRemoteReadOperations, createRemoteWriteOperations } from "../src/remote-file-ops.ts";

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
];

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

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");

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
	backend: (process.env.PIREMOTE_TEST_BACKEND as RemoteExecConfig["backend"]) || undefined,
	powershellPath: process.env.PIREMOTE_TEST_PWSH || undefined,
};
const caps = await probeCapabilities(config);
const isPs = caps.hasPowerShell;
const readOps = createRemoteReadOperations(config);
const writeOps = createRemoteWriteOperations(config);

// Pick a remote scratch dir: POSIX /tmp, Windows %TEMP%.
let remoteBase: string;
if (isPs) {
	const r = await runPowerShell(config, "[Console]::Out.Write($env:TEMP)", { timeout: 20 });
	const temp = norm(r.stdout.toString("utf8"));
	if (!temp) throw new Error("could not resolve $env:TEMP on the Windows target");
	remoteBase = `${temp}/pire-profile-${Date.now()}`;
} else {
	// POSIX: prefer $TMPDIR, then /tmp, then $HOME (Android/Termux has no writable /tmp).
	const r = await runPosixScript(
		config,
		'd="${TMPDIR:-}"; if [ -z "$d" ] || [ ! -d "$d" ] || [ ! -w "$d" ]; then d=/tmp; fi; if [ ! -d "$d" ] || [ ! -w "$d" ]; then d="$HOME"; fi; printf "%s" "$d"',
		{ timeout: 20 },
	);
	const base = norm(r.stdout.toString("utf8"));
	if (!base) throw new Error("could not resolve a writable temp dir on the POSIX target");
	remoteBase = `${base}/pire-profile-${Date.now()}`;
}
const remoteBaseNorm = norm(remoteBase);
console.log(`backend: ${caps.backend} (hasPowerShell=${isPs}) remoteBase=${remoteBase}`);

const files: Array<{ rel: string; content: string }> = [
	{ rel: "AGENTS.md", content: "ROOT_AGENT_MD\n" },
	{ rel: "sub/CLAUDE.md", content: "SUB_CLAUDE_MD\n" },
	{ rel: "sub/.pi/skills/alpha/SKILL.md", content: "---\nname: alpha-skill\ndescription: Alpha skill description\n---\nbody\n" },
	{ rel: "sub/.pi/skills/nested/deep/SKILL.md", content: "---\ndescription: Deep description\n---\n" },
	{ rel: "sub/.pi/skills/disabled/SKILL.md", content: "---\nname: disabled-skill\ndescription: Disabled skill\n---\n" },
	{ rel: "sub/.pi/skills/with-sub/SKILL.md", content: "---\nname: with-sub\ndescription: Has child\n---\n" },
	{ rel: "sub/.pi/skills/with-sub/child/SKILL.md", content: "---\nname: shadowed-child\ndescription: Must not load\n---\n" },
	{ rel: "sub/.pi/skills/beta.md", content: "---\ndescription: Beta skill description\n---\n" },
	{ rel: "sub/.pi/skills/nodesc.md", content: "no frontmatter here\n" },
];

try {
	// Upload through the extension's write ops (mkdir is recursive on both backends).
	await writeOps.mkdir(`${remoteBase}/sub/.pi/skills/alpha`);
	await writeOps.mkdir(`${remoteBase}/sub/.pi/skills/nested/deep`);
	await writeOps.mkdir(`${remoteBase}/sub/.pi/skills/disabled`);
	await writeOps.mkdir(`${remoteBase}/sub/.pi/skills/with-sub/child`);
	for (const f of files) await writeOps.writeFile(`${remoteBase}/${f.rel}`, f.content);

	const profile = await fetchRemoteProfile(config, `${remoteBase}/sub`);
	console.log("contextFiles:", profile.contextFiles.map((f) => f.path));
	console.log("skills:", profile.skills.map((s) => s.name));

	// Context files: global agent dir (if B has one) first, then ancestors outermost → innermost.
	const paths = profile.contextFiles.map((f) => f.path);
	const rootCtxIdx = paths.findIndex((p) => norm(p) === `${remoteBaseNorm}/AGENTS.md`);
	const subCtxIdx = paths.findIndex((p) => norm(p) === `${remoteBaseNorm}/sub/CLAUDE.md`);
	expect(rootCtxIdx >= 0, "remote root AGENTS.md found", JSON.stringify(paths));
	expect(subCtxIdx > rootCtxIdx, "child CLAUDE.md comes after ancestor AGENTS.md", JSON.stringify(paths));
	expect(profile.contextFiles[rootCtxIdx].content === "ROOT_AGENT_MD\n", "context content fetched intact");
	expect(profile.contextFiles[subCtxIdx].content === "SUB_CLAUDE_MD\n", "child context content fetched intact");

	// Global agent-dir context: ask B where its agent dir is and whether it has an AGENTS.md.
	let bAgentDir: string;
	if (isPs) {
		const r = await runPowerShell(
			config,
			'$d=$env:PI_CODING_AGENT_DIR; if (-not $d) { $d = Join-Path $HOME ".pi/agent" }; [Console]::Out.Write($d)',
			{ timeout: 20 },
		);
		bAgentDir = r.stdout.toString("utf8").trim();
	} else {
		const r = await runPosixScript(config, 'printf "%s" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"', { timeout: 20 });
		bAgentDir = r.stdout.toString("utf8").trim();
	}
	const bSep = bAgentDir.includes("\\") ? "\\" : "/";
	const globalCtx = `${bAgentDir.replace(/[\\/]+$/, "")}${bSep}AGENTS.md`;
	let bHasGlobal = false;
	try {
		await readOps.access(globalCtx);
		bHasGlobal = true;
	} catch {
		/* no global AGENTS.md on B */
	}
	if (bHasGlobal) {
		expect(norm(paths[0]) === norm(globalCtx), "remote global agent-dir context comes first", JSON.stringify(paths));
	} else {
		expect(true, "no global agent-dir context on B (skipped)");
	}

	// Skills.
	const byName = new Map(profile.skills.map((s) => [s.name, s]));
	expect(byName.has("alpha-skill"), "SKILL.md skill loaded (frontmatter name)", JSON.stringify([...byName.keys()]));
	expect(byName.get("alpha-skill")!.description === "Alpha skill description", "skill description parsed");
	expect(
		norm(byName.get("alpha-skill")!.filePath) === `${remoteBaseNorm}/sub/.pi/skills/alpha/SKILL.md`,
		"skill location is the B path",
		byName.get("alpha-skill")!.filePath,
	);
	expect(byName.has("deep"), "nested SKILL.md discovered with dir-name fallback", JSON.stringify([...byName.keys()]));
	expect(byName.has("with-sub"), "SKILL.md directory treated as skill root");
	expect(!byName.has("shadowed-child"), "no recursion into subdirs of a SKILL.md directory");
	expect(byName.has("disabled-skill"), "frontmatter disable-model-invocation still loaded as skill");
	expect(byName.has("skills"), "root-level *.md skill loaded", JSON.stringify([...byName.keys()]));
	expect(![...byName.values()].some((s) => s.description.includes("no frontmatter")), "markdown without description ignored");

	console.log(`\nALL PROFILE SMOKE TESTS PASSED (${passed} checks)`);
} finally {
	if (isPs) {
		await runPowerShell(config, `Remove-Item -LiteralPath ${psQuote(remoteBase)} -Recurse -Force -ErrorAction SilentlyContinue; exit 0`, { timeout: 30 });
	} else {
		await runPosixScript(config, `rm -rf ${quote(remoteBase)}`, { timeout: 30 });
	}
}
