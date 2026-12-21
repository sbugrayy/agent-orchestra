#!/usr/bin/env node
// Copies the orchestra templates into a project. Safe to run more than once.
// Usage: node apply-templates.mjs [--project <dir>] [--dry-run] [--force] [--conductor-file <path>]
//   --project         target project root (default: current directory)
//   --dry-run         print what would change, write nothing
//   --force           overwrite .opencode/agent/analyst.md if it already exists
//   --conductor-file  where the conductor instructions go, relative to the project.
//                     Default: CLAUDE.md if it is new or already has the section,
//                     a file CLAUDE.md links to (e.g. docs/orchestra.md), else ORCHESTRA.md.
//                     An existing CLAUDE.md without the section is never changed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { conductorTarget, findSection, parseArgs, readText, writeText } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const templates = path.join(here, "..", "templates");
const args = parseArgs(process.argv.slice(2));
const project = path.resolve(args.project || process.cwd());
const dryRun = Boolean(args["dry-run"]);
const actions = [];

function write(rel, text) {
  if (!dryRun) writeText(path.join(project, rel), text);
}

const notes = [];
let failed = false;

// The "### Project rules" part of a section is written by the conductor for
// each project. When refreshing a section, keep the project's version of it.
const PROJECT_RULES = /\r?\n### Project rules\r?\n/;
function keepProjectRules(oldSection, newSection) {
  const oldAt = oldSection.search(PROJECT_RULES);
  const newAt = newSection.search(PROJECT_RULES);
  if (oldAt === -1 || newAt === -1) return newSection;
  return newSection.slice(0, newAt) + oldSection.slice(oldAt);
}

// Templates may be checked out with CRLF (Git on Windows); always use LF.
function readTemplate(name) {
  return readText(path.join(templates, name)).replace(/\r\n/g, "\n");
}

// Inserts or replaces the marked orchestra section of a Markdown file.
// appendIfUnmarked: add the section to an existing file that has no markers.
// When false, such a file is treated as a customised or translated copy and kept.
function upsertSection(rel, templateName, title, { appendIfUnmarked = true } = {}) {
  const target = path.join(project, rel);
  const section = readTemplate(templateName).trim();
  const current = readText(target);

  if (current === null) {
    write(rel, `# ${title}\n\n${section}\n`);
    actions.push(`created ${rel}`);
    return "created";
  }
  const found = findSection(current);
  if (found?.error) {
    console.error(`${rel}: ${found.error}. Fix the markers by hand, then run this script again.`);
    actions.push(`skipped ${rel} (broken orchestra markers)`);
    failed = true;
    return "error";
  }
  if (found) {
    const kept = keepProjectRules(current.slice(found.start, found.end), section);
    const updated = current.slice(0, found.start) + kept + current.slice(found.end);
    if (updated === current) {
      actions.push(`unchanged ${rel}`);
    } else {
      write(rel, updated);
      actions.push(`updated orchestra section in ${rel}`);
    }
    return "updated";
  }
  if (!appendIfUnmarked) {
    actions.push(`kept ${rel} (no orchestra markers: treated as your own or translated copy)`);
    return "kept";
  }
  write(rel, `${current.trimEnd()}\n\n${section}\n`);
  actions.push(`appended orchestra section to ${rel}`);
  return "appended";
}

function copyIfMissing(rel, templateName) {
  const existed = fs.existsSync(path.join(project, rel));
  if (existed && !args.force) {
    actions.push(`kept existing ${rel} (use --force to overwrite)`);
    return;
  }
  write(rel, readTemplate(templateName));
  actions.push(`${existed ? "overwrote" : "created"} ${rel}`);
}

// Adds the orchestra allow and deny rules to .claude/settings.json, drops the
// broader rules older versions added, and keeps everything else.
function mergeClaudeSettings() {
  const rel = path.join(".claude", "settings.json");
  const target = path.join(project, rel);
  const wanted = JSON.parse(readText(path.join(templates, "claude-settings.json")));
  const raw = readText(target);
  let settings = {};
  if (raw !== null && raw.trim() !== "") {
    try {
      settings = JSON.parse(raw);
    } catch (err) {
      console.error(`Cannot parse ${rel}: ${err.message}`);
      console.error("Fix the file by hand, then run this script again.");
      process.exit(1);
    }
  }
  settings.permissions ??= {};
  const changes = [];
  const oldAllow = settings.permissions.allow ?? [];
  const allow = oldAllow.filter((rule) => !wanted.replaces.includes(rule));
  if (allow.length < oldAllow.length) changes.push(`-${oldAllow.length - allow.length} outdated allow rules`);
  for (const key of ["allow", "deny"]) {
    const list = key === "allow" ? allow : (settings.permissions.deny ?? []);
    const missing = wanted.permissions[key].filter((rule) => !list.includes(rule));
    if (missing.length > 0) changes.push(`+${missing.length} ${key} rules`);
    settings.permissions[key] = [...list, ...missing];
  }
  if (changes.length === 0 && raw !== null) {
    actions.push(`unchanged ${rel}`);
    return;
  }
  write(rel, `${JSON.stringify(settings, null, 2)}\n`);
  actions.push(`${raw === null ? "created" : "updated"} ${rel} (${changes.join(", ")})`);
}

function ensureGitignore() {
  const rel = ".gitignore";
  const entry = ".orchestra/";
  const current = readText(path.join(project, rel));
  const covered = (line) => ["/.orchestra/", ".orchestra/", "/.orchestra", ".orchestra"].includes(line.trim());
  if (current !== null && current.split(/\r?\n/).some(covered)) {
    actions.push(`unchanged ${rel}`);
    return;
  }
  const prefix = current === null ? "" : `${current.trimEnd()}\n\n`;
  write(rel, `${prefix}# agent-orchestra task briefs and reports\n${entry}\n`);
  actions.push(`${current === null ? "created" : "updated"} ${rel}`);
}

if (!fs.existsSync(project)) {
  console.error(`Project directory not found: ${project}`);
  process.exit(1);
}

upsertSection("AGENTS.md", "AGENTS.md", "AGENTS.md");
const conductor = conductorTarget(project, args["conductor-file"]);
const conductorTitle = conductor.rel === "CLAUDE.md" ? "CLAUDE.md" : "AI orchestra";
const conductorResult = upsertSection(conductor.rel, "CLAUDE.orchestra.md", conductorTitle, {
  appendIfUnmarked: false,
});
if (conductor.rel !== "CLAUDE.md" && conductorResult === "created") {
  notes.push(
    `Conductor instructions are in ${conductor.rel} (${conductor.reason}). ` +
      "Add a one-line link to it in CLAUDE.md, written in CLAUDE.md's language. " +
      "To translate the file, remove its two agent-orchestra marker lines first, so later runs keep your version.",
  );
}
copyIfMissing(path.join(".opencode", "agent", "analyst.md"), path.join("opencode", "agent", "analyst.md"));
mergeClaudeSettings();
ensureGitignore();

console.log(`${dryRun ? "[dry run] " : ""}Project: ${project}`);
for (const action of actions) console.log(`  - ${action}`);
for (const note of notes) console.log(`\nNext: ${note}`);
console.log(
  "\nNext: with the user's OK, run agy-guard.mjs so agy's own settings deny terminal commands and .env reads.",
);
process.exit(failed ? 1 : 0);
