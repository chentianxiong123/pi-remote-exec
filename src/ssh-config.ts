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

/**
 * List the literal Host aliases in an SSH config file, in file order (deduplicated).
 * Returns [] when the file is missing/unreadable. `configPath` defaults to ~/.ssh/config.
 */
export function listSshAliases(configPath?: string, seen: Set<string> = new Set()): string[] {
	const path = configPath ?? defaultSshConfigPath();
	if (seen.has(path)) return []; // Include cycle guard
	seen.add(path);

	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return [];
	}

	const aliases: string[] = [];
	const configDir = dirname(path);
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
			for (const tok of tokens.slice(1)) {
				if (tok.includes("*") || tok.includes("?")) continue; // wildcard pattern, not an alias
				if (!aliases.includes(tok)) aliases.push(tok);
			}
		} else if (kw === "include") {
			for (const arg of tokens.slice(1)) {
				for (const inc of resolveIncludes(arg, configDir)) {
					aliases.push(...listSshAliases(inc, seen));
				}
			}
		}
		// Match / everything else: ignored for alias discovery.
	}
	return [...new Set(aliases)];
}