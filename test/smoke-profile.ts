/**
 * Tests for remote-profile.ts: fetching pi's original prompt inputs (cwd context files + skills)
 * from the remote machine over SSH, for the POSIX and PowerShell backends.
 *
 * Usage: node test/smoke-profile.ts [ssh-target] [port]
 * (env PIREMOTE_TEST_BACKEND=powershell PIREMOTE_TEST_PWSH=/tmp/pwsh-portable/pwsh for pwsh)
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchRemoteProfile } from "../src/remote-profile.ts";
import type { RemoteExecConfig } from "../src/remote-ops.ts";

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

const root = mkdtempSync(join(tmpdir(), "pire-profile-"));
const remoteBase = `/tmp/pire-profile-${Date.now()}`;
try {
	mkdirSync(join(root, "sub", ".pi", "skills", "alpha"), { recursive: true });
	mkdirSync(join(root, "sub", ".pi", "skills", "nested", "deep"), { recursive: true });
	mkdirSync(join(root, "sub", ".pi", "skills", "disabled"), { recursive: true });
	mkdirSync(join(root, "sub", ".pi", "skills", "with-sub", "child"), { recursive: true });
	writeFileSync(join(root, "AGENTS.md"), "ROOT_AGENT_MD\n");
	writeFileSync(join(root, "sub", "CLAUDE.md"), "SUB_CLAUDE_MD\n");
	writeFileSync(
		join(root, "sub", ".pi", "skills", "alpha", "SKILL.md"),
		"---\nname: alpha-skill\ndescription: Alpha skill description\n---\nbody\n",
	);
	writeFileSync(
		join(root, "sub", ".pi", "skills", "nested", "deep", "SKILL.md"),
		"---\ndescription: Deep description\n---\n",
	);
	writeFileSync(
		join(root, "sub", ".pi", "skills", "disabled", "SKILL.md"),
		"---\nname: disabled-skill\ndescription: Disabled skill\n---\n",
	);
	writeFileSync(
		join(root, "sub", ".pi", "skills", "with-sub", "SKILL.md"),
		"---\nname: with-sub\ndescription: Has child\n---\n",
	);
	writeFileSync(
		join(root, "sub", ".pi", "skills", "with-sub", "child", "SKILL.md"),
		"---\nname: shadowed-child\ndescription: Must not load\n---\n",
	);
	writeFileSync(
		join(root, "sub", ".pi", "skills", "beta.md"),
		"---\ndescription: Beta skill description\n---\n",
	);
	writeFileSync(join(root, "sub", ".pi", "skills", "nodesc.md"), "no frontmatter here\n");

	// Upload the fixture tree to B so this works against any remote (not just localhost).
	const tarRes = spawnSync("tar", ["-C", root, "-cf", "-", "."]);
	if (tarRes.status !== 0) throw new Error(`tar failed: ${tarRes.stderr}`);
	const up = spawnSync("ssh", [
		...sshArgs,
		host,
		`rm -rf '${remoteBase}' && mkdir -p '${remoteBase}' && tar -C '${remoteBase}' -xf - && echo UP_OK`,
	], { input: tarRes.stdout });
	if (up.status !== 0 || !String(up.stdout).includes("UP_OK")) {
		throw new Error(`fixture upload to B failed: ${up.stderr}`);
	}

	const config: RemoteExecConfig = {
		host,
		sshArgs,
		backend: (process.env.PIREMOTE_TEST_BACKEND as RemoteExecConfig["backend"]) || undefined,
		powershellPath: process.env.PIREMOTE_TEST_PWSH || undefined,
	};
	console.log(`backend: ${config.backend ?? "auto"}`);

	const profile = await fetchRemoteProfile(config, join(remoteBase, "sub"));
	console.log("contextFiles:", profile.contextFiles.map((f) => f.path));
	console.log("skills:", profile.skills.map((s) => s.name));

	// Context files: global agent dir (if B has one) first, then ancestors outermost → innermost.
	const paths = profile.contextFiles.map((f) => f.path);
	const rootCtxIdx = paths.indexOf(join(remoteBase, "AGENTS.md"));
	const subCtxIdx = paths.indexOf(join(remoteBase, "sub", "CLAUDE.md"));
	expect(rootCtxIdx >= 0, "remote root AGENTS.md found", JSON.stringify(paths));
	expect(subCtxIdx > rootCtxIdx, "child CLAUDE.md comes after ancestor AGENTS.md", JSON.stringify(paths));
	expect(profile.contextFiles[rootCtxIdx].content === "ROOT_AGENT_MD\n", "context content fetched intact");
	expect(profile.contextFiles[subCtxIdx].content === "SUB_CLAUDE_MD\n", "child context content fetched intact");
	// Global agent-dir context: ask B where its agent dir is and whether it has an AGENTS.md.
	const bAgentDir = spawnSync("ssh", [...sshArgs, host, 'echo "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"'], { encoding: "utf8" }).stdout.trim();
	const globalCtx = join(bAgentDir, "AGENTS.md");
	const bHasGlobal = spawnSync("ssh", [...sshArgs, host, `test -f '${globalCtx}' && echo YES || true`], { encoding: "utf8" }).stdout.includes("YES");
	if (bHasGlobal) {
		expect(paths[0] === globalCtx, "remote global agent-dir context comes first", JSON.stringify(paths));
	} else {
		expect(true, "no global agent-dir context on B (skipped)");
	}

	// Skills.
	const byName = new Map(profile.skills.map((s) => [s.name, s]));
	expect(byName.has("alpha-skill"), "SKILL.md skill loaded (frontmatter name)", JSON.stringify([...byName.keys()]));
	expect(byName.get("alpha-skill")!.description === "Alpha skill description", "skill description parsed");
	expect(byName.get("alpha-skill")!.filePath === join(remoteBase, "sub", ".pi", "skills", "alpha", "SKILL.md"), "skill location is the B path", byName.get("alpha-skill")!.filePath);
	expect(byName.has("deep"), "nested SKILL.md discovered with dir-name fallback", JSON.stringify([...byName.keys()]));
	expect(byName.has("with-sub"), "SKILL.md directory treated as skill root");
	expect(!byName.has("shadowed-child"), "no recursion into subdirs of a SKILL.md directory");
	expect(byName.has("disabled-skill"), "frontmatter disable-model-invocation still loaded as skill");
	expect(byName.has("skills"), "root-level *.md skill loaded", JSON.stringify([...byName.keys()]));
	expect(![...byName.values()].some((s) => s.description.includes("no frontmatter")), "markdown without description ignored");

	console.log(`\nALL PROFILE SMOKE TESTS PASSED (${passed} checks)`);
} finally {
	rmSync(root, { recursive: true, force: true });
	spawnSync("ssh", [...sshArgs, host, `rm -rf '${remoteBase}'`]);
}
