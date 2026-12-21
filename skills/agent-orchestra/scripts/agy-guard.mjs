#!/usr/bin/env node
// Enforces the brief's "no .env" rule in agy's own settings, so it holds even
// if agy ignores the prompt. Safe to run again. (The "no terminal commands"
// rule is enforced per orchestra call with --settings, see CLAUDE.orchestra.md.)
// Usage: node agy-guard.mjs [--project <dir>] [--dry-run] [--deny-commands]
//   --project        project root whose .env files agy must not read (default: cwd)
//   --dry-run        print the rules that would be added, write nothing
//   --deny-commands  also add command(*): agy then runs no commands anywhere
//
// Writes permissions.deny in ~/.gemini/antigravity-cli/settings.json
// (or $AGENT_ORCHESTRA_AGY_SETTINGS). agy evaluates deny before ask and allow,
// so these rules win over any allow rule. The file is global: --deny-commands
// also stops agy from running commands in other projects and in interactive use.
// Everything else in the file is kept. A .bak copy is made before writing; an
// existing .bak is never overwritten (later copies get a timestamp).
import fs from "node:fs";
import path from "node:path";
import { agyGuardRules, agySettingsPath, hasBom, parseArgs, readText, writeText } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const project = path.resolve(args.project || process.cwd());
const dryRun = Boolean(args["dry-run"]);
const file = agySettingsPath();

if (!fs.existsSync(project)) {
  console.error(`Project directory not found: ${project}`);
  process.exit(1);
}

const raw = readText(file);
let settings = {};
if (raw !== null && raw.trim() !== "") {
  try {
    settings = JSON.parse(raw);
  } catch (err) {
    console.error(`Cannot parse ${file}: ${err.message}`);
    console.error("Fix the file by hand (run `agy` to see the error), then run this script again.");
    process.exit(1);
  }
}
if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
  console.error(`${file} is not a JSON object. Fix it by hand, then run this script again.`);
  process.exit(1);
}

const wanted = agyGuardRules(project, { denyCommands: Boolean(args["deny-commands"]) });
settings.permissions ??= {};
const deny = Array.isArray(settings.permissions.deny) ? settings.permissions.deny : [];
const missing = wanted.filter((rule) => !deny.includes(rule));
const bom = raw !== null && hasBom(fs.readFileSync(file));

console.log(`${dryRun ? "[dry run] " : ""}agy settings: ${file}`);
if (missing.length === 0 && !bom) {
  console.log("  - unchanged (all deny rules already present)");
  process.exit(0);
}
for (const rule of missing) console.log(`  - deny ${rule}`);
if (bom) console.log("  - remove BOM (agy ignores files that start with one)");
if (dryRun) process.exit(0);

// Keep the first backup: it holds the settings from before agy-guard ever ran.
let backup = `${file}.bak`;
if (fs.existsSync(backup)) backup = `${file}.${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
if (raw !== null) fs.copyFileSync(file, backup);
settings.permissions.deny = [...deny, ...missing];
writeText(file, `${JSON.stringify(settings, null, 2)}\n`);
console.log(raw === null ? "  created the file" : `  updated (backup: ${backup})`);
