/**
 * Minimal OpenSSH config reader.
 *
 * Enumerates the literal Host aliases defined in the SSH config (default ~/.ssh/config) — the
 * user's "address book" of reachable machines. These aliases are the candidate remote targets for
 * pi-remote-exec: `/remote-exec ls` lists them, and a target profile
 * (~/.pi/pi-remote-exec/config.json) attaches pi behavior to each alias.
 *
 * Parsing rules (close enough to OpenSSH semantics for alias discovery):
 *  - keywords are case-insensitive; only `Host` (aliases) and `Include` (recursion) matter.
 *  - `Host a b c` contributes a, b, c; tokens containing * or ? are wildcard patterns → skipped.
 *  - whole-line comments (leading whitespace + #) dropped; on Host/Include lines tokenizing stops
 *    at the first token starting with # (inline comment).
 *  - `Match` blocks ignored (conditional directives, not address-book aliases).
 *  - `HostKey`/`HostKeyAlgorithms` are NOT matched (exact keyword-token equality).
 *  - `Include` recurses (literal paths + one-level globs), ~ expanded; cycle-guarded.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Default SSH config path ($HOME/.ssh/config). */
export function defaultSshConfigPath(): string {
	return join(homedir(), ".ssh", "config");
}

function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
	return p;
}

/** Simple wildcard matcher for Include globs (* and ? only). */
function globMatch(pattern: string, name: string): boolean {
	const re = new RegExp(
		"^" +
			pattern
				.split("")
				.map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
				.join("") +
			"$",
	);
	return re.test(name);
}

/** Resolve an Include argument to existing file paths (literal path + one-level glob; ~ expanded). */
function resolveIncludes(arg: string, configDir: string): string[] {
	const expanded = expandHome(arg);
	const isAbs = expanded.startsWith("/") || expanded.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(expanded);
	const abs = isAbs ? expanded : join(configDir, expanded);
	if (abs.includes("*") || abs.includes("?")) {
		const dir = dirname(abs);
		const pat = abs.split(/[\\/]/).pop() ?? "";
		if (!existsSync(dir)) return [];
		try {
			return readdirSync(dir)
				.filter((n) => globMatch(pat, n))
				.map((n) => join(dir, n));
		} catch {
			return [];
		}
	}
	return existsSync(abs) ? [abs] : [];
}

/** One parsed SSH host block: the alias plus how to reach it. */
export interface SshHostInfo {
	alias: string;
	HostName: string;
	User: string;
	/** "22" when not set. */
	Port: string;
}

/**
 * Parse an SSH config into host blocks (alias + HostName/User/Port), in file order, deduplicated
 * by alias (first wins). Returns [] when the file is missing/unreadable.
 *
 * Block semantics: a `Host a b c` line opens a block shared by aliases a, b, c; the following
 * HostName/User/Port lines fill that block's properties until the next `Host`/`Match`/EOF.
 * Blocks containing a wildcard token (`*`/`?`) are skipped (not address-book entries). `Match`
 * blocks are skipped (conditional directives). `Include` recurses (cycle-guarded). Within a block,
 * a repeated keyword takes the last value (the common single-HostName case is unaffected).
 */
export function parseSshConfig(configPath?: string, seen: Set<string> = new Set()): SshHostInfo[] {
	const path = configPath ?? defaultSshConfigPath();
	if (seen.has(path)) return []; // Include cycle guard
	seen.add(path);

	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return [];
	}

	const hosts: SshHostInfo[] = [];
	const configDir = dirname(path);
	// Placeholders are pushed into `hosts` AT the Host line (so file order is preserved, even
	// across an Include that appears later in the file); their props are filled in at flush time.
	let curEntries: SshHostInfo[] | null = null;
	let curProps: Record<string, string> | null = null;

	const flush = () => {
		if (curEntries) {
			for (const e of curEntries) {
				e.HostName = curProps?.HostName ?? "";
				e.User = curProps?.User ?? "";
				e.Port = curProps?.Port ?? "22";
			}
		}
		curEntries = null;
		curProps = null;
	};

	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue; // blank / whole-line comment

		// Tokenize; stop at the first inline-comment token.
		const tokens: string[] = [];
		for (const tok of line.split(/\s+/)) {
			if (tok.startsWith("#")) break;
			tokens.push(tok);
		}
		if (tokens.length === 0) continue;

		const kw = tokens[0].toLowerCase();
		if (kw === "host") {
			flush();
			const rest = tokens.slice(1);
			if (rest.some((t) => t.includes("*") || t.includes("?"))) continue; // wildcard block → skip entirely
			curEntries = rest.map((alias) => {
				const e: SshHostInfo = { alias, HostName: "", User: "", Port: "22" };
				hosts.push(e); // immediate → file order preserved
				return e;
			});
			curProps = {};
		} else if (kw === "match") {
			flush(); // conditional block — not an address-book entry; stop capturing properties
		} else if (kw === "include") {
			for (const arg of tokens.slice(1)) {
				for (const inc of resolveIncludes(arg, configDir)) {
					hosts.push(...parseSshConfig(inc, seen));
				}
			}
			// NOTE: no flush — an Include inside a Host block doesn't end that block.
		} else if (curProps && (kw === "hostname" || kw === "user" || kw === "port")) {
			const prop = kw === "hostname" ? "HostName" : kw === "user" ? "User" : "Port";
			if (tokens[1] !== undefined) curProps[prop] = tokens[1];
		}
		// Other keywords (IdentityFile, ProxyCommand, …): ignored.
	}
	flush();

	// Dedup by alias, first wins (preserves file order).
	const seenAlias = new Set<string>();
	const out: SshHostInfo[] = [];
	for (const h of hosts) {
		if (seenAlias.has(h.alias)) continue;
		seenAlias.add(h.alias);
		out.push(h);
	}
	return out;
}

/** List the literal Host aliases in an SSH config file, in file order (deduplicated). */
export function listSshAliases(configPath?: string, seen: Set<string> = new Set()): string[] {
	return parseSshConfig(configPath, seen).map((h) => h.alias);
}