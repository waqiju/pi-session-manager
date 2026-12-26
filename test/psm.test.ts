import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { loadConfig, merge, selectModel } from "../src/psm/config.ts";
import { requestStop, restartRun } from "../src/psm/lifecycle.ts";
import { startRun } from "../src/psm/cli.ts";
import { alive, findRun, inspectRun, listRuns } from "../src/psm/runs.ts";
import { archiveFile, submitPrompt } from "../src/psm/interaction.ts";
import { atomicWrite, delay, readJson, writeJson } from "../src/psm/files.ts";

const fixture = fileURLToPath(new URL("./fixtures/psm-fake-pi.ts", import.meta.url));
async function until(check: () => any, timeout = 7000): Promise<any> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = check(); if (value) return value; await delay(30); }
  throw new Error("Timed out waiting for fixture");
}
function setup(t: any, extra = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "psm-test-"));
  const home = path.join(root, "home");
  const cwd = path.join(root, "project with spaces");
  mkdirSync(cwd);
  writeJson(path.join(home, "config.json"), { defaultModel: "fixture/test",
    piCommand: [process.execPath, fixture], pollMs: 30, stableMs: 90, startupTimeoutMs: 3000, turnTimeoutMs: 5000, ...extra });
  const previous = process.env.PSM_HOME;
  process.env.PSM_HOME = home;
  t.after(async () => {
    try {
      for (const run of listRuns(home, true)) {
        if (run.alive) {
          writeJson(path.join(run.dir, "stop.json"), { token: run.token });
          await until(() => !alive(readJson(path.join(run.dir, "run.json"))), 8000);
        }
      }
    } finally {
      if (previous === undefined) delete process.env.PSM_HOME; else process.env.PSM_HOME = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, home, cwd };
}
const status = (dir: string, n: string) => readJson(path.join(dir, `${n}.status.json`), {});

test("prompt CLI queues concurrent UTF-8 inputs and open uses garden's configured opener", async (t) => {
  const { cwd, root } = setup(t, { stableMs: 300 });
  const run = await startRun(cwd, "first");
  const cli = fileURLToPath(new URL("../src/psm/cli.ts", import.meta.url));
  const exec = promisify(execFile);
  const promptFile = path.join(root, "multi line.md");
  writeFileSync(promptFile, "中文\nsecond line\n");
  const results = await Promise.all([
    exec(process.execPath, [cli, "1", "--file", promptFile, "--json"], { cwd: root }),
    exec(process.execPath, [cli, "01", "third", "--json"], { cwd: root }),
  ]);
  const published = results.map((r) => JSON.parse(r.stdout));
  assert.deepEqual(published.map((r) => r.number).sort(), ["002", "003"]);
  assert.equal(readFileSync(published[0].input, "utf8"), "中文\nsecond line\n");
  await until(() => status(run.dir, "003").state === "completed");
  for (const n of ["001", "002", "003"]) {
    const reply = readFileSync(path.join(run.dir, `${n}.out.md`), "utf8");
    const start = Number(reply.match(/detail_start_line: (\d+)/)![1]);
    const end = Number(reply.match(/detail_end_line: (\d+)/)![1]);
    const detail = readFileSync(path.join(run.dir, "session.l1.md"), "utf8").split("\n").slice(start - 1, end).join("\n");
    assert.match(detail, /^## 🙋 User/);
    assert.equal((detail.match(/## 🙋 User/g) || []).length, 1);
    assert.match(detail, new RegExp(`reply ${Number(n)}:`));
  }
  assert.equal(archiveFile(run.dir), path.join(run.dir, "session.l3.md"));
  assert.throws(() => archiveFile(run.dir, "l2"), /l1 or l3/);
  const opener = path.join(root, "opener.mjs");
  const opened = path.join(root, "opened.json");
  writeFileSync(opener, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(opened)}, JSON.stringify(process.argv.slice(2)));`);
  const env = { ...process.env, PI_GARDEN_OPEN_CMD: `${process.execPath} ${opener}` };
  await exec(process.execPath, [cli, "open", "1"], { cwd: root, env });
  await until(() => existsSync(opened));
  assert.deepEqual(readJson(opened), [path.join(run.dir, "session.l3.md")]);
  rmSync(opened);
  await exec(process.execPath, [cli, "open", "1", "--level", "l1"], { cwd: root, env });
  await until(() => existsSync(opened));
  assert.deepEqual(readJson(opened), [path.join(run.dir, "session.l1.md")]);
  for (const id of ["0", "1000000", "999999"]) {
    await assert.rejects(exec(process.execPath, [cli, id, "never create a run"], { cwd: root }));
  }
  assert.equal(listRuns(undefined, true).length, 1);
  const logs = await exec(process.execPath, [cli, "logs", "1", "--no-follow"], { cwd: root });
  assert.match(logs.stdout, /reply 3:/);
  const jsonLogs = await exec(process.execPath, [cli, "logs", "1", "--format", "json", "--no-follow"], { cwd: root });
  assert.ok(jsonLogs.stdout.trim().split("\n").every((line) => JSON.parse(line).type));
  const viewer = spawn(process.execPath, [cli, "logs", "1"], { cwd: root, stdio: "pipe" });
  t.after(() => { if (viewer.exitCode === null) viewer.kill("SIGKILL"); });
  await once(viewer.stdout, "data");
  const closed = once(viewer, "close");
  viewer.kill("SIGINT");
  assert.deepEqual(await closed, [0, null]);
  assert.equal(inspectRun(run.dir).alive, true);
  await assert.rejects(exec(process.execPath, [cli, "prompt", "1", "text", "--file", promptFile]), /Usage/);
  await assert.rejects(submitPrompt(run.dir, " \n"), /empty/);
  await exec(process.execPath, [cli, "stop", "1"], { cwd: root });
  await assert.rejects(submitPrompt(run.dir, "late"), /Cannot submit/);
});

test("start prepares both archives before the first turn; concurrent open is read-only", async (t) => {
  const { cwd, root } = setup(t, { stableMs: 2000 });
  const prompt = "first 中文\n\n```ts\nconst waiting = true;\n```";
  const run = await startRun(cwd, prompt);
  assert.equal(existsSync(path.join(run.dir, "001.status.json")), false);
  const initial = ["l1", "l3"].map((level) => {
    const text = readFileSync(archiveFile(run.dir, level), "utf8");
    assert.match(text, /Waiting for the first turn result/);
    assert.ok(text.includes(prompt));
    return text;
  });
  const cli = fileURLToPath(new URL("../src/psm/cli.ts", import.meta.url));
  const exec = promisify(execFile);
  const opener = path.join(root, "early-opener.mjs");
  writeFileSync(opener, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2] + '.opened', 'yes');");
  const env = { ...process.env, PI_GARDEN_OPEN_CMD: `${process.execPath} ${opener}` };
  await Promise.all(["l1", "l3", "l3"].map((level) =>
    exec(process.execPath, [cli, "open", run.id, "--level", level], { cwd, env })));
  for (const [index, level] of ["l1", "l3"].entries()) {
    await until(() => existsSync(path.join(run.dir, `session.${level}.md.opened`)));
    assert.equal(readFileSync(archiveFile(run.dir, level), "utf8"), initial[index]);
  }
  await until(() => status(run.dir, "001").state === "completed");
  for (const level of ["l1", "l3"]) {
    const text = readFileSync(archiveFile(run.dir, level), "utf8");
    assert.match(text, /reply 1: first 中文/);
    assert.doesNotMatch(text, /Waiting for the first turn result/);
  }
});

test("archive failure preserves successful reply with unavailable detail marker", async (t) => {
  const { cwd } = setup(t, { stableMs: 300 });
  const run = await startRun(cwd, "first");
  rmSync(path.join(run.dir, "session.l1.md"));
  mkdirSync(path.join(run.dir, "session.l1.md"));
  await until(() => status(run.dir, "001").state === "completed");
  assert.ok(inspectRun(run.dir).archiveError);
  assert.match(readFileSync(path.join(run.dir, "001.out.md"), "utf8"), /detail_status: unavailable[\s\S]*reply 1: first/);
});

test("Pi resolves expressions; restart pins actual selection and supports legacy records", async (t) => {
  const { cwd, home } = setup(t);
  const run = await startRun(cwd, "first", "fuzzy:high");
  assert.equal(run.requestedModel, "fuzzy:high");
  assert.deepEqual(run.model, { provider: "fixture", model: "test", thinking: "high" });
  const args = readJson(path.join(run.dir, "observed.json")).args;
  assert.equal(args.includes("--provider"), false);
  assert.equal(args[args.indexOf("--model") + 1], "fuzzy:high");
  await until(() => status(run.dir, "001").state === "completed");
  await requestStop(run.dir);
  await until(() => inspectRun(run.dir).state === "stopped");
  writeJson(path.join(home, "config.json"), { defaultModel: "changed", models: { old: {} } });
  const restarted = await restartRun(run.dir);
  assert.deepEqual(restarted.model, run.model);
  const pinnedArgs = readJson(path.join(run.dir, "observed.json")).args;
  assert.equal(pinnedArgs[pinnedArgs.indexOf("--provider") + 1], "fixture");
  assert.equal(pinnedArgs[pinnedArgs.indexOf("--model") + 1], "test");
  assert.equal(pinnedArgs[pinnedArgs.indexOf("--thinking") + 1], "high");
  await requestStop(run.dir);
  await until(() => inspectRun(run.dir).state === "stopped");
  const legacy = readJson(path.join(run.dir, "run.json"));
  delete legacy.requestedModel;
  delete legacy.model.thinking;
  legacy.config.models = { old: { provider: "fixture", model: "test" } };
  writeJson(path.join(run.dir, "run.json"), legacy);
  assert.equal((await restartRun(run.dir)).model?.model, "test");
});

test("unresolved models never consume prompts and failed starts can retry expressions", async (t) => {
  const { cwd } = setup(t);
  await assert.rejects(startRun(cwd, "never consumed", "missing"), /did not resolve/);
  const run = listRuns(undefined, true)[0];
  assert.equal(run.model, undefined);
  assert.equal(existsSync(path.join(run.dir, "001.status.json")), false);
  const retry = readJson(path.join(run.dir, "run.json"));
  retry.requestedModel = "fuzzy";
  writeJson(path.join(run.dir, "run.json"), retry);
  assert.equal((await restartRun(run.dir)).model?.model, "test");
});

test("configuration merges ordinary fields and selects a whole models file", (t) => {
  const { home, cwd } = setup(t);
  writeJson(path.join(home, "models.json"), { providers: { demo: { baseUrl: "https://example.invalid", models: [{ id: "a", maxTokens: 100 }, { id: "b" }] } } });
  writeJson(path.join(cwd, ".psm/models.json"), { providers: { demo: { models: [{ id: "a", maxTokens: 200 }] } } });
  writeJson(path.join(cwd, ".psm/config.json"), { defaultModel: "fixture/test:high" });
  const loaded = loadConfig(cwd);
  assert.equal(loaded.modelsFile, path.join(cwd, ".psm/models.json"));
  assert.equal(readJson(loaded.modelsFile!).providers.demo.models.length, 1);
  rmSync(loaded.modelsFile!);
  assert.equal(loadConfig(cwd).modelsFile, path.join(home, "models.json"));
  writeFileSync(path.join(cwd, ".psm/models.json"), '{"apiKey":"secret-value", BROKEN');
  assert.throws(() => loadConfig(cwd), (error: Error) => /Invalid models.json/.test(error.message) && !error.message.includes("secret-value"));
  rmSync(path.join(cwd, ".psm/models.json"));
  rmSync(path.join(home, "models.json"));
  assert.equal(loadConfig(cwd).modelsFile, undefined);
  assert.equal(selectModel(loaded.config), "fixture/test:high");
  assert.deepEqual(loaded.auth, {});
  assert.equal(selectModel(loaded.config, "unknown"), "unknown");
  assert.throws(() => selectModel({ ...loaded.config, defaultModel: undefined }), /Specify/);
  writeJson(path.join(cwd, ".psm/config.json"), { models: {} });
  assert.throws(() => loadConfig(cwd), /aliases are no longer supported/);
  assert.throws(() => merge({}, JSON.parse('{"__proto__":{}}')), /Invalid/);
  writeJson(path.join(cwd, ".psm/config.json"), { pollMs: 0 });
  assert.throws(() => loadConfig(cwd), /pollMs/);
});

test("detached RPC: serial files, no early agent_end completion, UTF-8, archives, list and stop", async (t) => {
  const { cwd, home } = setup(t);
  const run = await startRun(cwd, "first 中文\u2028line", undefined, "research");
  assert.equal(run.id, "000001");
  assert.ok(existsSync(path.join(run.dir, "logs/stderr.log")));
  assert.equal(existsSync(path.join(run.dir, "stderr.log")), false);
  assert.ok(alive(run));
  const observed = readJson(path.join(run.dir, "observed.json"));
  assert.equal(observed.cwd, cwd);
  assert.equal(observed.agent, path.join(run.dir, "agent"));
  assert.equal(observed.parentSession, undefined);
  assert.ok(observed.args.includes("--no-extensions"));
  atomicWrite(path.join(run.dir, "002.in.md"), "second");
  await until(() => status(run.dir, "001").state === "running");
  assert.equal(existsSync(path.join(run.dir, "001.out.md")), false);
  await until(() => status(run.dir, "002").state === "completed");
  assert.equal(readFileSync(path.join(run.dir, "001.out.md"), "utf8").replace(/^---\n[\s\S]*?\n---\n\n/, ""), "reply 1: first 中文\u2028line");
  assert.equal(readFileSync(path.join(run.dir, "002.out.md"), "utf8").replace(/^---\n[\s\S]*?\n---\n\n/, ""), "reply 2: second");
  for (const level of ["l1", "l3"]) assert.match(readFileSync(path.join(run.dir, `session.${level}.md`), "utf8"), /second/);
  assert.ok(existsSync(path.join(run.dir, "logs/events.jsonl")));
  assert.equal(inspectRun(run.dir).archiveError, undefined);
  assert.equal(listRuns(home)[0].id, run.id);
  assert.equal(findRun(run.id.slice(0, 8), home).id, run.id);
  // Editing an already consumed input must not resubmit it.
  atomicWrite(path.join(run.dir, "001.in.md"), "edited");
  await delay(200);
  assert.equal(readFileSync(path.join(run.dir, "prompts.jsonl"), "utf8").trim().split("\n").length, 2);
  writeJson(path.join(run.dir, "stop.json"), { token: run.token });
  await until(() => inspectRun(run.dir).state === "stopped");
  assert.equal(inspectRun(run.dir).alive, false);
});

test("fast completion before acceptance response, handled commands, failed and aborted turns", async (t) => {
  const { cwd } = setup(t);
  const run = await startRun(cwd, "fast");
  await until(() => status(run.dir, "001").state === "completed");
  atomicWrite(path.join(run.dir, "002.in.md"), "handled");
  await until(() => status(run.dir, "002").state === "handled");
  atomicWrite(path.join(run.dir, "003.in.md"), "error");
  await until(() => status(run.dir, "003").state === "failed");
  assert.match(status(run.dir, "003").error, /provider failure/);
  assert.equal(existsSync(path.join(run.dir, "003.out.md")), false);
  atomicWrite(path.join(run.dir, "004.in.md"), "abort");
  await until(() => status(run.dir, "004").state === "aborted");
  atomicWrite(path.join(run.dir, "005.in.md"), "recovered");
  await until(() => status(run.dir, "005").state === "completed");
  atomicWrite(path.join(run.dir, "006.in.md"), "reject");
  await until(() => status(run.dir, "006").state === "failed");
  assert.match(status(run.dir, "006").error, /rejection/);
  assert.equal(inspectRun(run.dir).state, "idle");
});

test("incomplete files wait for stability and missing sequence; invalid numbers fail explicitly", async (t) => {
  const { cwd } = setup(t, { stableMs: 250 });
  const run = await startRun(cwd, "first");
  await until(() => status(run.dir, "001").state === "completed");
  atomicWrite(path.join(run.dir, "003.in.md"), "third");
  writeFileSync(path.join(run.dir, "002.in.md"), "partial");
  await delay(100);
  writeFileSync(path.join(run.dir, "002.in.md"), "complete");
  await delay(100);
  assert.equal(status(run.dir, "002").state, undefined);
  await until(() => status(run.dir, "003").state === "completed");
  assert.match(readFileSync(path.join(run.dir, "002.out.md"), "utf8"), /complete/);
  atomicWrite(path.join(run.dir, "1000.in.md"), "overflow");
  await until(() => inspectRun(run.dir).state === "failed");
  assert.match(inspectRun(run.dir).error!, /Invalid input number/);
});

for (const prompt of ["crash", "hang"]) {
  test(`unexpected ${prompt} marks outcome interrupted without replay`, async (t) => {
    const { cwd, home } = setup(t, { turnTimeoutMs: 350 });
    const run = await startRun(cwd, prompt).catch(() => listRuns(home, true)[0]);
    await until(() => inspectRun(run.dir).state === "failed");
    assert.equal(status(run.dir, "001").state, "interrupted");
    assert.equal(existsSync(path.join(run.dir, "001.out.md")), false);
    assert.equal(readFileSync(path.join(run.dir, "prompts.jsonl"), "utf8").trim().split("\n").length, 1);
  });
}

test("CLI exits while worker survives; status/list/stop work from another cwd", async (t) => {
  const { cwd, root, home } = setup(t);
  const cli = fileURLToPath(new URL("../src/psm/cli.ts", import.meta.url));
  const exec = promisify(execFile);
  const linked = path.join(root, "psm");
  symlinkSync(cli, linked);
  const help = await exec(process.execPath, [linked, "--help"], { cwd });
  assert.match(help.stdout, /file-driven background Pi sessions/);
  const { stdout } = await exec(process.execPath, [linked, "hang", "--json"], { cwd, env: { ...process.env, PSM_HOME: home } });
  const run = JSON.parse(stdout);
  await until(() => status(run.dir, "001").state === "running");
  assert.equal(inspectRun(run.dir).alive, true);
  const listed = await exec(process.execPath, [cli, "list", "--json"], { cwd: root });
  assert.equal(JSON.parse(listed.stdout)[0].id, run.id);
  const result = await exec(process.execPath, [cli, "stop", run.id], { cwd: root });
  assert.equal(JSON.parse(result.stdout).state, "stopped");
  assert.equal(status(run.dir, "001").state, "interrupted");
  assert.equal(existsSync(path.join(run.dir, "001.out.md")), false);
});

test("stop cancels a worker blocked during RPC startup", async (t) => {
  const { cwd, home } = setup(t, { defaultModel: "fixture/startup-hang", startupTimeoutMs: 15000 });
  const starting = startRun(cwd, "first").catch((error) => error);
  const run = await until(() => listRuns(home, true).find((r) => r.alive));
  writeJson(path.join(run.dir, "stop.json"), { token: run.token });
  await until(() => inspectRun(run.dir).state === "stopped");
  assert.match((await starting).message, /stopped/);
});

test("missing executable startup is diagnosed and recorded", async (t) => {
  const { cwd, home } = setup(t, { piCommand: ["/definitely-not-a-pi-binary"] });
  await assert.rejects(startRun(cwd, "first"), /ENOENT/);
  assert.equal(listRuns(home, true)[0].state, "failed");
});

test("list includes live old runs and recent history, stale heartbeat is interrupted", (t) => {
  const { home, root } = setup(t);
  const old = new Date(Date.now() - 2 * 86400000).toISOString();
  const base = { schema: 1, config: { pollMs: 100, startupTimeoutMs: 3000 }, state: "idle", workerPid: process.pid,
    heartbeatAt: new Date().toISOString(), createdAt: old, updatedAt: old };
  for (const id of ["live", "stale", "stopped"]) {
    const dir = path.join(root, id);
    writeJson(path.join(dir, "run.json"), { ...base, id, dir, ...(id === "stale" ? { heartbeatAt: old } : {}), ...(id === "stopped" ? { state: "stopped" } : {}) });
    writeJson(path.join(home, "registry", `${id}.json`), { id, dir });
  }
  assert.deepEqual(listRuns(home).map((r) => r.id), ["live"]);
  assert.equal(findRun("stale", home).state, "interrupted");
  assert.equal(listRuns(home, true).length, 3);
  // Do not ask teardown to stop this test process.
  writeJson(path.join(root, "live/run.json"), { ...base, id: "live", dir: path.join(root, "live"), state: "stopped" });
});

test("readJson returns fallback immediately, throws on missing without fallback, and reads valid JSON", (t) => {
  const { root } = setup(t);
  const missing = path.join(root, "does-not-exist.json");
  assert.deepEqual(readJson(missing, { ok: true }), { ok: true });
  assert.throws(() => readJson(missing), /Cannot read JSON/);
  const valid = path.join(root, "valid.json");
  writeJson(valid, { value: 42 });
  assert.deepEqual(readJson(valid), { value: 42 });
  const broken = path.join(root, "broken.json");
  writeFileSync(broken, "{not json", "utf8");
  assert.throws(() => readJson(broken), /Cannot read JSON/);
});
