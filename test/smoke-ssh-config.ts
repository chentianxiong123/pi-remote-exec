/**
 * Unit tests for the SSH config alias parser (src/ssh-config.ts). Pure file parsing, no SSH.
 * Usage: node test/smoke-ssh-config.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSshAliases, parseSshConfig } from "../src/ssh-config.ts";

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
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const dir = mkdtempSync(join(tmpdir(), "pire-sshcfg-"));
const write = (name: string, content: string) => {
	const p = join(dir, name);
	writeFileSync(p, content);
	return p;
};

try {
	console.log("=== basic Host lines ===");
	{
		const p = write(
			"basic",
			[
				"# comment line",
				"Host laptop",
				"    HostName 192.168.31.204",
				"    User a1",
				"",
				"Host win11 macos",
				"    HostName 192.168.31.12",
				"Host *",
				"    StrictHostKeyChecking no",
				"Host debian",
			].join("\n"),
		);
		expect(eq(listSshAliases(p), ["laptop", "win11", "macos", "debian"]), "multi-alias lines + wildcard skipped", JSON.stringify(listSshAliases(p)));
	}

	console.log("=== wildcards & patterns skipped ===");
	{
		const p = write("wild", ["Host *", "Host *.example.com", "Host host?", "Host real-box", "Host 1.2.3.4"].join("\n"));
		expect(eq(listSshAliases(p), ["real-box", "1.2.3.4"]), "only literal aliases kept");
	}

	console.log("=== comments (whole-line + inline) ===");
	{
		const p = write(
			"comments",
			[
				"# full comment",
				"   # indented comment",
				"Host box1 # inline comment after alias",
				"Host box2",
				"    Port 22 # inline after value",
			].join("\n"),
		);
		expect(eq(listSshAliases(p), ["box1", "box2"]), "inline comments stripped from Host lines");
	}

	console.log("=== case-insensitive keywords; HostKey not confused ===");
	{
		const p = write("case", ["HOST upper", "host lower", "HostKeyAlgorithms +ssh-rsa", "HostKey /etc/ssh/ssh_host_key", "Host mixed"].join("\n"));
		expect(eq(listSshAliases(p), ["upper", "lower", "mixed"]), "HOST/host both match; HostKey* ignored");
	}

	console.log("=== dedup, order preserved ===");
	{
		const p = write("dedup", ["Host a b", "Host b c", "Host a"].join("\n"));
		expect(eq(listSshAliases(p), ["a", "b", "c"]), "dedup keeps first-seen order");
	}

	console.log("=== Include: literal + glob + recursion ===");
	{
		mkdirSync(join(dir, "inc"), { recursive: true });
		writeFileSync(join(dir, "inc", "extra1"), "Host from-include1\nHost shared\n");
		writeFileSync(join(dir, "inc", "extra2"), "Host from-include2\n");
		writeFileSync(join(dir, "inc", "extra3.txt"), "Host from-extra3\n");
		const p = write(
			"with-include",
			["Host main", `Include ${join(dir, "inc")}/extra*`, "Host after-include"].join("\n"),
		);
		const got = listSshAliases(p);
		expect(got.includes("main") && got.includes("after-include"), "main config aliases present");
		expect(got.includes("from-include1") && got.includes("from-include2"), "glob Include pulled in");
		expect(got.includes("from-extra3"), "Include glob matches any extension (ssh does too)");
		expect(got[0] === "main", "order: main config first");
	}

	console.log("=== Include cycle guard ===");
	{
		const a = write("cycle-a", ["Host in-a", "Include cycle-b"].join("\n"));
		const b = write("cycle-b", ["Host in-b", `Include ${a}`].join("\n"));
		writeFileSync(a, ["Host in-a", `Include ${b}`].join("\n")); // a includes b, b includes a
		const got = listSshAliases(a);
		expect(eq(got, ["in-a", "in-b"]), "mutual Include terminates, no dupes");
	}

	console.log("=== missing file → [] ===");
	expect(eq(listSshAliases(join(dir, "nope", "config")), []), "missing config returns empty");

	console.log("=== CRLF + tabs ===");
	{
		const p = write("crlf", "Host crlf1\r\n\tHostName x\r\nHost crlf2\r\n");
		expect(eq(listSshAliases(p), ["crlf1", "crlf2"]), "CRLF/tolerated");
	}

	console.log("=== parseSshConfig: HostName/User/Port per block ===");
{
	const p = write(
		"blocks",
		[
			"Host win11",
			"    HostName 192.168.31.12",
			"    User a1",
			"    Port 2201",
			"",
			"Host debian ubuntu",
			"    HostName 10.0.0.5",
			"    User dev",
			"",
			"Host *",
			"    User nobody",
			"Host box",
			"    HostName 1.2.3.4",
		].join("\n"),
	);
	const byAlias = Object.fromEntries(parseSshConfig(p).map((h) => [h.alias, h]));
	expect(byAlias.win11.HostName === "192.168.31.12" && byAlias.win11.User === "a1" && byAlias.win11.Port === "2201", "win11 block props", JSON.stringify(byAlias.win11));
	expect(byAlias.debian.HostName === "10.0.0.5" && byAlias.debian.User === "dev" && byAlias.debian.Port === "22", "multi-alias block shares props, default port", JSON.stringify(byAlias.debian));
	expect(byAlias.ubuntu.HostName === "10.0.0.5", "second alias of block gets same props");
	expect(byAlias.box.User === "" && byAlias.box.HostName === "1.2.3.4", "wildcard block's User does not leak to next block", JSON.stringify(byAlias.box));
	expect(!("*" in byAlias), "wildcard alias excluded");
}

console.log("=== parseSshConfig: Match block skipped ===");
{
	const p = write(
		"matchblock",
		["Host real", "    HostName 9.9.9.9", "Match host real", "    User conditional", "    Port 3333"].join("\n"),
	);
	const byAlias = Object.fromEntries(parseSshConfig(p).map((h) => [h.alias, h]));
	expect(byAlias.real.User === "" && byAlias.real.Port === "22", "Match-block props not applied to Host block", JSON.stringify(byAlias.real));
}

console.log("=== parseSshConfig: Include brings full blocks ===");
{
	mkdirSync(join(dir, "inc2"), { recursive: true });
	writeFileSync(join(dir, "inc2", "more"), "Host included-box\n    HostName 8.8.8.8\n    User root\n");
	const p = write("inc-main", [`Include ${join(dir, "inc2")}/more`, "Host main-box"].join("\n"));
	const byAlias = Object.fromEntries(parseSshConfig(p).map((h) => [h.alias, h]));
	expect(byAlias["included-box"]?.HostName === "8.8.8.8" && byAlias["included-box"]?.User === "root", "included block parsed with props", JSON.stringify(byAlias["included-box"]));
	expect(byAlias["main-box"] !== undefined, "main alias still present");
}
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(`\nALL SSH-CONFIG SMOKE TESTS PASSED (${passed} checks)`);