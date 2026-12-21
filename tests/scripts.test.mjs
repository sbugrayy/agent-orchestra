// Tests for the skill's helper scripts. Run with: node --test tests/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const scripts = path.join(root, "skills", "agent-orchestra", "scripts");
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "orchestra-test-"));
}

function node(script, args, env = {}) {
  return spawnSync(process.execPath, [path.join(scripts, script), ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function snapshot(dir) {
  const files = {};
  for (const rel of ["AGENTS.md", "CLAUDE.md", ".gitignore", ".claude/settings.json", ".opencode/agent/analyst.md"]) {
    const file = path.join(dir, rel);
    files[rel] = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  }
  return files;
}

test("apply-templates creates every file in an empty project", () => {
  const dir = tmpDir();
  const res = node("apply-templates.mjs", ["--project", dir]);
  assert.equal(res.status, 0, res.stderr);
  const files = snapshot(dir);
  for (const [rel, text] of Object.entries(files)) assert.notEqual(text, null, `${rel} missing`);
  assert.match(files["AGENTS.md"], /agent-orchestra:start/);
  assert.match(files["CLAUDE.md"], /you are the conductor/);
  assert.match(files[".gitignore"], /^\.orchestra\/$/m);
  const settings = JSON.parse(files[".claude/settings.json"]);
  assert.ok(settings.permissions.allow.includes('Bash(agy -p "Read .orchestra/tasks/*)'));
});

test("apply-templates is idempotent", () => {
  const dir = tmpDir();
  node("apply-templates.mjs", ["--project", dir]);
  const first = snapshot(dir);
  const res = node("apply-templates.mjs", ["--project", dir]);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(snapshot(dir), first);
});

test("apply-templates keeps existing content and settings", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), "# My project\n\nKeep me.\n");
  fs.mkdirSync(path.join(dir, ".claude"));
  fs.writeFileSync(
    path.join(dir, ".claude", "settings.json"),
    Buffer.concat([BOM, Buffer.from(JSON.stringify({ model: "x", permissions: { allow: ["Bash(ls:*)"] } }))]),
  );
  const res = node("apply-templates.mjs", ["--project", dir]);
  assert.equal(res.status, 0, res.stderr);
  const claudeMd = fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8");
  assert.equal(claudeMd, "# My project\n\nKeep me.\n", "the project's own CLAUDE.md must stay untouched");
  assert.match(fs.readFileSync(path.join(dir, "ORCHESTRA.md"), "utf8"), /agent-orchestra:end/);
  const raw = fs.readFileSync(path.join(dir, ".claude", "settings.json"));
  assert.ok(!raw.subarray(0, 3).equals(BOM), "settings must be written without BOM");
  const settings = JSON.parse(raw.toString("utf8"));
  assert.equal(settings.model, "x");
  assert.equal(settings.permissions.allow[0], "Bash(ls:*)");
  assert.ok(settings.permissions.allow.includes("Bash(opencode run --agent analyst *)"));
});

test("apply-templates refreshes an outdated orchestra section in place", () => {
  const dir = tmpDir();
  fs.writeFileSync(
    path.join(dir, "AGENTS.md"),
    "# Rules\n\nBefore.\n\n<!-- agent-orchestra:start -->\nold\n<!-- agent-orchestra:end -->\n\nAfter.\n",
  );
  node("apply-templates.mjs", ["--project", dir]);
  const text = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
  assert.ok(!text.includes("\nold\n"));
  assert.match(text, /Before\./);
  assert.match(text, /After\./);
  assert.equal(text.split("agent-orchestra:start").length, 2);
});

