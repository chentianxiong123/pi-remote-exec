/**
 * Remote environment profile for pi's ORIGINAL system-prompt inputs.
 *
 * Goal: "no trace" — do not invent prompt sections. pi's prompt builder derives a few inputs from
 * the machine it runs on: session cwd (`<cwd>`), project context files (`<project_context>`,
 * AGENTS.md/CLAUDE.md walked from cwd up), and skills (`<skills>`, SKILL.md discovery). When the
 * tools execute on machine B, those inputs must come from B (fetched over SSH) using pi's own
 * rules, so that the prompt is exactly what pi would produce if it ran natively on B.
 *
 * Fetched once at activation (or lazily in before_agent_start) and applied by mutating the
 * original `event.systemPromptOptions` fields (cwd / contextFiles / skills).
 */
import { parseFrontmatter, type Skill } from "@earendil-works/pi-coding-agent";
import { mapPath, psQuote, quote, resolveBackend, runPosixScript, runPowerShell, type RemoteExecConfig } from "./remote-ops.ts";

export interface RemoteProfile {
	/** Session cwd as it exists on B (already mapped through pathMap). */
	cwd: string;
	/** AGENTS.md / CLAUDE.md files found on B, in pi's order: global agent dir, then ancestors outermost→innermost. */
	contextFiles: Array<{ path: string; content: string }>;
	/** Skills discovered on B with B-side file paths. */
	skills: Skill[];
}

function decodeBase64Utf8(value: string): string {
	let text = Buffer.from(value, "base64").toString("utf8");
	if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // stripBom, like pi's context/skill loaders
	return text;
}

// ---------------------------------------------------------------------------------------------
// POSIX fetch script (busybox/GNU/BSD compatible)
// ---------------------------------------------------------------------------------------------

function posixProfileScript(mappedCwd: string): string {
	// NOTE: `${` must be escaped inside JS template literals.
	return `AGENT_DIR="\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
ENC_PATH() { printf '%s' "$1" | base64 | tr -d '\\n'; }
ENC_FILE() { base64 < "$1" | tr -d '\\n'; }
pick() {
  # Literal word list (not a variable): zsh (macOS default login shell) does not word-split
  # unquoted variables, so an unquoted $CAND list would iterate once over the whole string.
  for n in AGENTS.override.md AGENTS.md AGENTS.MD CLAUDE.md CLAUDE.MD; do
    if [ -f "$1/$n" ]; then printf '%s' "$1/$n"; return 0; fi
  done
  return 1
}
ROOT=${quote(mappedCwd)}
f=$(pick "$AGENT_DIR") && printf 'CTX global %s %s\\n' "$(ENC_PATH "$f")" "$(ENC_FILE "$f")"
dirs=""
d="$ROOT"
while :; do
  dirs="$d
$dirs"
  [ "$d" = "/" ] && break
  p=$(dirname "$d")
  [ "$p" = "$d" ] && break
  d="$p"
done
printf '%s\\n' "$dirs" | while IFS= read -r d; do
  [ -n "$d" ] || continue
  f=$(pick "$d") || continue
  printf 'CTX ancestor %s %s\\n' "$(ENC_PATH "$f")" "$(ENC_FILE "$f")"
done
emit_skill() {
  printf 'SKILL %s %s %s\\n' "$(ENC_PATH "$1")" "$(ENC_PATH "$(dirname "$1")")" "$(ENC_FILE "$1")"
}
walk_skills() {
  sd="$1"; root="$2"
  if [ -f "$sd/SKILL.md" ]; then emit_skill "$sd/SKILL.md"; return; fi
  if [ "$sd" = "$root" ]; then
    for f in "$sd"/*.md; do [ -f "$f" ] && emit_skill "$f"; done
  fi
  for sub in "$sd"/*/; do
    [ -d "$sub" ] || continue
    b=$(basename "\${sub%/}")
    case "$b" in .git|node_modules) continue;; esac
    walk_skills "\${sub%/}" "$root"
  done
}
for root in "$AGENT_DIR/skills" "$HOME/.agents/skills" "$ROOT/.pi/skills" "$ROOT/.agents/skills"; do
  if [ -d "$root" ]; then walk_skills "\${root%/}" "\${root%/}"; fi
done
`;
}

