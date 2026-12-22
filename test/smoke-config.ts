/**
 * Pure unit tests for env config parsing (no SSH, no pi runtime needed).
 * Usage: node test/smoke-config.ts
 */
import { loadConfig, loadOptions, shellSplit } from "../src/config.ts";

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

console.log(`\nALL CONFIG SMOKE TESTS PASSED (${passed} checks)`);
