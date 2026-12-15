import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { transplantSession } from "../src/transplant.ts";
import { collectJobs } from "../src/cli.ts";
import { mappedProject, readPathMappings } from "../src/path-mappings.ts";
import { gardenDirForSessionDir, listAllSessions, listProjectSessions } from "../src/session-list.ts";
import { convertSessionFile } from "../extensions/garden.ts";

function setup(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "garden-map-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = path.join(root, "sessions");
  const garden = path.join(root, "garden");
  const configure = (pathMappings: unknown) => writeFileSync(path.join(root, "settings.json"), JSON.stringify({ garden: { pathMappings } }));
  configure({ Work: ["D:\\dev\\", "/Users/a/projects", "/mnt/d/dev"], Special: ["D:/dev/special"] });
  function add(sub: string, cwd: string, id: string, hour: number, parentSession?: string) {
    const dir = path.join(sessions, sub);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    const timestamp = `2026-01-01T0${hour}:00:00.000Z`;
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, cwd, id, timestamp, parentSession }) + "\n");
    return file;
  }
  return { garden, sessions, add, configure };
}

test("pathMappings: root boundary, drive case, nested longest prefix, no local fs lookup", t => {
  const { sessions, configure } = setup(t);
  const mappings = readPathMappings(sessions);
  assert.equal(mappedProject("d:\\dev", mappings), "Work");
  assert.equal(mappedProject("D:/dev/special/Team/X/", mappings), "Special/Team/X");
  assert.equal(mappedProject("/mnt/d/dev/Team/X", mappings), "Work/Team/X");
  assert.equal(mappedProject("/Users/a/projects-old/X", mappings), undefined);
  for (const bad of [{ A: ["relative"] }, { A: ["D:/dev"], B: ["d:\\dev"] }, { "../bad": ["/dev"] }]) {
    configure(bad);
    assert.throws(() => readPathMappings(sessions), /pathMappings/);
  }
});

test("CLI, live output, Current, All and sync use one group but retain actual JSONL paths", async t => {
  const { sessions, garden, add } = setup(t);
  const win = add("--win--", "D:\\dev\\team\\api", "win", 1);
  const mac = add("--mac--", "/Users/a/projects/team/api", "mac", 2, "D:\\sessions\\--win--\\win.jsonl");
  add("--other--", "/Users/a/projects-old/team/api", "other", 3);
  const dir = path.join(garden, "--Work-team-api--");
  assert.equal(gardenDirForSessionDir(path.dirname(mac), "/mnt/d/dev/team/api"), dir);
  const run = (...args: string[]) => execFileSync(process.execPath, ["src/cli.ts", ...args]);
  run(mac);
  assert.ok(readdirSync(dir).some(f => f.includes("-002-")));
  assert.equal((await listProjectSessions(dir)).length, 1);
  assert.ok(convertSessionFile(win));
  run(sessions, "--sync");
  run(mac, "--index");
  const items = await listProjectSessions(dir);
  assert.deepEqual(items.map(i => i.path).sort(), [win, mac].sort());
  assert.equal(items.find(i => i.path === mac)?.parentSessionPath, win);
  assert.equal(items.find(i => i.path === win)?.cwd, "D:\\dev\\team\\api");
  assert.equal((await listAllSessions(garden)).length, 3);
  assert.deepEqual(readdirSync(garden).sort(), ["--Work-team-api--", "--other--"]);
  assert.match(readFileSync(path.join(dir, "index.md"), "utf8"), /-002-/);
  assert.deepEqual(readdirSync(sessions).sort(), ["--mac--", "--other--", "--win--"]);
  const child = items.find(i => i.path === mac)!;
  await transplantSession(path.dirname(win), dir, child, null, () => true);
  assert.equal(JSON.parse(readFileSync(mac, "utf8")).parentSession, undefined);
  writeFileSync(path.join(dir, "bad.l3.md"), '---\nsession_id: "bad"\nsource: "../bad.jsonl"\n---\n');
  assert.equal((await listProjectSessions(dir)).length, 2);
});

test("identical synced sessions count once; divergent copies and flattened collisions fail before writing", t => {
  const { sessions, add } = setup(t);
  const a = add("win", "D:/dev/a-b", "x", 1);
  const b = add("mac", "/Users/a/projects/a-b", "x", 2);
  assert.throws(() => collectJobs(sessions), /ID 冲突/);
  copyFileSync(a, b);
  assert.equal(collectJobs(sessions).jobs.length, 1);
  add("nested", "/mnt/d/dev/a/b", "y", 3);
  assert.throws(() => collectJobs(sessions), /目录冲突/);
});