// ---------------------------------------------------------------------------------------------
// PowerShell fetch script (Windows native / pwsh on any OS)
// ---------------------------------------------------------------------------------------------

function psProfileScript(mappedCwd: string): string {
	return `$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
function B64([string]$s) { return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)) }
function B64F([string]$p) { return [Convert]::ToBase64String([IO.File]::ReadAllBytes($p)) }
$cand = @('AGENTS.override.md','AGENTS.md','AGENTS.MD','CLAUDE.md','CLAUDE.MD')
$agentDir = $env:PI_CODING_AGENT_DIR
if (-not $agentDir) { $agentDir = Join-Path $HOME '.pi/agent' }
function Pick([string]$dir) {
  foreach ($n in $cand) {
    $f = Join-Path $dir $n
    if (Test-Path -LiteralPath $f -PathType Leaf) { return $f }
  }
  return $null
}
$root = ${psQuote(mappedCwd)}
$g = Pick $agentDir
if ($g) { [Console]::Out.WriteLine("CTX global " + (B64 $g) + " " + (B64F $g)) }
$dirs = New-Object System.Collections.ArrayList
$d = $root
while ($true) {
  [void]$dirs.Insert(0, $d)
  if ($d -eq '/' -or $d -match '^[A-Za-z]:[\\\\/]?$' -or $d -eq '') { break }
  $p = Split-Path -Parent $d
  if (-not $p -or $p -eq $d) { break }
  $d = $p
}
foreach ($dir in $dirs) {
  $f = Pick $dir
  if ($f) { [Console]::Out.WriteLine("CTX ancestor " + (B64 $f) + " " + (B64F $f)) }
}
function EmitSkill([string]$file) {
  $base = Split-Path -Parent $file
  [Console]::Out.WriteLine("SKILL " + (B64 $file) + " " + (B64 $base) + " " + (B64F $file))
}
function WalkSkills([string]$dir, [string]$rootDir) {
  $skillFile = Join-Path $dir 'SKILL.md'
  if (Test-Path -LiteralPath $skillFile -PathType Leaf) { EmitSkill $skillFile; return }
  if ($dir -eq $rootDir) {
    Get-ChildItem -LiteralPath $dir -Filter *.md -File | ForEach-Object { EmitSkill $_.FullName }
  }
  Get-ChildItem -LiteralPath $dir -Directory | Where-Object { $_.Name -ne '.git' -and $_.Name -ne 'node_modules' } | ForEach-Object {
    WalkSkills $_.FullName $rootDir
  }
}
$roots = @((Join-Path $agentDir 'skills'), (Join-Path $HOME '.agents/skills'), (Join-Path $root '.pi/skills'), (Join-Path $root '.agents/skills'))
foreach ($r in $roots) {
  if (Test-Path -LiteralPath $r -PathType Container) { WalkSkills $r $r }
}
`;
}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

function basenameOf(p: string): string {
	const parts = p.split(/[\\/]/).filter(Boolean);
	return parts.length > 0 ? parts[parts.length - 1] : "";
}

function parseSkillContent(content: string, filePath: string, baseDir: string): Skill | null {
	let frontmatter: Record<string, unknown>;
	try {
		({ frontmatter } = parseFrontmatter<Record<string, unknown>>(content));
	} catch {
		return null;
	}
	const description = frontmatter.description;
	if (typeof description !== "string" || description.trim() === "") return null;
	const fmName = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
	const name = fmName || basenameOf(baseDir);
	return {
		name,
		description,
		filePath,
		baseDir,
		sourceInfo: { path: filePath, source: "remote", scope: "project", origin: "top-level", baseDir },
		disableModelInvocation: frontmatter["disable-model-invocation"] === true,
	};
}

