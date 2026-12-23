/**
 * Tests for remote-mcp.ts: B's mcp.json is fetched over SSH, stdio servers are wrapped so the
 * server process starts ON B, loopback http servers get an ssh -L tunnel, and everything is
 * cleanly unregistered on disable.
 *
 * Usage: node test/smoke-mcp.ts [ssh-target] [port]
 *
 * The integration part needs an SSH target (localhost or the alpine container). It writes only
 * to a scratch dir on B (/tmp/pi-mcp-work) and never touches B's ~/.pi/agent/mcp.json. Server
 * names that exist in A's own mcp.json are exercised through the skip path, so nothing real is
 * ever registered or spawned (the fake pi only stores registrations; nothing connects).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { disableRemoteMcp, fetchRemoteMcpConfigs, loadLocalMcpNames, mergeMcpConfigs, planMcpServers, enableRemoteMcp, remoteToken } from "../src/remote-mcp.ts";
import type { RemoteExecConfig } from "../src/remote-ops.ts";

const host = process.argv[2] ?? "localhost";
const port = process.argv[3];
const sshArgList = [
	"-o",
	"BatchMode=yes",
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"StrictHostKeyChecking=no",
	...(port ? ["-p", port] : []),
];
const WORK = "/tmp/pi-mcp-work";

let passed = 0;
let skipped = 0;
function expect(cond: boolean, label: string, detail = "") {
	if (cond) {
		passed++;
		console.log(`  PASS  ${label}`);
	} else {
		console.error(`  FAIL  ${label}${detail ? `: ${detail}` : ""}`);
		process.exit(1);
	}
}
function skip(label: string) {
	skipped++;
	console.log(`  SKIP  ${label}`);
}

function ssh(script: string): string {
	const r = spawnSync("ssh", [...sshArgList, host, script], { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`ssh failed (${r.status}): ${r.stderr}`);
	return r.stdout;
}

const config: RemoteExecConfig = {
	host,
	sshArgs: sshArgList,
	controlMaster: false,
	...(process.env.PIREMOTE_TEST_BACKEND === "powershell"
		? { backend: "powershell" as const, powershellPath: process.env.PIREMOTE_TEST_PWSH ?? "pwsh" }
		: {}),
};

// ---------------------------------------------------------------------------------------------
// Unit: merge rules (pi's own precedence)
// ---------------------------------------------------------------------------------------------
console.log("merge:");
{
	const user = {
		a: { command: "npx", args: ["-y", "a"], env: { TOKEN: "keep" } },
		b: { command: "npx", args: ["-y", "b"] },
	};
	const project = {
		a: { enabled: false }, // partial override: keeps command/env, flips enabled
		c: { command: "sh", args: ["-c", "echo c"] }, // new entry
	};
	const merged = mergeMcpConfigs(user, project);
	expect((merged.a as any).enabled === false && (merged.a as any).command === "npx" && (merged.a as any).env.TOKEN === "keep", "partial project override keeps command/env, flips enabled");
	expect((merged.b as any).command === "npx", "user entry untouched");
	expect((merged.c as any).command === "sh", "project-only entry added");
}

// ---------------------------------------------------------------------------------------------
// Unit: planning
// ---------------------------------------------------------------------------------------------
console.log("plan:");
{
	const merged = {
		ok_stdio: { command: "~/bin/server", args: ["--data", "~/x y"], cwd: "rel", env: { API_KEY: "s3cret", "BAD-KEY": "x" } },
		abs_cwd: { command: "node", args: ["s.js"], cwd: "/opt/srv" },
		http_lan: { url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
		http_loop: { url: "http://localhost:9123/mcp" },
		off: { command: "sh", enabled: false },
		"bad!name": { command: "sh" },
		neither: { description: "no command/url" },
		onA: { command: "sh" },
	};
	const plan = planMcpServers(config, "/base/cwd", merged, new Set(["onA"]));
	const byName = Object.fromEntries(plan.entries.map((e) => [e.name, e]));

	expect(plan.skipped.some((s) => s.name === "off" && /enabled: false/.test(s.reason)), "enabled:false skipped");
	expect(plan.skipped.some((s) => s.name === "bad!name"), "invalid name skipped");
	expect(plan.skipped.some((s) => s.name === "neither"), "entry without command/url skipped");
	expect(plan.skipped.some((s) => s.name === "onA" && /precedence/.test(s.reason)), "name defined on A skipped with precedence reason");

	const ok = byName.ok_stdio;
	expect(!!ok && ok.config.command === "ssh", "stdio wrapped to ssh");
	const remoteCmd = String((ok.config.args as string[])[(ok.config.args as string[]).length - 1]);
	expect(remoteCmd.includes(`cd '/base/cwd/rel'`), "relative cwd joined with mapped cwd");
	expect(remoteCmd.includes(`"$HOME"/bin/server`), "~/ in command expands to B's $HOME");
	expect(remoteCmd.includes(`'--data'`), "args quoted");
	expect(remoteCmd.includes(`"$HOME"/'x y'`), "~/ in arg expands, spaces quoted");
	expect(remoteCmd.includes(`export API_KEY="s3cret"`), "env exported for B");
	expect(!remoteCmd.includes("BAD-KEY") && plan.warnings.some((w) => w.includes("BAD-KEY")), "invalid env key dropped with warning");
	const sshArgs = ok.config.args as string[];
	expect(sshArgs.includes(host) && sshArgs.indexOf(host) === sshArgs.length - 2, "host is second-to-last ssh arg");
	expect(!sshArgs.some((a) => a.startsWith("-o") && a.includes("ControlMaster")), "no ControlMaster on wrapped server connection");
	expect(ok.config.type === "stdio" && ok.config.cwd === undefined && ok.config.env === undefined, "B-side cwd/env fields stripped from local registration");

	expect(byName.abs_cwd && String((byName.abs_cwd.config.args as string[]).at(-1)).includes(`cd '/opt/srv'`), "absolute cwd used as-is");
	expect(byName.http_lan && !byName.http_lan.tunnel && byName.http_lan.config.url === "https://example.com/mcp", "LAN http passed through untouched");
	expect(byName.http_loop && byName.http_loop.tunnel?.port === 9123 && byName.http_loop.tunnel?.hostname === "127.0.0.1", "loopback http gets tunnel plan (localhost→127.0.0.1)");

	expect(remoteToken("~") === '"$HOME"', "remoteToken(~)");
	expect(remoteToken("plain") === "'plain'", "remoteToken(plain) quotes");
}

// ---------------------------------------------------------------------------------------------
// Integration over SSH
// ---------------------------------------------------------------------------------------------
console.log("integration:");
ssh(`rm -rf ${WORK} /tmp/pire-mcp-proof && mkdir -p ${WORK}/.pi`);

// A tiny HTTP server on B for the tunnel test (node if present; else busybox httpd; else skip).
let httpServer: { kill(): void } | null = null;
let bHttpPort = 0;
const nodeCheck = spawnSync("ssh", [...sshArgList, host, "command -v node"], { encoding: "utf8" });
if (nodeCheck.status === 0) {
	const script = `node -e 'const s=require("http").createServer((q,r)=>r.end("PIRE_B_HTTP_OK"));s.listen(0,"127.0.0.1",()=>console.log(s.address().port));setInterval(()=>{},1e9)'`;
	const child = spawn("ssh", [...sshArgList, host, script], { stdio: ["ignore", "pipe", "ignore"] });
	bHttpPort = await new Promise<number>((resolve, reject) => {
		let buf = "";
		const timer = setTimeout(() => reject(new Error("no port from B http server")), 10000);
		child.stdout.on("data", (d: Buffer) => {
			buf += d.toString();
			const m = buf.match(/^\s*(\d+)\s*$/m);
			if (m) {
				clearTimeout(timer);
				resolve(Number(m[1]));
			}
		});
		child.on("error", reject);
	});
	httpServer = child;
} else {
	skip("no node on B — tunnel test skipped");
}

const mcpJson = {
	mcpServers: {
		pire_run: {
			command: "sh",
			args: ["-c", "hostname > /tmp/pire-mcp-proof; printf '%s' \"$PIRE_MCP_ENV\" >> /tmp/pire-mcp-proof"],
			env: { PIRE_MCP_ENV: "hello-from-entry" },
		},
		...(bHttpPort ? { pire_tun: { url: `http://127.0.0.1:${bHttpPort}/mcp` } } : {}),
		// same name as a server in A's own mcp.json on this machine (if any) — exercises the skip
		mysearch: { command: "sh", args: ["-c", "echo SHOULD_NOT_RUN"] },
	},
};
ssh(`cat > ${WORK}/.pi/mcp.json <<'EOF'\n${JSON.stringify(mcpJson, null, 2)}\nEOF`);

// fetch + merge over SSH
const merged = await fetchRemoteMcpConfigs(config, WORK);
expect(!!(merged.pire_run as any)?.command, "fetch: project mcp.json entry arrives");
expect(!!(merged.mysearch as any), "fetch: merge keeps all entries (filtering happens at plan time)");

// Register through a FAKE pi (stores only — nothing connects, nothing spawns by itself).
const registered = new Map<string, any>();
const unregistered: string[] = [];
const notifications: Array<{ msg: string; level: string }> = [];
const fakePi = {
	registerMcpServer: (name: string, cfg: any) => {
		if (registered.has(name)) throw new Error(`duplicate: ${name}`);
		registered.set(name, cfg);
	},
	unregisterMcpServer: (name: string) => {
		unregistered.push(name);
		registered.delete(name);
	},
} as never;

const localNames = loadLocalMcpNames(process.cwd());
const state = await enableRemoteMcp(fakePi, config, WORK, process.cwd(), (msg, level) => notifications.push({ msg, level }));
expect(!!state, "enableRemoteMcp returned state");
expect(registered.has("pire_run"), "pire_run registered");
expect(!registered.has("mysearch") || !localNames.has("mysearch"), "mysearch skipped when defined on A");
if (localNames.has("mysearch")) {
	expect(!registered.has("mysearch"), "mysearch NOT registered (A precedence)");
	expect(notifications.some((n) => n.msg.includes("mysearch") && n.msg.includes("skipped")), "skip reported via notify");
}
if (bHttpPort) {
	expect(registered.has("pire_tun"), "pire_tun registered (with tunnel)");
	const url = String(registered.get("pire_tun")?.url);
	expect(/http:\/\/127\.0\.0\.1:\d+\/mcp/.test(url), `tunnel url rewritten to local port (${url})`);
	const res = await fetch(url);
	const text = await res.text();
	expect(res.status === 200 && text === "PIRE_B_HTTP_OK", "HTTP over ssh -L tunnel reaches B's server");
}

// The wrapped stdio server, spawned exactly like pi's MCP client would, must run ON B.
const runCfg = registered.get("pire_run");
expect(runCfg?.command === "ssh", "pire_run local process is ssh");
await new Promise<void>((resolve, reject) => {
	const child = spawn(String(runCfg.command), runCfg.args as string[], { stdio: "ignore" });
	child.on("error", reject);
	child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`wrapped server exit ${code}`))));
});
const bHostname = ssh("hostname").trim();
const proof = ssh("cat /tmp/pire-mcp-proof").trim();
expect(proof.includes(bHostname), `stdio server ran on B (proof contains B hostname ${bHostname}, got ${proof.split("\n")[0]})`);
expect(proof.includes("hello-from-entry"), "entry env exported inside B's wrapper");

// Disable: everything unregistered, tunnels dead.
const tunUrlBefore = bHttpPort ? String(registered.get("pire_tun")?.url ?? "") : "";
disableRemoteMcp(fakePi, state);
expect(state.registered.every((n) => unregistered.includes(n)), "disable unregisters every registered server");
if (bHttpPort && tunUrlBefore) {
	let stillOpen = false;
	try {
		const r = await fetch(tunUrlBefore);
		stillOpen = r.ok;
	} catch {
		stillOpen = false; // connection refused — tunnel is gone
	}
	expect(!stillOpen, "tunnel closed after disable");
}

// Cleanup
httpServer?.kill("SIGTERM");
ssh(`rm -rf ${WORK} /tmp/pire-mcp-proof`);

console.log(`\nsmoke-mcp: ${passed} passed, ${skipped} skipped`);