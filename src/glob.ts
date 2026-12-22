/**
 * Minimal glob matcher for the remote `find` implementation (FindOperations.glob).
 *
 * Mirrors the subset of globset/fd semantics the find tool relies on:
 *  - `*` and `?` do not cross `/`
 *  - `**` crosses directories; `**\/` matches zero or more directories
 *  - `[abc]`, `[!abc]` character classes; `{a,b}` brace alternation
 *  - a pattern with a `/` matches the relative path; without one it matches the basename
 */

function escapeRegex(ch: string): string {
	return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function splitTopLevel(input: string, sep: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < input.length; i++) {
		const c = input[i];
		if (c === "{") depth++;
		else if (c === "}") depth--;
		else if (c === sep && depth === 0) {
			parts.push(input.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(input.slice(start));
	return parts;
}

function globSource(pattern: string): string {
	const p = pattern.replace(/\\/g, "/");
	let re = "";
	let i = 0;
	while (i < p.length) {
		const c = p[i];
		if (c === "*") {
			if (p[i + 1] === "*") {
				const atSegmentStart = i === 0 || p[i - 1] === "/";
				const next = p[i + 2];
				if (atSegmentStart && next === "/") {
					// `**/` matches zero or more directory segments.
					re += "(?:[^/]+/)*";
					i += 3;
					continue;
				}
				re += ".*";
				i += 2;
				continue;
			}
			re += "[^/]*";
			i += 1;
			continue;
		}
		if (c === "?") {
			re += "[^/]";
			i += 1;
			continue;
		}
		if (c === "[") {
			let j = i + 1;
			if (p[j] === "!" || p[j] === "^") j++;
			if (p[j] === "]") j++;
			while (j < p.length && p[j] !== "]") j++;
			if (j >= p.length) {
				re += "\\[";
				i += 1;
				continue;
			}
			let cls = p.slice(i + 1, j);
			if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
			re += `[${cls}]`;
			i = j + 1;
			continue;
		}
		if (c === "{") {
			let depth = 0;
			let j = i;
			for (; j < p.length; j++) {
				if (p[j] === "{") depth++;
				else if (p[j] === "}") {
					depth--;
					if (depth === 0) break;
				}
			}
			if (j < p.length) {
				const inner = p.slice(i + 1, j);
				const alts = splitTopLevel(inner, ",").map((alt) => globSource(alt));
				re += `(?:${alts.join("|")})`;
				i = j + 1;
				continue;
			}
		}
		re += escapeRegex(c);
		i += 1;
	}
	return re;
}

/** Compile a glob pattern into an anchored RegExp (matched against a `/`-separated path). */
export function globToRegExp(pattern: string): RegExp {
	return new RegExp(`^${globSource(pattern)}$`);
}

/** Does `relativePath` (a `/`-separated path relative to the search root) match `pattern`? */
export function matchGlob(pattern: string, relativePath: string): boolean {
	const normalized = pattern.replace(/\\/g, "/");
	const target = relativePath.replace(/\\/g, "/");
	if (!normalized.includes("/")) {
		const base = target.slice(target.lastIndexOf("/") + 1);
		return globToRegExp(normalized).test(base);
	}
	return globToRegExp(normalized).test(target);
}

/** Does `relativePath` match any of the ignore patterns? */
export function matchesAnyIgnore(patterns: string[], relativePath: string): boolean {
	for (const pattern of patterns) {
		if (matchGlob(pattern, relativePath)) return true;
	}
	return false;
}
