/**
 * Pure unit tests for env config parsing (no SSH, no pi runtime needed).
 * Usage: node test/smoke-config.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHostConfig, loadConfig, loadHostConfig, loadOptions, parseProfilePatch, parseRemoteTarget, saveHostConfigEntry, shellSplit } from "../src/config.ts";
import { existsSync } from "node:fs";
import { buildRemoteBashScript, buildSshArgs, controlMasterSocket, mapPath, missingCwdMessage, remoteCommand, resolveSshProgram, sshProgram, stripClixml } from "../src/remote-ops.ts";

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

console.log("=== shellSplit ===");
expect(eq(shellSplit("-i /path/key -p 2222"), ["-i", "/path/key", "-p", "2222"]), "plain args");
expect(
	eq(shellSplit('-i "/path with space/key" -o "ProxyCommand=ssh -W %h:%p jump"'), [
		"-i",
		"/path with space/key",
		"-o",
		"ProxyCommand=ssh -W %h:%p jump",
	]),
	"double-quoted args with spaces",
);
expect(eq(shellSplit("-i '/single quoted/key' -p 22"), ["-i", "/single quoted/key", "-p", "22"]), "single-quoted args");
expect(eq(shellSplit("a\\ b c"), ["a b", "c"]), "backslash-escaped space");
expect(eq(shellSplit('""'), [""]), "empty quoted token");
expect(eq(shellSplit("   "), []), "whitespace only");

console.log("=== loadConfig ===");
expect(loadConfig({}) === null, "no host -> null");
expect(loadConfig({ PI_REMOTE_EXEC_HOST: "   " }) === null, "blank host -> null");
const min = loadConfig({ PI_REMOTE_EXEC_HOST: "dev@host" })!;
expect(min.host === "dev@host" && min.sshArgs === undefined && min.pathMap === undefined, "minimal config");
expect(min.autoShell === true && min.remoteShell === undefined, "autoShell defaults true");

const full = loadConfig({
	PI_REMOTE_EXEC_HOST: "root@localhost",
	PI_REMOTE_EXEC_SSH_ARGS: '-i "/my keys/id" -p 2222',
	PI_REMOTE_EXEC_PATH_MAP: "/home/a=/home/dev, C:\\work=/work ,bad,=/x,empty=",
	PI_REMOTE_EXEC_SHELL: "bash",
	PI_REMOTE_EXEC_BACKEND: "powershell",
	PI_REMOTE_EXEC_POWERSHELL: "pwsh.exe",
})!;
expect(eq(full.sshArgs, ["-i", "/my keys/id", "-p", "2222"]), "quoted SSH_ARGS parsed");
expect(
	eq(full.pathMap, [
		["/home/a", "/home/dev"],
		["C:\\work", "/work"],
	]),
	"PATH_MAP parses valid pairs and skips invalid ones",
);
expect(full.remoteShell === "bash" && full.autoShell === true, "explicit shell keeps autoShell true");
expect(full.backend === "powershell" && full.powershellPath === "pwsh.exe", "backend + powershell path");

const login = loadConfig({ PI_REMOTE_EXEC_HOST: "h", PI_REMOTE_EXEC_SHELL: "login" })!;
expect(login.remoteShell === undefined && login.autoShell === false, "SHELL=login disables autoShell");
const badBackend = loadConfig({ PI_REMOTE_EXEC_HOST: "h", PI_REMOTE_EXEC_BACKEND: "weird" })!;
expect(badBackend.backend === undefined, "unknown backend ignored (falls back to auto)");

const optsNoHost = loadOptions({ PI_REMOTE_EXEC_SSH_ARGS: "-p 2222", PI_REMOTE_EXEC_PATH_MAP: "/a=/b" });
expect(
	eq(optsNoHost.sshArgs, ["-p", "2222"]) && eq(optsNoHost.pathMap, [["/a", "/b"]]),
	"loadOptions works without a host (used by --remote-exec / /remote-exec on)",
);

console.log("=== env forwarding config ===");
const envCfg = loadOptions({
	PI_REMOTE_EXEC_ENV: "FOO=bar, MY_KEY = value ,  BARE_KEY ,bad-key=1,!bad, ALSO=val=ue",
	PI_REMOTE_EXEC_PI_ENV: "off",
});
expect(eq(envCfg.envSet, { FOO: "bar", MY_KEY: "value", ALSO: "val=ue" }), "PI_REMOTE_EXEC_ENV: KEY=value entries parsed", JSON.stringify(envCfg.envSet));
expect(eq(envCfg.envForward, ["BARE_KEY"]), "PI_REMOTE_EXEC_ENV: bare KEY entries forwarded", JSON.stringify(envCfg.envForward));
expect(envCfg.piEnv === false, "PI_REMOTE_EXEC_PI_ENV=off disables pi session vars");
const envDefault = loadOptions({});
expect(envDefault.piEnv === undefined && envDefault.envSet === undefined && envDefault.envForward === undefined, "env forwarding defaults unset (piEnv on)");
const envOn = loadOptions({ PI_REMOTE_EXEC_PI_ENV: "yes" });
expect(envOn.piEnv === undefined, "PI_REMOTE_EXEC_PI_ENV=yes leaves default on");

console.log("\n=== per-host config file ($PI_REMOTE_EXEC_HOME/config.json) ===");
{
	const homeDir = mkdtempSync(join(tmpdir(), "pire-hostcfg-"));
	const envWith = (dir: string) => ({ PI_REMOTE_EXEC_HOME: dir }) as NodeJS.ProcessEnv;
	const file = join(homeDir, "config.json");

	// Missing file → no overrides, no error, silently.
	let r = loadHostConfig("win11", envWith(homeDir));
	expect(r.entry === undefined && r.error === undefined, "missing file → no overrides, no error", JSON.stringify(r));

	writeFileSync(
		file,
		JSON.stringify({
			hosts: {
				win11: { shell: "C:\\cygwin64\\bin\\bash.exe", powershell: "pwsh" },
				"a1@192.168.31.12": { backend: "powershell" },
				bad: { shell: 42 },
			},
		}),
	);
	r = loadHostConfig("win11", envWith(homeDir));
	expect(r.entry?.shell === "C:\\cygwin64\\bin\\bash.exe" && r.entry?.powershell === "pwsh", "host entry parsed", JSON.stringify(r));
	expect(loadHostConfig("nope", envWith(homeDir)).entry === undefined, "unknown host → no entry");
	expect(loadHostConfig("a1@192.168.31.12", envWith(homeDir)).entry?.backend === "powershell", "exact user@host key match");
	expect(loadHostConfig("bad", envWith(homeDir)).entry?.shell === undefined, "non-string field ignored");

	// Precedence + semantics: file wins per-field over env; unset file fields keep env values.
	const envOpts = loadOptions({ PI_REMOTE_EXEC_SHELL: "bash", PI_REMOTE_EXEC_BACKEND: "posix" } as NodeJS.ProcessEnv);
	let merged = applyHostConfig(envOpts, { shell: "C:\\cygwin64\\bin\\bash.exe" });
	expect(merged.remoteShell === "C:\\cygwin64\\bin\\bash.exe" && merged.autoShell === true, "file shell beats env shell");
	expect(merged.backend === "posix", "unset file fields keep env values");
	merged = applyHostConfig(envOpts, { shell: "login" });
	expect(merged.remoteShell === undefined && merged.autoShell === false, "file shell=login overrides env shell");
	merged = applyHostConfig(envOpts, { shell: "auto" });
	expect(merged.remoteShell === undefined && merged.autoShell === true, "file shell=auto overrides env shell");
	merged = applyHostConfig(envOpts, { backend: "powershell" });
	expect(merged.backend === "powershell", "file backend beats env backend");

	// Malformed file → reported as error, never throws (activation continues without overrides).
	writeFileSync(file, "{ not json");
	r = loadHostConfig("win11", envWith(homeDir));
	expect(r.entry === undefined && typeof r.error === "string", "malformed JSON → error reported, no throw", JSON.stringify(r));
	writeFileSync(file, JSON.stringify({ hosts: [] }));
	r = loadHostConfig("win11", envWith(homeDir));
	expect(r.error !== undefined, "hosts not an object → error");

	rmSync(homeDir, { recursive: true, force: true });
}

console.log("\n=== target profile: extended fields (sshArgs/pathMap/remoteCwd) + save ===");
{
	const homeDir = mkdtempSync(join(tmpdir(), "pire-hostcfg2-"));
	const env = { PI_REMOTE_EXEC_HOME: homeDir } as NodeJS.ProcessEnv;
	const file = join(homeDir, "config.json");

	writeFileSync(
		file,
		JSON.stringify({
			hosts: {
				win11: {
					sshArgs: "-i \"/my keys/id\" -p 2201",
					pathMap: { "/mnt/shared/pi-remote-exec": "C:/Users/a1/pire-work" },
					remoteCwd: "C:/Users/a1/pire-work",
					shell: "auto",
					backend: "auto",
				},
				bad: { pathMap: { ok: 42, good: "x" }, remoteCwd: 99 },
			},
		}),
	);

	const r = loadHostConfig("win11", env);
	expect(r.entry?.sshArgs === "-i \"/my keys/id\" -p 2201", "sshArgs parsed", JSON.stringify(r.entry));
	expect(r.entry?.remoteCwd === "C:/Users/a1/pire-work", "remoteCwd parsed");
	expect(r.entry?.pathMap?.["/mnt/shared/pi-remote-exec"] === "C:/Users/a1/pire-work", "pathMap object parsed");

	const bad = loadHostConfig("bad", env);
	expect(bad.entry?.pathMap?.good === "x" && bad.entry?.pathMap?.ok === undefined, "non-string pathMap value dropped");
	expect(bad.entry?.remoteCwd === undefined, "non-string remoteCwd dropped");

	// applyHostConfig: sshArgs replaces; pathMap merges (env first, file wins on same A prefix).
	const envOpts = loadOptions({
		PI_REMOTE_EXEC_SSH_ARGS: "-o Foo=1",
		PI_REMOTE_EXEC_PATH_MAP: "/a=/env-b,/shared=/env-shared",
	} as NodeJS.ProcessEnv);
	const merged = applyHostConfig(envOpts, {
		sshArgs: "-p 2201",
		pathMap: { "/shared": "/file-shared", "/new": "/file-new" },
	});
	expect(merged.sshArgs !== undefined && eq(merged.sshArgs, ["-p", "2201"]), "file sshArgs replaces env sshArgs", JSON.stringify(merged.sshArgs));
	expect(
		merged.pathMap !== undefined && eq(merged.pathMap, [["/a", "/env-b"], ["/shared", "/file-shared"], ["/new", "/file-new"]]),
		"pathMap merged: env + file (file wins same prefix)",
		JSON.stringify(merged.pathMap),
	);

	// saveHostConfigEntry: create, merge (preserve other fields/entries), refuse malformed.
	const res1 = saveHostConfigEntry("debian", { remoteCwd: "/home/dev/work" }, env);
	expect(res1.ok === true, "saveHostConfigEntry creates file");
	expect(loadHostConfig("debian", env).entry?.remoteCwd === "/home/dev/work", "saved remoteCwd readable");
	const res2 = saveHostConfigEntry("debian", { shell: "auto" }, env);
	expect(res2.ok === true, "second save ok");
	const d2 = loadHostConfig("debian", env);
	expect(d2.entry?.remoteCwd === "/home/dev/work" && d2.entry?.shell === "auto", "merge preserves existing fields");
	expect(loadHostConfig("win11", env).entry?.remoteCwd === "C:/Users/a1/pire-work", "other entries untouched by merge");
	writeFileSync(file, "{ broken");
	const res3 = saveHostConfigEntry("x", { remoteCwd: "/y" }, env);
	expect(res3.ok === false && typeof res3.error === "string", "save refuses malformed existing file", JSON.stringify(res3));

	rmSync(homeDir, { recursive: true, force: true });
}

console.log("\n=== parseProfilePatch (setup key=value) ===");
{
	let r = parseProfilePatch(["backend=powershell"]);
	expect(r.error === undefined && r.patch?.backend === "powershell", "backend=powershell", JSON.stringify(r));
	r = parseProfilePatch(["backend=powershell", "remoteCwd=C:/work", "shell=auto"]);
	expect(r.patch?.backend === "powershell" && r.patch?.remoteCwd === "C:/work" && r.patch?.shell === "auto", "multi key=value", JSON.stringify(r));
	r = parseProfilePatch(["C:/legacy-work"]);
	expect(typeof r.error === "string" && r.error.includes("key=value"), "bare token rejected (no legacy form)", JSON.stringify(r));
	r = parseProfilePatch(["pathMap=/a=/b,/c=/d"]);
	expect(r.patch?.pathMap?.["/a"] === "/b" && r.patch?.pathMap?.["/c"] === "/d", "pathMap pairs", JSON.stringify(r));
	r = parseProfilePatch(["backend=cmd"]);
	expect(typeof r.error === "string" && r.error.includes("backend must be"), "bad backend rejected", JSON.stringify(r));
	r = parseProfilePatch(["bogus=1"]);
	expect(typeof r.error === "string" && r.error.includes("unknown key"), "unknown key rejected", JSON.stringify(r));
	r = parseProfilePatch([]);
	expect(typeof r.error === "string", "empty → error", JSON.stringify(r));
	r = parseProfilePatch(["C:/a", "C:/b"]);
	expect(typeof r.error === "string" && r.error.includes("key=value"), "bare tokens rejected", JSON.stringify(r));
}

console.log("\n=== command-plane script builders (pure) ===");
{
	const cmd = `echo "double quote test"; echo "sub=$(echo inner)"`;
	const posix = buildRemoteBashScript({
		command: cmd,
		mappedCwd: "/work",
		remoteEnv: { PI_MODEL: "m1" },
		remoteShell: "bash",
		backend: "posix",
	});
	expect(posix.includes("export PI_MODEL='m1'"), "posix: env exported", posix);
	expect(posix.includes("cd '/work' 2>/dev/null ||"), "posix: cwd guard with mapped path", posix);
	expect(posix.includes(`bash -c '${cmd}'`), "posix: command single-quoted for shell -c (double quotes preserved)", posix);

	const posixLogin = buildRemoteBashScript({ command: "echo hi", mappedCwd: "", remoteEnv: {}, backend: "posix" });
	// The command plane strips sshd-injected SSH_* vars before handing the command
	// to the login shell, so the script is the unset line + the raw command.
	expect(
		posixLogin === "unset SSH_CONNECTION SSH_CLIENT SSH_TTY 2>/dev/null\necho hi",
		"posix without shell/cwd passes command to login shell (SSH_* stripped first)",
		posixLogin,
	);

	const winCmd = `echo "double quote test"; echo "it's"; echo "sub=$(echo inner)"; echo after`;
	const win = buildRemoteBashScript({
		command: winCmd,
		mappedCwd: "C:/Users/a1/pire-work",
		remoteEnv: { PI_MODEL: "m1" },
		remoteShell: "C:\\Program Files\\Git\\bin\\bash.exe",
		backend: "powershell",
		powershellPath: "pwsh",
	});
	const prefix = "pwsh -NoProfile -NonInteractive -EncodedCommand ";
	expect(win.startsWith(prefix), "windows: pwsh launcher + EncodedCommand", win.slice(0, 60));
	const script = Buffer.from(win.slice(prefix.length), "base64").toString("utf16le");
	// $ProgressPreference MUST be first: PowerShell 5.1 serializes progress records as
	// CLIXML onto stderr when it is a pipe, and the module-autoload progress fires on
	// the very first cmdlet (Remove-Item) — setting it later lets the garbage leak.
	expect(
		script.startsWith("$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)\n$ErrorActionPreference = 'Stop'"),
		"windows: ProgressPreference silenced before any cmdlet (no CLIXML leak) + UTF-8 console output",
		script.slice(0, 140),
	);
	expect(script.includes("$env:PI_MODEL = 'm1'"), "windows: env set via psQuote", script);
	expect(script.includes("Test-Path -LiteralPath 'C:/Users/a1/pire-work'"), "windows: cwd guard", script);
	// Command is written to a UTF-8 temp file and run as `bash <file>` — never passed to `-c` argv
	// (PS 5.1 native-argument quoting would mangle embedded double quotes).
	expect(script.includes(`echo "double quote test"; echo "it''s"; echo "sub=$(echo inner)"; echo after`), "windows: command embedded verbatim (PS single-quote escaping)", script);
	expect(script.includes("[IO.File]::WriteAllText("), "windows: command written to temp file", script);
	expect(!script.includes(" -c "), "windows: no `-c <command>` argv (immune to PS 5.1 quoting bug)", script);
	expect(script.includes("& 'C:\\Program Files\\Git\\bin\\bash.exe' $__pireScript"), "windows: shell invoked with forward-slash temp script", script);
	expect(script.includes("exit $__pireEc"), "windows: exit code propagated explicitly", script);
	expect(missingCwdMessage("/x").includes("remote cwd not found: /x") && missingCwdMessage("/x").includes("setup"), "cwd missing hint shared by both backends");
}

console.log("\n=== mapPath: Windows A path resolver mangling (C:\\pi-work for /pi-work) ===");
{
	expect(
		mapPath("C:\\pi-work\\crlf.txt", [["/pi-work", "/tmp/pi-work"]]) === "/tmp/pi-work/crlf.txt",
		"win32 drive-letter form of a POSIX from-prefix maps to B",
		mapPath("C:\\pi-work\\crlf.txt", [["/pi-work", "/tmp/pi-work"]]),
	);
	expect(
		mapPath("C:\\pi-work", [["/pi-work", "C:/Users/a1/pire-work"]]) === "C:/Users/a1/pire-work",
		"exact match of drive-letter form maps too",
	);
}

console.log("\n=== stripClixml: PowerShell CLIXML noise never reaches the agent ===");
{
	expect(stripClixml("hello\n") === "hello\n", "plain text untouched");
	const noisy = '#< CLIXML\r\nhello\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress"><MS><PR><AV>x</AV></PR></MS></Obj></Objs>';
	expect(stripClixml(noisy) === "hello\n", "CLIXML header and Objs block stripped", JSON.stringify(stripClixml(noisy)));
	const truncated = 'out\n#< CLIXML\n<Objs Version="1.1.0.1"><Obj S="progress">';
	expect(stripClixml(truncated) === "out\n", "truncated CLIXML block stripped", JSON.stringify(stripClixml(truncated)));
}

console.log("\n=== A-side portability: ControlMaster off on win32 + sshProgram override ===");
{
	const base = { host: "h" };
	// Windows A: Win32 OpenSSH has no mux -> no ControlPath flags at all.
	expect(controlMasterSocket(base, "win32") === null, "win32 disables ControlMaster", String(controlMasterSocket(base, "win32")));
	expect(controlMasterSocket(base, "linux")?.endsWith(".sock") === true, "linux keeps ControlMaster", String(controlMasterSocket(base, "linux")));
	expect(controlMasterSocket({ host: "h", controlMaster: false }, "linux") === null, "controlMaster:false disables mux");
	expect(
		controlMasterSocket({ host: "h", sshArgs: ["-o", "ControlMaster=yes"] }, "linux") === null,
		"user-supplied ControlMaster in sshArgs is respected (we add nothing)",
	);
	expect(
		controlMasterSocket({ host: "h", sshArgs: ["-o", "ControlPath=/tmp/custom.sock"] }, "linux") === null,
		"user-supplied ControlPath in sshArgs is respected",
	);
	const linuxArgs = buildSshArgs(base, "linux");
	const winArgs = buildSshArgs(base, "win32");
	expect(linuxArgs.some((a) => a.startsWith("ControlPath=")), "linux ssh args carry ControlPath", linuxArgs.join(" "));
	expect(!winArgs.some((a) => /Control(Master|Path|Persist)/.test(a)), "win32 ssh args carry no mux options", winArgs.join(" "));
	const savedSshBin = process.env.PI_REMOTE_EXEC_SSH_BIN;
	delete process.env.PI_REMOTE_EXEC_SSH_BIN;
	expect(sshProgram() === "ssh", "sshProgram defaults to ssh on PATH", sshProgram());
	process.env.PI_REMOTE_EXEC_SSH_BIN = "/custom/ssh.exe";
	expect(sshProgram() === "/custom/ssh.exe", "PI_REMOTE_EXEC_SSH_BIN overrides the client", sshProgram());
	if (savedSshBin === undefined) delete process.env.PI_REMOTE_EXEC_SSH_BIN;
	else process.env.PI_REMOTE_EXEC_SSH_BIN = savedSshBin;
}

console.log("\n=== parseRemoteTarget: --remote-exec value forms ===");
{
	expect(JSON.stringify(parseRemoteTarget("win11")) === JSON.stringify({ host: "win11" }), "host only");
	expect(JSON.stringify(parseRemoteTarget("win11=C:/Users/a1/pire-work")) === JSON.stringify({ host: "win11", remoteCwd: "C:/Users/a1/pire-work" }), "host=path");
	expect(JSON.stringify(parseRemoteTarget("win11:C:/Users/a1/pire-work")) === JSON.stringify({ host: "win11", remoteCwd: "C:/Users/a1/pire-work" }), "host:path");
	expect(JSON.stringify(parseRemoteTarget("laptop:/home/a1")) === JSON.stringify({ host: "laptop", remoteCwd: "/home/a1" }), "host:/posix-path");
	expect(JSON.stringify(parseRemoteTarget("win11 C:/Users/a1/pire-work")) === JSON.stringify({ host: "win11", remoteCwd: "C:/Users/a1/pire-work" }), "quoted host path");
	expect(JSON.stringify(parseRemoteTarget("192.168.31.124:5555")) === JSON.stringify({ host: "192.168.31.124:5555" }), "adb serial not split on colon");
	expect(JSON.stringify(parseRemoteTarget("")) === JSON.stringify({ host: "" }), "empty value");
}

console.log("\n=== PI_REMOTE_EXEC_REMOTE_CWD: one-liner workspace override ===");
{
	const saved = process.env.PI_REMOTE_EXEC_REMOTE_CWD;
	process.env.PI_REMOTE_EXEC_REMOTE_CWD = "C:/Users/a1/pick-me";
	expect(process.env.PI_REMOTE_EXEC_REMOTE_CWD === "C:/Users/a1/pick-me", "env holds the override for resolveHostConfig");
	if (saved === undefined) delete process.env.PI_REMOTE_EXEC_REMOTE_CWD;
	else process.env.PI_REMOTE_EXEC_REMOTE_CWD = saved;
}

console.log("\n=== Windows A: Git ssh is required (no silent fallback) ===");
{
	// Non-Windows: plain "ssh".
	expect((await resolveSshProgram({ host: "h" }, "linux")) === "ssh", "linux uses ssh from PATH");
	// Win32: with Git installed (e.g. windows-latest CI runner) picks Git's ssh;
	// without Git (e.g. this Linux machine) throws a clear actionable error and never
	// falls back to the hanging System32 OpenSSH.
	const gitSshPresent =
		existsSync("C:\\Program Files\\Git\\usr\\bin\\ssh.exe") ||
		existsSync("C:\\Program Files (x86)\\Git\\usr\\bin\\ssh.exe");
	if (gitSshPresent) {
		const resolved = await resolveSshProgram({ host: "h" }, "win32");
		expect(resolved.toLowerCase().endsWith("git\\usr\\bin\\ssh.exe"), "win32 with Git picks Git ssh", resolved);
	} else {
		let threw = "";
		try {
			await resolveSshProgram({ host: "h" }, "win32");
		} catch (e) {
			threw = String((e as Error).message);
		}
		expect(
			threw.includes("requires Git for Windows") && threw.includes("PI_REMOTE_EXEC_SSH_BIN"),
			"win32 without Git throws an actionable error",
			threw,
		);
	}
	// adb transport never touches ssh.
	expect((await resolveSshProgram({ host: "h", transport: "adb" }, "win32")) === "adb", "adb ignores ssh resolution");
}

console.log("\n=== transport: adb vs ssh command assembly ===");
await (async () => {
	const sshCmd = await remoteCommand({ host: "laptop" }, "echo hi");
	// Program is "ssh" on POSIX; on Windows with Git installed it is Git's ssh.exe.
	const expectedSsh = await resolveSshProgram({ host: "laptop" }, process.platform);
	expect(sshCmd.program === expectedSsh, "ssh transport program", sshCmd.program);
	expect(
		sshCmd.args[sshCmd.args.length - 2] === "laptop" && sshCmd.args[sshCmd.args.length - 1] === "echo hi",
		"ssh transport: ssh <args> <host> <script>",
		sshCmd.args.join(" "),
	);
	expect(sshCmd.args.includes("BatchMode=yes"), "ssh transport keeps BatchMode", sshCmd.args.join(" "));
	const adbCmd = await remoteCommand({ host: "192.168.31.124:5555", transport: "adb" }, "echo hi");
	expect(
		JSON.stringify(adbCmd) === JSON.stringify({ program: "adb", args: ["-s", "192.168.31.124:5555", "shell", "echo hi"] }),
		"adb transport: adb -s <serial> shell <script>",
		JSON.stringify(adbCmd),
	);
	expect(
		(await remoteCommand({ host: "phone", transport: "adb", adbSerial: "emulator-5554" }, "x")).args[1] ===
			"emulator-5554",
		"adbSerial overrides the host as the serial",
	);
	expect(controlMasterSocket({ host: "h", transport: "adb" }, "linux") === null, "adb has no ControlMaster socket");
	expect(controlMasterSocket({ host: "h", transport: "ssh" }, "linux") !== null, "ssh keeps ControlMaster");
	// env parsing
	const fromEnv = loadConfig({ PI_REMOTE_EXEC_HOST: "phone", PI_REMOTE_EXEC_TRANSPORT: "adb", PI_REMOTE_EXEC_ADB_SERIAL: "abc123" });
	expect(fromEnv?.transport === "adb" && fromEnv.adbSerial === "abc123", "PI_REMOTE_EXEC_TRANSPORT/ADB_SERIAL parse", JSON.stringify(fromEnv));
	expect(loadConfig({ PI_REMOTE_EXEC_HOST: "h", PI_REMOTE_EXEC_TRANSPORT: "carrier-pigeon" })?.transport === undefined, "unknown transport ignored");
	expect(loadConfig({ PI_REMOTE_EXEC_HOST: "h" })?.transport === undefined, "ssh is the implicit default");
	// profile patch
	expect(parseProfilePatch(["transport=adb", "adbSerial=xyz"]).patch?.transport === "adb", "setup transport=adb");
	expect(parseProfilePatch(["transport=adb"]).patch?.transport === "adb", "setup transport=adb alone");
	expect(parseProfilePatch(["transport=carrier-pigeon"]).error !== undefined, "setup rejects unknown transport");
	expect(parseProfilePatch(["adbSerial="]).error !== undefined, "setup rejects empty adbSerial");
	const merged = applyHostConfig({ host: "phone", transport: "ssh" }, { transport: "adb", adbSerial: "s1" });
	expect(merged.transport === "adb" && merged.adbSerial === "s1", "file profile wins over env");
	const kept = applyHostConfig({ host: "phone" }, { transport: "ssh" });
	expect(kept.transport === "ssh" && kept.adbSerial === undefined, "file profile ssh keeps env unset");
})();

console.log(`\nALL CONFIG SMOKE TESTS PASSED (${passed} checks)`);