/** Parse the record stream produced by the POSIX/PowerShell profile scripts. */
export function parseProfileOutput(stdout: string): Pick<RemoteProfile, "contextFiles" | "skills"> {
	const contextFiles: Array<{ path: string; content: string }> = [];
	const skillMap = new Map<string, Skill>();
	const seenContext = new Set<string>();

	for (const rawLine of stdout.split("\n")) {
		const line = rawLine.replace(/\r$/, "");
		if (!line) continue;
		const parts = line.split(" ");
		if (parts[0] === "CTX" && parts.length >= 4) {
			const filePath = decodeBase64Utf8(parts[2]);
			if (seenContext.has(filePath)) continue;
			seenContext.add(filePath);
			contextFiles.push({ path: filePath, content: decodeBase64Utf8(parts[3]) });
		} else if (parts[0] === "SKILL" && parts.length >= 4) {
			const filePath = decodeBase64Utf8(parts[1]);
			const baseDir = decodeBase64Utf8(parts[2]);
			const content = decodeBase64Utf8(parts[3]);
			const skill = parseSkillContent(content, filePath, baseDir);
			if (skill && !skillMap.has(skill.name)) skillMap.set(skill.name, skill);
		}
	}
	return { contextFiles, skills: [...skillMap.values()] };
}

/** Fetch pi's original prompt inputs (cwd, context files, skills) from the remote machine. */
export async function fetchRemoteProfile(config: RemoteExecConfig, mappedCwd: string): Promise<RemoteProfile> {
	const backend = await resolveBackend(config);
	const result =
		backend === "powershell"
			? await runPowerShell(config, psProfileScript(mappedCwd), { timeout: 60 })
			: await runPosixScript(config, posixProfileScript(mappedCwd), { timeout: 60 });
	if (result.exitCode !== 0) {
		const detail = result.stderr.trim();
		throw new Error(`pi-remote-exec: remote profile fetch failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
	}
	const parsed = parseProfileOutput(result.stdout.toString("utf8"));
	return { cwd: mappedCwd, ...parsed };
}

/** Convenience: mapped cwd for a session cwd on A. */
export function mapSessionCwd(config: RemoteExecConfig, cwd: string): string {
	return mapPath(cwd, config.pathMap);
}

// ---------------------------------------------------------------------------------------------
// Docs paths in the prompt (the <docs> and <codemode> sections)
// ---------------------------------------------------------------------------------------------

/**
 * pi's OWN docs section carries absolute paths of the pi install on machine A
 * (`getReadmePath()` / `getDocsPath()` / `getExamplesPath()`, plus the codemode
 * extension's `docs/codemode.md`). Those are machine-derived inputs like cwd —
 * on a remote target they point at files the model cannot reach, and reading
 * them would (via the remote read tool) fail or leak A's layout.
 *
 * Two cases:
 *  - B has pi installed and the mapped path exists → rewrite A's paths to B's.
 *  - otherwise → drop the absolute-path lines, keeping the relative guidance
 *    ("resolve docs/... under Additional docs ..."). We never ship docs to B:
 *    the extension stays non-invasive on the target.
 */
export function rewriteDocPaths(text: string, aPaths: string[], bPaths: string[]): string {
	let out = text;
	for (let i = 0; i < aPaths.length; i++) {
		if (aPaths[i] && bPaths[i]) out = out.split(aPaths[i]).join(bPaths[i]);
	}
	return out;
}

/** Remove the bullet/line that carries an absolute A path (used when B has no pi). */
export function stripDocPathLines(text: string, aPaths: string[]): string {
	const lines = text.split("\n").filter((line) => !aPaths.some((p) => p && line.includes(p)));
	// Collapse the blank line left behind when a bullet is removed.
	return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
