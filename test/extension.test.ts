import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import garden, { convertSessionFile, gardenPathsFor, readConfig } from "../extensions/garden.ts";
import { collectJobs, convertGroup, prepareGroup, processFile } from "../src/cli.ts";
import { generateDirIndex } from "../src/index-page.ts";
import { listProjectSessions } from "../src/session-list.ts";
import { localDate } from "../src/naming.ts";
import { buildSampleJsonl } from "./sample.ts";

type Handler = (event: any, ctx: any) => Promise<unknown>;

function mockPi() {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> }>();
  const pi = {
    on: (ev: string, h: Handler) => void handlers.set(ev, h),
    registerCommand: (name: string, opts: any) => void commands.set(name, opts),
  };
  return { pi, handlers, commands };
}

function mockCtx(file: string | undefined, logs: string[]) {
  return {
    sessionManager: { getSessionFile: () => file },
    hasUI: true,
    ui: { notify: (m: string, l: string) => logs.push(`${l}:${m}`) },
  };
}

/** tmp 下搭 pi 标准布局 sessions/<sub>/xxx.jsonl */
function setup(): { root: string; sessionFile: string } {
  const root = mkdtempSync(path.join(tmpdir(), "garden-ext-test-"));
  const sub = path.join(root, "sessions", "--tmp-proj--");
  mkdirSync(sub, { recursive: true });
  const sessionFile = path.join(sub, "2026-09-14T01-00-00_test.jsonl");
  writeFileSync(sessionFile, buildSampleJsonl());
  return { root, sessionFile };
}