test("apply-templates --dry-run writes nothing", () => {
  const dir = tmpDir();
  const res = node("apply-templates.mjs", ["--project", dir, "--dry-run"]);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("apply-templates refuses to overwrite broken settings.json", () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, ".claude"));
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"), "{ broken");
  const res = node("apply-templates.mjs", ["--project", dir]);
  assert.equal(res.status, 1);
  assert.equal(fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf8"), "{ broken");
});

test("fix-bom detects and removes a BOM, keeping a backup", () => {
  const file = path.join(tmpDir(), "settings.json");
  fs.writeFileSync(file, Buffer.concat([BOM, Buffer.from('{"a":1}')]));
  assert.equal(node("fix-bom.mjs", [file, "--check"]).status, 1);
  const res = node("fix-bom.mjs", [file]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(file, "utf8"), '{"a":1}');
  assert.ok(fs.readFileSync(`${file}.bak`).subarray(0, 3).equals(BOM));
  assert.equal(node("fix-bom.mjs", [file, "--check"]).status, 0);
});

test("doctor flags a BOM in agy settings and reports project status as JSON", () => {
  const dir = tmpDir();
  const settings = path.join(tmpDir(), "settings.json");
  fs.writeFileSync(settings, Buffer.concat([BOM, Buffer.from("{}")]));
  node("apply-templates.mjs", ["--project", dir]);
  const res = node("doctor.mjs", ["--project", dir, "--json"], { AGENT_ORCHESTRA_AGY_SETTINGS: settings });
  const report = JSON.parse(res.stdout);
  const get = (name) => report.results.find((r) => r.name === name);
  assert.equal(get("settings.json encoding").status, "missing");
  assert.equal(get("AGENTS.md").status, "ok");
  assert.equal(get(".claude/settings.json permissions").status, "ok");
  assert.equal(get("OpenCode analyst agent").status, "warn");
  assert.equal(report.ok, false);
});

// Issue 1: the brief's "no commands, no .env" rules are enforced in agy's settings.
test("agy-guard leaves commands alone by default, so agy keeps working in other projects", () => {
  const dir = tmpDir();
  const settings = path.join(tmpDir(), "settings.json");
  fs.writeFileSync(settings, "{}");
  assert.equal(node("agy-guard.mjs", ["--project", dir], { AGENT_ORCHESTRA_AGY_SETTINGS: settings }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).permissions.deny, [`read_file(${path.join(dir, ".env")})`]);
});

test("the orchestra's agy call denies commands for that run only", () => {
  const dir = tmpDir();
  node("apply-templates.mjs", ["--project", dir]);
  const call = fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8").match(/^ *agy -p .*$/m)[0].trim();
  assert.ok(call.startsWith('agy -p "Read .orchestra/tasks/'), "must match the narrow Claude Code allow rule");
  const json = call.match(/--settings '([^']+)'/)[1];
  assert.deepEqual(JSON.parse(json).permissions.deny, ["command(*)"]);
});

test("agy-guard adds deny rules for commands and the project's .env files, keeping the rest", () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, "apps", "api"), { recursive: true });
  fs.writeFileSync(path.join(dir, "apps", "api", ".env.local"), "SECRET=1\n");
  fs.writeFileSync(path.join(dir, ".env.example"), "SECRET=\n");
  fs.mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", "x", ".env"), "");
  const settings = path.join(tmpDir(), "settings.json");
  fs.writeFileSync(
    settings,
    Buffer.concat([BOM, Buffer.from(JSON.stringify({ theme: "dark", permissions: { allow: ["command(git status)"], deny: ["command(sudo)"] } }))]),
  );
  const env = { AGENT_ORCHESTRA_AGY_SETTINGS: settings };
  const res = node("agy-guard.mjs", ["--project", dir, "--deny-commands"], env);
  assert.equal(res.status, 0, res.stderr);
  const raw = fs.readFileSync(settings);
  assert.ok(!raw.subarray(0, 3).equals(BOM), "agy ignores settings with a BOM");
  const written = JSON.parse(raw.toString("utf8"));
  assert.equal(written.theme, "dark");
  assert.deepEqual(written.permissions.allow, ["command(git status)"]);
  assert.deepEqual(written.permissions.deny, [
    "command(sudo)",
    "command(*)",
    `read_file(${path.join(dir, ".env")})`,
    `read_file(${path.join(dir, "apps", "api", ".env.local")})`,
  ]);
  assert.ok(fs.existsSync(`${settings}.bak`));
  const again = node("agy-guard.mjs", ["--project", dir, "--deny-commands"], env);
  assert.match(again.stdout, /unchanged/);
  assert.equal(fs.readFileSync(settings, "utf8"), raw.toString("utf8"));
  const report = JSON.parse(node("doctor.mjs", ["--project", dir, "--json"], env).stdout);
  assert.equal(report.results.find((r) => r.name === "deny rules (no .env)").status, "ok");
});

test("agy-guard --dry-run and broken JSON write nothing", () => {
  const dir = tmpDir();
  const settings = path.join(tmpDir(), "settings.json");
  const env = { AGENT_ORCHESTRA_AGY_SETTINGS: settings };
  assert.equal(node("agy-guard.mjs", ["--project", dir, "--dry-run"], env).status, 0);
  assert.equal(fs.existsSync(settings), false);
  fs.writeFileSync(settings, "{ broken");
  assert.equal(node("agy-guard.mjs", ["--project", dir], env).status, 1);
  assert.equal(fs.readFileSync(settings, "utf8"), "{ broken");
});

// Issue 2: Claude Code may call agy only with a task brief, never with a permission bypass.
test("apply-templates swaps the broad agy -p rule for a narrow one and denies bypass flags", () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, ".claude"));
  fs.writeFileSync(
    path.join(dir, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: ["Bash(ls:*)", "Bash(agy -p:*)", "Bash(opencode run:*)"] } }),
  );
  assert.equal(node("apply-templates.mjs", ["--project", dir]).status, 0);
  const { permissions } = JSON.parse(fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf8"));
  assert.ok(!permissions.allow.includes("Bash(agy -p:*)"));
  assert.ok(!permissions.allow.includes("Bash(opencode run:*)"));
  assert.equal(permissions.allow[0], "Bash(ls:*)");
  assert.ok(permissions.allow.every((rule) => !/^Bash\(agy -p[: ]\*\)$/.test(rule)));
  assert.ok(permissions.deny.includes("Bash(agy * --dangerously-skip-permissions*)"));
  const report = JSON.parse(node("doctor.mjs", ["--project", dir, "--json"]).stdout);
  assert.equal(report.results.find((r) => r.name === ".claude/settings.json permissions").status, "ok");
});

