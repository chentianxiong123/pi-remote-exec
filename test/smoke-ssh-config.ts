/**
 * Unit tests for the SSH config alias parser (src/ssh-config.ts). Pure file parsing, no SSH.
 * Usage: node test/smoke-ssh-config.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSshAliases } from "../src/ssh-config.ts";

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
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(`\nALL SSH-CONFIG SMOKE TESTS PASSED (${passed} checks)`);