/** env 补丁在 fn 全程有效（含 async fn 的所有 await 之后），落定后才还原 */
async function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  const effectivePatch = { SSH_CONNECTION: undefined, SSH_CLIENT: undefined, PI_GARDEN_OPEN_MODE: undefined, ...patch };
  for (const k of Object.keys(effectivePatch)) {
    saved[k] = process.env[k];
    if (effectivePatch[k] === undefined) delete process.env[k];
    else process.env[k] = effectivePatch[k];
  }
  try {
    return await fn(); // 必须 await：否则 finally 会在 async fn 的第一个 await 处提前还原
  } finally {
    for (const k of Object.keys(effectivePatch)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("withEnv: async fn 全程保持补丁，结束后还原", async () => {
  delete process.env.PI_GARDEN_TEST_PROBE;
  await withEnv({ PI_GARDEN_TEST_PROBE: "1" }, async () => {
    assert.equal(process.env.PI_GARDEN_TEST_PROBE, "1");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(process.env.PI_GARDEN_TEST_PROBE, "1", "await 之后补丁仍在（回归：finally 不得提前还原）");
  });
  assert.equal(process.env.PI_GARDEN_TEST_PROBE, undefined, "结束后已还原");
});

test("readConfig: 默认值 / 停用 / live 间隔 / 选择器全文开关 / 导出级别", () => {
  assert.deepEqual(readConfig({}), { enabled: true, liveIntervalMs: 5_000, selectorFullText: true, levels: ["l1", "l3"] });
  assert.deepEqual(readConfig({ PI_GARDEN: "0" }), { enabled: false, liveIntervalMs: 5_000, selectorFullText: true, levels: ["l1", "l3"] });
  assert.deepEqual(readConfig({ PI_GARDEN_LIVE_INTERVAL_S: "0" }), { enabled: true, liveIntervalMs: 0, selectorFullText: true, levels: ["l1", "l3"] });
  assert.deepEqual(readConfig({ PI_GARDEN_LIVE_INTERVAL_S: "2.5" }), { enabled: true, liveIntervalMs: 2500, selectorFullText: true, levels: ["l1", "l3"] });
  assert.deepEqual(readConfig({ PI_GARDEN_LIVE_INTERVAL_S: "abc" }), { enabled: true, liveIntervalMs: 0, selectorFullText: true, levels: ["l1", "l3"] });
  assert.deepEqual(readConfig({ PI_GARDEN_SELECTOR_FULLTEXT: "0" }), { enabled: true, liveIntervalMs: 5_000, selectorFullText: false, levels: ["l1", "l3"] });
  // PI_GARDEN_LEVELS：大小写不敏感、去重、保序；全部非法回退默认
  assert.deepEqual(readConfig({ PI_GARDEN_LEVELS: "l0,l2" }).levels, ["l0", "l2"]);
  assert.deepEqual(readConfig({ PI_GARDEN_LEVELS: " L3, l1 ,l3 " }).levels, ["l3", "l1"]);
  assert.deepEqual(readConfig({ PI_GARDEN_LEVELS: "l9" }).levels, ["l1", "l3"]);
  assert.deepEqual(readConfig({ PI_GARDEN_LEVELS: "" }).levels, ["l1", "l3"]);
});

test("gardenPathsFor: 只接受 pi 标准 sessions 布局", () => {
  const p = gardenPathsFor("/home/u/.pi/agent/sessions/--cwd--/s.jsonl");
  assert.deepEqual(p, { sub: "--cwd--", outRoot: "/home/u/.pi/agent/garden" });
  assert.equal(gardenPathsFor("/home/u/.pi/agent/sessions/s.jsonl"), null); // 少一层 sub
  assert.equal(gardenPathsFor("/home/u/other/--cwd--/s.jsonl"), null); // 非 sessions 目录
  assert.equal(gardenPathsFor("/home/u/.pi/agent/sessions/--cwd--/s.txt"), null); // 非 jsonl
});

const SAMPLE_BASE = "2026-09-14-001-garden_开发会话";

/** 最小 session fixture：header + 可选 session_info + 一条 user 消息 */
function sess(id: string, timestamp: string, name?: string): string {
  const lines: Record<string, unknown>[] = [{ type: "session", version: 3, id, timestamp, cwd: "/tmp/proj" }];
  if (name !== undefined) lines.push({ type: "session_info", id: `${id}-n`, parentId: null, timestamp, name });
  lines.push({ type: "message", id: `${id}-m`, parentId: null, timestamp, message: { role: "user", content: `hi from ${id}`, timestamp: 1 } });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

/** 读输出文件的 frontmatter session_id */
function ownerOf(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8").match(/^session_id: "([^"]*)"$/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

test("convertSessionFile: live 转换编号撞车避让（Ctrl+N 顶掉兄弟 session 的回归）", () => {
  const root = mkdtempSync(path.join(tmpdir(), "garden-ext-test-"));
  const sub = path.join(root, "sessions", "--tmp-proj--");
  mkdirSync(sub, { recursive: true });
  const gardenDir = path.join(root, "garden", "--tmp-proj--");
  // 正午 UTC：任意真实时区都落在同一本地日期；全未命名（slug 同为 untitled，最坏撞车情形）
  const a = path.join(sub, "2026-09-15T12-10-00_a.jsonl");
  const b = path.join(sub, "2026-09-15T12-20-00_b.jsonl");
  const d = localDate("2026-09-15T12:10:00.000Z");
  const l1 = (n: number) => path.join(gardenDir, `${d}-${String(n).padStart(3, "0")}-untitled.l1.md`);
  try {
    writeFileSync(a, sess("aaa", "2026-09-15T12:10:00.000Z"));
    writeFileSync(b, sess("bbb", "2026-09-15T12:20:00.000Z"));
    // 全量组转换：a=001, b=002
    convertGroup(collectJobs(path.join(root, "sessions")).jobs, gardenDir, ["l1"], () => {});
    assert.equal(ownerOf(l1(1)), "aaa");
    assert.equal(ownerOf(l1(2)), "bbb");

    // live 转换 b（单 session 组算出 001）→ 避让到 002（自己）→ 幂等跳过，不碰 a 的文件
    const r1 = convertSessionFile(b, ["l1"]);
    assert.equal(r1?.base, `${d}-002-untitled`);
    assert.equal(ownerOf(l1(1)), "aaa", "a 的文件不得被动");

    // Ctrl+N 场景：新 session c（当日更晚）live 转换 → 避让到 003，a/b 文件不动
    const c = path.join(sub, "2026-09-15T12-30-00_c.jsonl");
    writeFileSync(c, sess("ccc", "2026-09-15T12:30:00.000Z"));
    const r2 = convertSessionFile(c, ["l1"]);
    assert.equal(r2?.base, `${d}-003-untitled`);
    assert.equal(ownerOf(l1(1)), "aaa", "回归：node11 不得被 node-new 顶掉");
    assert.equal(ownerOf(l1(2)), "bbb");
    assert.equal(ownerOf(l1(3)), "ccc");

    // 模拟旧版 bug 的撞车现场：c 的内容被写进 a 的 001 文件（a 的 md 被毁）
    const cPrep = prepareGroup([{ src: c, sub: "--tmp-proj--" }], () => {})[0];
    processFile({ ...cPrep, base: `${d}-001-untitled` }, gardenDir, ["l1"]);
    assert.equal(ownerOf(l1(1)), "ccc", "撞车构造成功");

    // 单遍全量组转换自愈：isUpToDate 的 session 校验识破“已最新”→ a 重写 001；
    // removeStaleOutputs 复核归属 → 不误删 a 刚重写的 001；c 归位 003
    const { results } = convertGroup(collectJobs(path.join(root, "sessions")).jobs, gardenDir, ["l1"], () => {});
    assert.equal(ownerOf(l1(1)), "aaa", "单遍全量后 a 恢复 001");
    assert.equal(ownerOf(l1(2)), "bbb");
    assert.equal(ownerOf(l1(3)), "ccc");
    assert.ok(results.every((r) => !r.error), "无失败项");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("convertSessionFile: 默认导出 l1/l3；levels 参数可指定", () => {
  const { root, sessionFile } = setup();
  try {
    const res = convertSessionFile(sessionFile);
    assert.ok(res && res.written.length === 2, `expected 2 written, got ${res?.written.length}`);
    const dir = path.join(root, "garden", "--tmp-proj--");
    for (const l of ["l1", "l3"]) assert.ok(existsSync(path.join(dir, `${SAMPLE_BASE}.${l}.md`)), `missing .${l}.md`);
    for (const l of ["l0", "l2"]) assert.ok(!existsSync(path.join(dir, `${SAMPLE_BASE}.${l}.md`)), `默认不应生成 .${l}.md`);
    // 显式指定默认不导出的级别
    const res2 = convertSessionFile(sessionFile, ["l0"]);
    assert.deepEqual(res2?.written, ["l0"]);
    assert.ok(existsSync(path.join(dir, `${SAMPLE_BASE}.l0.md`)));
    assert.equal(convertSessionFile(path.join(root, "sessions", "s.jsonl")), null); // 布局不符
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("扩展: session_shutdown / session_compact / session_start / session_info_changed 触发转换", async () => {
  const { root, sessionFile } = setup();
  try {
    await withEnv({ PI_GARDEN: undefined, PI_GARDEN_LIVE_INTERVAL_S: "0" }, async () => {
      const { pi, handlers } = mockPi();
      garden(pi as any);
      const logs: string[] = [];
      const ctx = mockCtx(sessionFile, logs);
      const l1 = path.join(root, "garden", "--tmp-proj--", `${SAMPLE_BASE}.l1.md`);
      {
        await handlers.get("session_shutdown")!({}, ctx);
        assert.ok(existsSync(l1), "shutdown 应触发转换");

        unlinkSync(l1);
        await handlers.get("session_compact")!({}, ctx);
        assert.ok(existsSync(l1), "compact 应触发转换");

        unlinkSync(l1);
        await handlers.get("session_start")!({}, ctx);
        assert.ok(existsSync(l1), "start 应触发转换");

        unlinkSync(l1);
        await handlers.get("session_info_changed")!({}, ctx);
        assert.ok(existsSync(l1), "info_changed 应触发转换");

        // ephemeral session：无文件，静默不抛错
        await handlers.get("session_shutdown")!({}, mockCtx(undefined, logs));
        assert.equal(logs.length, 0, "成功路径不打扰用户");
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("扩展: agent_settled live 防抖", async () => {
  const { root, sessionFile } = setup();
  const realNow = Date.now;
  let now = 1_000_000_000_000;
  Date.now = () => now;
  try {
    await withEnv({ PI_GARDEN_LIVE_INTERVAL_S: undefined }, async () => {
      const { pi, handlers } = mockPi();
      garden(pi as any);
      const ctx = mockCtx(sessionFile, []);
      const l1 = path.join(root, "garden", "--tmp-proj--", `${SAMPLE_BASE}.l1.md`);
      const settle = () => handlers.get("agent_settled")!({}, ctx);

      await settle(); // 首次：转换
      assert.ok(existsSync(l1));

      unlinkSync(l1);
      now += 1_000; // +1s < 5s：防抖跳过
      await settle();
      assert.ok(!existsSync(l1), "间隔内不应重复转换");

      now += 5_000; // +5s，总间隔 > 5s：再次转换
      await settle();
      assert.ok(existsSync(l1));
    });
  } finally {
    Date.now = realNow;
    rmSync(root, { recursive: true, force: true });
  }
});

test("扩展: PI_GARDEN=0 完全停用", async () => {
  await withEnv({ PI_GARDEN: "0" }, async () => {
    const { pi, handlers, commands } = mockPi();
    garden(pi as any);
    assert.equal(handlers.size, 0);
    assert.equal(commands.size, 0);
  });
});

test("扩展: /gardener-output 与 /gardener-output all 命令", async () => {
  const { root, sessionFile } = setup();
  try {
    await withEnv({}, async () => {
      const { pi, commands } = mockPi();
      garden(pi as any);
      const logs: string[] = [];
      const ctx = mockCtx(sessionFile, logs);
      const cmd = commands.get("gardener-output")!;
      await cmd.handler("", ctx);
      const last = logs.at(-1)!;
      assert.ok(last.includes("已更新"), last);
      assert.ok(last.includes(".l1.md") && last.includes(".l3.md"), last);

      await cmd.handler("", ctx); // 第二次：增量跳过
      assert.ok(logs.at(-1)?.includes("已是最新"), logs.join());

      await cmd.handler("all", ctx);
      assert.ok(logs.at(-1)?.includes("garden all: 1 个 session"), logs.join());
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("扩展: /gardener-output all 按子目录分组编号（多项目同日不互占序号）", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "garden-ext-test-"));
  const sessionsDir = path.join(root, "sessions");
  // 两个项目目录，各一个同日 session → 各自应拿自己目录的 001（编号是目录内属性）
  mkdirSync(path.join(sessionsDir, "--proj-a--"), { recursive: true });
  mkdirSync(path.join(sessionsDir, "--proj-b--"), { recursive: true });
  const cur = path.join(sessionsDir, "--proj-a--", "2026-09-15T12-00-00_a.jsonl");
  writeFileSync(cur, sess("aaa", "2026-09-15T12:00:00.000Z", "甲项目"));
  writeFileSync(path.join(sessionsDir, "--proj-b--", "2026-09-15T12-10-00_b.jsonl"), sess("bbb", "2026-09-15T12:10:00.000Z", "乙项目"));
  const d = localDate("2026-09-15T12:00:00.000Z");
  try {
    await withEnv({}, async () => {
      const { pi, commands } = mockPi();
      garden(pi as any);
      const logs: string[] = [];
      const ctx = mockCtx(cur, logs);
      await commands.get("gardener-output")!.handler("all", ctx);
      assert.ok(logs.at(-1)?.includes("garden all: 2 个 session"), logs.join());
      const ga = path.join(root, "garden", "--proj-a--");
      const gb = path.join(root, "garden", "--proj-b--");
      assert.ok(existsSync(path.join(ga, `${d}-001-甲项目.l1.md`)), "proj-a 自己的 001");
      assert.ok(existsSync(path.join(gb, `${d}-001-乙项目.l1.md`)), "proj-b 自己的 001（不被 proj-a 占号）");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("扩展: /gardener-open 转换后打开最高级别 + 级别参数校验", async () => {
  const { root, sessionFile } = setup();
  try {
    await withEnv({ PI_GARDEN_OPEN_CMD: "true" }, async () => {
      const { pi, commands } = mockPi();
      garden(pi as any);
      const logs: string[] = [];
      const ctx = mockCtx(sessionFile, logs);
      const cmd = commands.get("gardener-open")!;

      await cmd.handler("l9", ctx); // 非法级别
      assert.ok(logs.at(-1)?.includes("未知级别"), logs.join());

      await cmd.handler("", ctx); // 无产物 → 先转换 → 打开最高级别（l3 现在存在）
      assert.ok(logs.at(-1)?.includes("已打开"), logs.join());
      assert.ok(logs.at(-1)?.includes(".l3.md"), logs.join());

      await cmd.handler("l0", ctx); // 指定默认不导出的级别：按需即时生成再打开
      assert.ok(logs.at(-1)?.includes(".l0.md"), logs.join());

      await cmd.handler("l3", ctx); // 指定级别存在
      assert.ok(logs.at(-1)?.includes(".l3.md"), logs.join());

      // ephemeral session
      await cmd.handler("", mockCtx(undefined, logs));
      assert.ok(logs.at(-1)?.includes("无 session 文件"), logs.join());
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("扩展: /gardener-open 必定先转换且按写路径真实 base 打开（2026-09-24 untitled 撞车开错文件回归）", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "garden-ext-test-"));
  const sub = path.join(root, "sessions", "--tmp-proj--");
  mkdirSync(sub, { recursive: true });
  const gardenDir = path.join(root, "garden", "--tmp-proj--");
  const d = localDate("2026-09-24T02:44:17.000Z");
  const md = (n: number, l: string) => path.join(gardenDir, `${d}-${String(n).padStart(3, "0")}-untitled.${l}.md`);
  const a = path.join(sub, "2026-09-24T02-44-17_a.jsonl");
  const b = path.join(sub, "2026-09-24T08-03-20_b.jsonl");
  try {
    writeFileSync(a, sess("aaa", "2026-09-24T02:44:17.000Z"));
    writeFileSync(b, sess("bbb", "2026-09-24T08:03:20.000Z"));
    // 模拟 live 转换留下的现场：a=001；b 单 session 组算 001 → 避让 002（默认导 l1/l3）
    convertSessionFile(a);
    convertSessionFile(b);
    assert.equal(ownerOf(md(1, "l3")), "aaa");
    assert.equal(ownerOf(md(2, "l3")), "bbb");

    await withEnv({ PI_GARDEN_OPEN_CMD: "true" }, async () => {
      const { pi, commands } = mockPi();
      garden(pi as any);
      const cmd = commands.get("gardener-open")!;
      const logs: string[] = [];

      // 回归核心：open(b) 必须命中 b 的 002；旧 bug 按单 session 组重算恒 001 → 打开 a 的文件
      await cmd.handler("", mockCtx(b, logs));
      assert.ok(logs.at(-1)?.includes(`${d}-002-untitled.l3.md`), logs.join());
      assert.equal(ownerOf(md(1, "l3")), "aaa", "a 的文件不得被动");

      // open(a) 命中自己的 001
      await cmd.handler("", mockCtx(a, logs));
      assert.ok(logs.at(-1)?.includes(`${d}-001-untitled.l3.md`), logs.join());

      // open 前必定增量转换：删掉 b 的 l3 → open 重建并命中 002（旧行为此时直接拿 a 的 001 当成果）
      unlinkSync(md(2, "l3"));
      await cmd.handler("", mockCtx(b, logs));
      assert.ok(logs.at(-1)?.includes(`${d}-002-untitled.l3.md`), logs.join());
      assert.equal(ownerOf(md(2, "l3")), "bbb", "b 的产物被重建且归属正确");

      // 全程无重复造文件：目录里恰好 a/b 各两级产物
      assert.deepEqual(
        readdirSync(gardenDir).sort(),
        [`${d}-001-untitled.l1.md`, `${d}-001-untitled.l3.md`, `${d}-002-untitled.l1.md`, `${d}-002-untitled.l3.md`].sort(),
      );

      // 转换不可用则 open 失败：session 文件已消失 → 告警，不打开不造文件
      await cmd.handler("", mockCtx(path.join(sub, "2026-09-24T09-00-00_gone.jsonl"), logs));
      assert.ok(logs.at(-1)?.includes("输出文件"), logs.join());
      assert.equal(readdirSync(gardenDir).length, 4, "失败路径不得产生新文件");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("扩展: SSH 网页打开文档/索引，切会话保留服务，reload/quit 释放端口", async () => {
  const { root, sessionFile } = setup();
  const socket = createServer();
  await new Promise<void>((r) => socket.listen(0, "127.0.0.1", r));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((r) => socket.close(() => r()));
  try {
    await withEnv({ SSH_CONNECTION: "client server", PI_GARDEN_PREVIEW_PORT: String(port), PI_GARDEN_OPEN_CMD: "command-that-must-not-run" }, async () => {
      const { pi, commands, handlers } = mockPi();
      garden(pi as any);
      const logs: string[] = [];
      const ctx = { ...mockCtx(sessionFile, logs), sessionManager: { getSessionFile: () => sessionFile, getSessionDir: () => path.dirname(sessionFile) } };
      const open = commands.get("gardener-open")!;
      const url = () => logs.at(-1)!.match(/http:\/\/[^\s]+/)![0];
      try {
        await open.handler("", ctx);
        const docUrl = url();
        assert.equal((await fetch(docUrl)).status, 200);
        assert.ok(logs.at(-1)!.includes("ssh -L"));
        await open.handler("index", ctx);
        assert.match(await (await fetch(url())).text(), /href=/);
        await handlers.get("session_shutdown")!({ reason: "resume" }, ctx);
        assert.equal((await fetch(docUrl)).status, 200);
        await handlers.get("session_shutdown")!({ reason: "reload" }, ctx);
        await assert.rejects(fetch(docUrl));
        await open.handler("l1", ctx);
        assert.equal((await fetch(url())).status, 200, "port can be reopened after cleanup");
      } finally {
        await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
      }
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Transplant: ignore stale index and pending edits, protect against cycles and refresh active session", async () => {
  const { root, sessionFile } = setup();
  try {
    const dir = path.dirname(sessionFile);
    const out = path.join(root, "garden", path.basename(dir));
    const parentFile = path.join(dir, "p.jsonl");
    const stamp = "2026-09-14T01:00:00Z";
    writeFileSync(parentFile, sess("p", stamp, "parent"));
    convertSessionFile(parentFile);
    const index = (await generateDirIndex(out))!.file;
    const original = sess("s", stamp, "source");
    const header = JSON.parse(original.split("\n")[0]);
    writeFileSync(sessionFile, original);
    convertSessionFile(sessionFile, ["l1", "l2", "l3"]);
    const { pi, commands } = mockPi();
    garden(pi as any);
    let idle = false;
    await commands.get("garden")!.handler("", {
      hasUI: true, isIdle: () => idle,
      sessionManager: { getSessionDir: () => dir, getSessionFile: () => sessionFile, getHeader: () => header },
      ui: { custom: async (factory: any) => {
        const c = factory({ requestRender() {} }, {}, {}, () => {});
        const move = c.opts.transplant;
        const items = await listProjectSessions(out);
        const source = items.find(s => s.id === "s")!;
        const parent = items.find(s => s.id === "p")!;
        writeFileSync(index, "# outdated index\n");
        await assert.rejects(move(source, parent), /空闲/);
        idle = true;
        await move(source, parent);
        assert.equal(header.parentSession, parentFile);
        assert.equal(readFileSync(sessionFile, "utf8"), JSON.stringify(header) + original.slice(original.indexOf("\n")));
        const next = await listProjectSessions(out);
        const child = next.find(s => s.id === "s")!;
        assert.equal(child.parentSessionPath, parentFile);
        await assert.rejects(move(parent, child), /后代/);
        const clean = readFileSync(index, "utf8");
        assert.match(clean, /^  - .*source/m);
        writeFileSync(index, clean.replace(/^(  - .*source.*)$/m, "$1 to-delete"));
        await move(child, null);
        assert.equal(header.parentSession, undefined);
        assert.equal(readFileSync(sessionFile, "utf8"), original);
        assert.match(readFileSync(index, "utf8"), /^- .*source/m);
        assert.doesNotMatch(readFileSync(index, "utf8"), /to-delete/);
        c.dispose(); return null;
      } },
    });
    assert.equal(readFileSync(sessionFile, "utf8"), original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("扩展: hidden merge uses ctx.cwd, confirms before mutation, and refreshes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "garden-merge-ext-"));
  const cwd = "/Users/test/work/proj";
  const sub = "--Users-test-work-proj--";
  const sessionDir = path.join(root, "sessions", sub);
  const keep = path.join(root, "sessions", "--mnt-d-work-proj--");
  mkdirSync(sessionDir, { recursive: true }); mkdirSync(keep, { recursive: true });
  writeFileSync(path.join(keep, "a.jsonl"), JSON.stringify({ type: "session", cwd: "/mnt/d/work/proj", id: "a" }) + "\n");
  try {
    await withEnv({ PI_GARDEN_SELECTOR: undefined }, async () => {
      const { pi, commands } = mockPi(); garden(pi as any);
      const logs: string[] = [];
      let idle = false;
      const ctx = {
        cwd, hasUI: true, isIdle: () => idle,
        sessionManager: { getSessionDir: () => sessionDir, getSessionFile: () => undefined },
        ui: {
          notify: (m: string) => logs.push(m),
          custom: async (factory: any) => {
            const c = factory({ requestRender() {} }, { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s },
              { matches: (d: string, action: string) => d === "\r" && action === "tui.select.confirm" }, () => {});
            const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
            c.handleInput("\x1bm"); await flush();
            assert.match(c.render(200).join("\n"), /空闲/);
            idle = true; c.handleInput("\x1bm"); await flush();
            assert.match(c.render(200).join("\n"), /保留: \/mnt\/d\/work\/proj/);
            assert.equal(readdirSync(sessionDir).length, 0, "preview is read-only");
            c.handleInput("\r"); await flush();
            assert.ok(existsSync(path.join(sessionDir, "a.jsonl")));
            c.dispose(); return null;
          },
        },
      };
      await commands.get("garden")!.handler("", ctx);
      assert.ok(logs.some((s) => s.includes("目录合并完成")));
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("扩展: /garden 选择器在无 UI 模式下告警且不加载 pi 包", async () => {
  const { root, sessionFile } = setup();
  try {
    await withEnv({}, async () => {
      const { pi, commands } = mockPi();
      garden(pi as any);
      const logs: string[] = [];
      const ctx = mockCtx(sessionFile, logs);
      ctx.hasUI = false; // print 模式：guard 生效则静默返回；若误走到动态 import pi 包会直接拋错
      await commands.get("garden")!.handler("", ctx);
      assert.equal(logs.length, 0, "无 UI 时静默返回（不加载 pi 包）");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
