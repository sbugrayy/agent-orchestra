// Shared helpers for the agent-orchestra scripts. Node.js only, no dependencies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
export const MARKER_START = "<!-- agent-orchestra:start -->";
export const MARKER_END = "<!-- agent-orchestra:end -->";

export function agySettingsPath() {
  return (
    process.env.AGENT_ORCHESTRA_AGY_SETTINGS ||
    path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json")
  );
}

export function hasBom(buffer) {
  return buffer.length >= 3 && buffer.subarray(0, 3).equals(BOM);
}

export function stripBom(buffer) {
  return hasBom(buffer) ? buffer.subarray(3) : buffer;
}

// Reads a text file, tolerating a UTF-8 BOM. Returns null if the file is missing.
export function readText(file) {
  if (!fs.existsSync(file)) return null;
  return stripBom(fs.readFileSync(file)).toString("utf8");
}

// Writes UTF-8 without BOM. agy silently ignores settings files that start with a BOM.
export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(text, "utf8"));
}

export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

// Finds the orchestra section between the markers. Returns
// { start, end } (end is just past MARKER_END), null when there is no
// section, or { error } when the markers are broken or repeated.
export function findSection(text) {
  const starts = text.split(MARKER_START).length - 1;
  const ends = text.split(MARKER_END).length - 1;
  if (starts === 0 && ends === 0) return null;
  const start = text.indexOf(MARKER_START);
  const end = text.indexOf(MARKER_END);
  if (starts !== 1 || ends !== 1 || end < start) {
    return { error: `expected one "${MARKER_START}" followed by one "${MARKER_END}", found ${starts} and ${ends}` };
  }
  return { start, end: end + MARKER_END.length };
}

// Markdown files that CLAUDE.md links to and that look like conductor
// instructions: they hold the orchestra markers or have "orchestra"
// (or the Turkish "orkestra") in their name. Paths are relative to the project.
export function linkedConductorFiles(project) {
  const claudeMd = readText(path.join(project, "CLAUDE.md"));
  if (claudeMd === null) return [];
  const found = [];
  for (const match of claudeMd.matchAll(/\]\(<?([^)>#\s]+\.md)>?(?:#[^)]*)?\)/g)) {
    const rel = path.normalize(match[1]);
    if (path.isAbsolute(rel) || rel.startsWith("..") || found.includes(rel)) continue;
    const text = readText(path.join(project, rel));
    if (text === null) continue;
    if (text.includes(MARKER_START) || /orche?stra|orkestra/i.test(path.basename(rel))) found.push(rel);
  }
  return found;
}

// Where the conductor instructions live, or should go. Returns { rel, reason }.
// Order: an explicit --conductor-file, a linked file from CLAUDE.md,
// CLAUDE.md itself when it is new or already has the section, else ORCHESTRA.md.
// Never returns an existing CLAUDE.md without markers: appending an English
// section to the user's own CLAUDE.md is what this avoids.
export function conductorTarget(project, explicit) {
  if (explicit) return { rel: path.normalize(explicit), reason: "given with --conductor-file" };
  const linked = linkedConductorFiles(project);
  if (linked.length > 0) {
    const withMarkers = linked.find((rel) => readText(path.join(project, rel)).includes(MARKER_START));
    return { rel: withMarkers ?? linked[0], reason: "linked from CLAUDE.md" };
  }
  const claudeMd = readText(path.join(project, "CLAUDE.md"));
  if (claudeMd === null) return { rel: "CLAUDE.md", reason: "new CLAUDE.md" };
  if (findSection(claudeMd) !== null) return { rel: "CLAUDE.md", reason: "CLAUDE.md has the section" };
  return { rel: "ORCHESTRA.md", reason: "CLAUDE.md is the project's own; kept untouched" };
}

const ENV_SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "vendor", "dist", "build", ".next", "target"]);
const ENV_TEMPLATE = /\.(example|sample|template|dist)$/i;

// Absolute paths of the project's .env files (not .env.example and friends),
// plus <project>/.env even if it does not exist yet. Searches 4 levels deep.
export function projectEnvFiles(project, maxDepth = 4) {
  const found = new Set([path.join(project, ".env")]);
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && !ENV_SKIP_DIRS.has(entry.name)) walk(full, depth + 1);
      } else if (/^\.env(\..+)?$/.test(entry.name) && !ENV_TEMPLATE.test(entry.name)) {
        found.add(full);
      }
    }
  };
  walk(project, 0);
  return [...found].sort();
}

// The deny rules agy-guard.mjs puts in agy's settings for a project.
// command(*) only with denyCommands: the file is global, and orchestra calls
// deny commands per run with --settings instead.
export function agyGuardRules(project, { denyCommands = false } = {}) {
  const rules = projectEnvFiles(project).map((file) => `read_file(${file})`);
  return denyCommands ? ["command(*)", ...rules] : rules;
}