test("doctor reports a broad agy -p allow rule as too broad", () => {
  const dir = tmpDir();
  node("apply-templates.mjs", ["--project", dir]);
  const file = path.join(dir, ".claude", "settings.json");
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  settings.permissions.allow.push("Bash(agy -p:*)");
  fs.writeFileSync(file, JSON.stringify(settings));
  const report = JSON.parse(node("doctor.mjs", ["--project", dir, "--json"]).stdout);
  const perm = report.results.find((r) => r.name === ".claude/settings.json permissions");
  assert.equal(perm.status, "missing");
  assert.match(perm.detail, /too broad: Bash\(agy -p:\*\)/);
});

// Issue 3: a project's own (e.g. Turkish) CLAUDE.md never gets an English section.
test("apply-templates uses --conductor-file and leaves CLAUDE.md alone", () => {
  const dir = tmpDir();
  const own = "# Proje\n\nTürkçe talimatlar.\n";
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), own);
  const res = node("apply-templates.mjs", ["--project", dir, "--conductor-file", "docs/orchestra.md"]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), own);
  assert.match(fs.readFileSync(path.join(dir, "docs", "orchestra.md"), "utf8"), /you are the conductor/);
  assert.match(res.stdout, /link to it in CLAUDE\.md/);
});

// Issue 4: running again never adds the section a second time.
test("apply-templates finds a translated conductor file linked from CLAUDE.md and does not re-add it", () => {
  const dir = tmpDir();
  const claude = "# Proje\n\n| [docs/orkestra.md](docs/orkestra.md) | agy'ye iş vermeden önce |\n";
  const translated = "# AI orkestrası: Claude şef\n\nTürkçe çeviri, işaretsiz.\n";
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), claude);
  fs.mkdirSync(path.join(dir, "docs"));
  fs.writeFileSync(path.join(dir, "docs", "orkestra.md"), translated);
  for (let run = 0; run < 2; run++) {
    const res = node("apply-templates.mjs", ["--project", dir]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /kept docs[\\/]orkestra\.md/);
  }
  assert.equal(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), claude);
  assert.equal(fs.readFileSync(path.join(dir, "docs", "orkestra.md"), "utf8"), translated);
  assert.equal(fs.existsSync(path.join(dir, "ORCHESTRA.md")), false);
  const report = JSON.parse(node("doctor.mjs", ["--project", dir, "--json"]).stdout);
  assert.equal(report.results.find((r) => r.name === "Conductor instructions").status, "ok");
});

test("apply-templates stops on a half-written section instead of appending a second one", () => {
  const dir = tmpDir();
  const broken = "# Rules\n\n<!-- agent-orchestra:start -->\nhalf\n";
  fs.writeFileSync(path.join(dir, "AGENTS.md"), broken);
  const res = node("apply-templates.mjs", ["--project", dir]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Fix the markers by hand/);
  assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), broken);
});

test("apply-templates is idempotent with CRLF files and an existing .orchestra ignore line", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\r\n/.orchestra\r\n");
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Rules\r\n\r\nKeep.\r\n");
  node("apply-templates.mjs", ["--project", dir]);
  const first = snapshot(dir);
  assert.equal(first[".gitignore"], "node_modules/\r\n/.orchestra\r\n");
  node("apply-templates.mjs", ["--project", dir]);
  assert.deepEqual(snapshot(dir), first);
  assert.equal(first["AGENTS.md"].split("agent-orchestra:start").length, 2);
});

test("apply-templates keeps the project rules the conductor wrote in AGENTS.md", () => {
  const dir = tmpDir();
  node("apply-templates.mjs", ["--project", dir]);
  const file = path.join(dir, "AGENTS.md");
  const filled = fs
    .readFileSync(file, "utf8")
    .replace(/(### Project rules\n\n)<!--[\s\S]*?-->/, "$1- Stack: pnpm monorepo.\n- Never touch the VPS.")
    .replace("Do the task in the brief and nothing else.", "Old wording.");
  fs.writeFileSync(file, filled);
  assert.equal(node("apply-templates.mjs", ["--project", dir]).status, 0);
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /- Stack: pnpm monorepo\.\n- Never touch the VPS\.\n<!-- agent-orchestra:end -->/);
  assert.match(text, /Do the task in the brief and nothing else\./, "the rest of the section is refreshed");
  assert.doesNotMatch(text, /Old wording/);
});

test("agy-guard never overwrites an existing backup", () => {
  const dir = tmpDir();
  const settings = path.join(tmpDir(), "settings.json");
  fs.writeFileSync(settings, "{}");
  fs.writeFileSync(`${settings}.bak`, "original");
  const env = { AGENT_ORCHESTRA_AGY_SETTINGS: settings };
  assert.equal(node("agy-guard.mjs", ["--project", dir], env).status, 0);
  assert.equal(fs.readFileSync(`${settings}.bak`, "utf8"), "original");
  const copies = fs.readdirSync(path.dirname(settings)).filter((f) => /^settings\.json\..+\.bak$/.test(f));
  assert.equal(copies.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(settings), copies[0]), "utf8"), "{}");
});
