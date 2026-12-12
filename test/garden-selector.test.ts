import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildSubtreeCopyText, copyToClipboard, COPY_SUBTREE_MAX } from "../extensions/garden-clipboard.ts";
import { formatAge, GardenSelectorComponent, isAltLetter, isCtrlLetter, LineInput } from "../extensions/garden-selector.ts";
import { formatDate, formatSizeLabel } from "../src/format.ts";
import type { SessionListItem } from "../src/session-list.ts";
import { buildSessionTree, flattenSessionTree } from "../src/session-tree.ts";
import { stripAnsi, visibleWidth } from "../src/textwidth.ts";

// ---------- 测试桩 ----------

/** 颜色/样式全部恒等，断言只看纯文本 */
const stubTheme = {
  fg: (_c: string, t: string) => t,
  bg: (_c: string, t: string) => t,
  bold: (t: string) => t,
};

/** 最小按键映射（对齐 pi 0.85.1 默认：enter/escape/up/down/tab/ctrl+r/ctrl+d；
 *  app.session.new 已空无默认绑定，Ctrl+N 由组件 isCtrlN 自理，不经此 mock） */
const KEY_MAP: Record<string, string> = {
  "\r": "tui.select.confirm",
  "\x1b": "tui.select.cancel",
  "\x1b[A": "tui.select.up",
  "\x1b[B": "tui.select.down",
  "\x1b[1;5D": "app.tree.foldOrUp",
  "\x1b[1;5C": "app.tree.unfoldOrDown",
  "\x1b[5~": "tui.select.pageUp",
  "\x1b[6~": "tui.select.pageDown",
  "\t": "tui.input.tab",
  "\x12": "app.session.rename",
  "\x04": "app.session.delete",
};
const stubKeybindings = {
  matches: (data: string, action: string) => KEY_MAP[data] === action,
};

let seq = 0;
function makeItem(over: Partial<SessionListItem> & { mdBase: string }): SessionListItem {
  const n = ++seq;
  return {
    path: `/tmp/x/sessions/--s--/${over.mdBase}.jsonl`,
    id: `uuid-${n}`,
    cwd: "/tmp/proj",
    created: new Date("2026-09-14T01:00:00Z"),
    modified: new Date("2026-09-14T01:00:00Z"),
    messageCount: n,
    firstMessage: `消息${n}`,
    allMessagesText: "",
    mdDir: "/tmp/x/garden/--s--",
    ...over,
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

interface Harness {
  c: GardenSelectorComponent;
  selected: string[];
  cancelled: { n: number };
  renamed: [string, string][];
  deleted: string[];
  newChildren: string[];
  copied: string[];
  loadCounts: { current: number; all: number };
}

function harness(
  items: SessionListItem[],
  allItems?: SessionListItem[],
  over: Record<string, unknown> = {},
): Harness {
  const h: Harness = {
    c: undefined as unknown as GardenSelectorComponent,
    selected: [],
    cancelled: { n: 0 },
    renamed: [],
    deleted: [],
    newChildren: [],
    copied: [],
    loadCounts: { current: 0, all: 0 },
  };
  h.c = new GardenSelectorComponent({
    theme: stubTheme,
    keybindings: stubKeybindings,
    requestRender: () => {},
    loadCurrent: async () => {
      h.loadCounts.current++;
      return items;
    },
    loadAll: async () => {
      h.loadCounts.all++;
      return allItems ?? items;
    },
    onSelect: (p) => h.selected.push(p),
    onCancel: () => h.cancelled.n++,
    renameSession: async (item, name) => {
      h.renamed.push([item.path, name]);
      return undefined;
    },
    deleteSession: async (item) => {
      h.deleted.push(item.path);
      return { ok: true };
    },
    onNewChild: (item) => {
      h.newChildren.push(item.path);
    },
    copyToClipboard: (text) => {
      h.copied.push(text);
      return { ok: true };
    },
    ...over,
  });
  return h;
}

/** 渲染为纯文本（剥 ANSI），便于断言 */
function plain(c: GardenSelectorComponent, width = 100): string {
  return c
    .render(width)
    .map((l) => stripAnsi(l))
    .join("\n");
}

test("Transplant: 过滤整棵子树，取消恢复搜索，确认跟随并允许提升为根", async () => {
  const source = makeItem({ mdBase: "a", name: "source" });
  const leaf = makeItem({ mdBase: "b", name: "leaf", parentSessionPath: source.path });
  const root = makeItem({ mdBase: "c", name: "project" });
  const dest = makeItem({ mdBase: "d", name: "target", parentSessionPath: root.path });
  const moves: (string | null)[] = [];
  const h = harness([source, leaf, root, dest], undefined, {
    transplant: async (s: SessionListItem, p: SessionListItem | null) => {
      assert.equal(s.path, source.path);
      moves.push(p?.path ?? null);
    },
  });
  const key = (k: string) => h.c.handleInput(k);
  try {
    await flush();
    key("source"); key("\x14");
    assert.match(plain(h.c), /Transplant/);
    assert.doesNotMatch(plain(h.c), /leaf/);
    key("\t"); key("\x0e"); key("target");
    assert.match(plain(h.c), /target ‹ project/);
    key("\x1b");
    assert.match(plain(h.c), /› source/);
    assert.doesNotMatch(plain(h.c), /project/);
    assert.deepEqual(h.newChildren, []);
    key("\x1b[116;5u"); key("target"); key("\r"); key("\r"); await flush();
    assert.deepEqual(moves, [dest.path]);
    assert.match(plain(h.c), /› .*source/);
    assert.match(plain(h.c), /leaf/);
    assert.deepEqual(h.selected, []);
    key("\x14"); key("\x1b[5~"); key("\r"); await flush();
    assert.deepEqual(moves, [dest.path, null]);
    key("\t"); await flush(); key("\x14");
    assert.match(plain(h.c), /仅支持 Current/);
  } finally { h.c.dispose(); }
});

test("选择器: 初始化定位当前会话且刷新不抢选择", async () => {
  const items = Array.from({ length: 20 }, (_, i) => makeItem({ mdBase: `initial-${i}`, name: `entry-${i}` }));
  const h = harness(items, undefined, { currentFilePath: `/alias/initial-18.jsonl`, maxVisible: 3 });
  try {
    await flush();
    h.c.handleInput("\r");
    assert.equal(h.selected.at(-1), items[18].path);
    assert.match(plain(h.c), /› entry-18/);
    h.c.handleInput("\x1b[A");
    await (h.c as any).loadScope("current");
    h.c.handleInput("\r");
    assert.equal(h.selected.at(-1), items[17].path);
  } finally { h.c.dispose(); }
  for (const currentFilePath of [undefined, "/absent.jsonl"]) {
    const fallback = harness(items, undefined, { currentFilePath });
    await flush();
    fallback.c.handleInput("\r");
    assert.equal(fallback.selected[0], items[0].path);
    fallback.c.dispose();
  }
});

test("选择器: 查询变化重置第一条，光标移动不重置，清空和 Esc 回树", async () => {
  const items = ["alpha", "alpine", "alps"].map((name) => makeItem({ mdBase: name, name }));
  const h = harness(items);
  const index = () => (h.c as any).selectedIndex;
  try {
    await flush();
    h.c.handleInput("\x1b[B"); h.c.handleInput("\x1b[B");
    h.c.handleInput("a");
    assert.equal(index(), 0);
    h.c.handleInput("\x1b[B");
    h.c.handleInput("\x1b[H"); h.c.handleInput("\x1b[F");
    assert.equal(index(), 1);
    h.c.handleInput("\x1b[200~lp\x1b[201~");
    assert.equal(index(), 0);
    h.c.handleInput("\x1b[B"); h.c.handleInput("\x7f");
    assert.equal(index(), 0);
    h.c.handleInput("\x1b[B");
    h.c.handleInput("\x1b");
    assert.equal(h.cancelled.n, 0);
    h.c.handleInput("\r");
    assert.equal(h.selected.at(-1), items[1].path);
    h.c.handleInput("no-match"); h.c.handleInput("\x15");
    h.c.handleInput("\r");
    assert.equal(h.selected.at(-1), items[1].path);
    h.c.handleInput("re:["); h.c.handleInput("\x1b");
    h.c.handleInput("\r");
    assert.equal(h.selected.at(-1), items[1].path);
    h.c.handleInput("\x1b");
    assert.equal(h.cancelled.n, 1);
  } finally { h.c.dispose(); }
});

test("选择器: Esc 只展开目标祖先，空结果回退缺失时选第一条", async () => {
  const root = makeItem({ mdBase: "reveal-root", name: "root" });
  const child = makeItem({ mdBase: "reveal-child", name: "child", parentSessionPath: root.path });
  const leaf = makeItem({ mdBase: "reveal-leaf", name: "needle", parentSessionPath: child.path });
  const other = makeItem({ mdBase: "other", name: "other" });
  const hidden = makeItem({ mdBase: "hidden", name: "hidden", parentSessionPath: other.path });
  const h = harness([root, child, leaf, other, hidden]);
  try {
    await flush();
    const state = h.c as any;
    state.collapsed = new Set(["reveal-root.jsonl", "reveal-child.jsonl", "other.jsonl"]);
    state.refilter();
    h.c.handleInput("needle"); h.c.handleInput("\x1b");
    h.c.handleInput("\r");
    assert.equal(h.selected.at(-1), leaf.path);
    assert.deepEqual([...state.collapsed], ["other.jsonl"]);
    assert.match(plain(h.c), /needle/);
    h.c.handleInput("no-match");
    state.items.current = [other, hidden]; // search-before selection disappeared on refresh
    state.refilter();
    h.c.handleInput("\x1b"); h.c.handleInput("\r");
    assert.equal(h.selected.at(-1), other.path);
  } finally { h.c.dispose(); }
});

test("选择器: 加载期间搜索不会被当前会话定位覆盖", async () => {
  const items = ["alpha", "alpine"].map((name) => makeItem({ mdBase: name, name }));
  let resolve!: (items: SessionListItem[]) => void;
  const h = harness(items, undefined, {
    currentFilePath: items[1].path,
    loadCurrent: () => new Promise<SessionListItem[]>((r) => { resolve = r; }),
  });
  try {
    h.c.handleInput("al");
    resolve(items);
    await flush();
    h.c.handleInput("\r");
    assert.equal(h.selected[0], items[0].path);
  } finally { h.c.dispose(); }
});

test("选择器: 声明 fullscreen 输入所有权，翻页尊重注入绑定，子模式不泄漏翻页", async () => {
  const h = harness(Array.from({ length: 40 }, (_, i) => makeItem({ mdBase: `page-${i}`, name: `item-${i}` })), undefined, {
    maxVisible: 10,
    keybindings: {
      matches: (data: string, action: string) =>
        (data === "next-page" && action === "tui.select.pageDown") ||
        (data === "prev-page" && action === "tui.select.pageUp") || stubKeybindings.matches(data, action),
    },
  });
  try {
    assert.equal(h.c.capturesViewportInput, true, "加载期间也不把翻页交给聊天");
    await flush();
    const index = () => (h.c as any).selectedIndex;
    assert.equal(index(), 0);
    h.c.handleInput("next-page");
    assert.equal(index(), 10);
    h.c.handleInput("prev-page");
    assert.equal(index(), 0);
    h.c.handleInput("item-"); // 搜索仍在列表模式
    assert.equal(h.c.capturesViewportInput, true);
    h.c.handleInput("\x1b[6~");
    assert.equal(index(), 10);
    h.c.handleInput("\x1b[5~");
    assert.equal(index(), 0);
    for (const enterMode of ["\x12", "\x04"]) { // 重命名、删除确认
      h.c.handleInput(enterMode);
      assert.equal(h.c.capturesViewportInput, true);
      h.c.handleInput("\x1b[6~");
      h.c.handleInput("\x1b[5~");
      assert.equal(index(), 0);
      h.c.handleInput("\x1b");
      assert.equal(h.c.capturesViewportInput, true);
    }
    h.c.handleInput("\x1b"); // exit search first
    assert.equal(h.cancelled.n, 0);
    h.c.handleInput("\x1b");
    assert.equal(h.cancelled.n, 1);
    assert.deepEqual(h.deleted, []);
    assert.deepEqual(h.renamed, []);
  } finally {
    h.c.dispose();
  }
});

test("选择器: 折叠/父子导航/搜索/别名 scope/复制/改名/删除", async () => {
  const root = makeItem({ mdBase: "root", name: "根" });
  const child = makeItem({ mdBase: "child", name: "分支", parentSessionPath: root.path });
  const leaf = makeItem({ mdBase: "leaf", name: "隐藏后代", parentSessionPath: child.path });
  const sibling = makeItem({ mdBase: "sibling", name: "兄弟", parentSessionPath: root.path });
  const items = [root, child, leaf, sibling];
  const h = harness(items, items.map((s) => ({ ...s, path: s.path.replace("/tmp/x/", "/alias/") })));
  const left = () => h.c.handleInput("\x1b[1;5D");
  const right = () => h.c.handleInput("\x1b[1;5C");
  const selected = () => { h.c.handleInput("\r"); return h.selected.at(-1); };
  await flush();
  try {
    assert.match(plain(h.c), /隐藏后代/);
    right(); // child
    left(); // fold child
    assert.match(plain(h.c), /分支 ◂ \(\+1\)/);
    assert.doesNotMatch(plain(h.c), /隐藏后代/);
    assert.equal(selected(), child.path);
    left(); // parent
    left(); // fold root
    assert.match(plain(h.c), /根 ◂ \(\+3\)/);
    h.c.handleInput("\x19"); // full copy, not visible projection
    await flush();
    assert.match(h.copied[0], /隐藏后代/);
    right(); // root expanded, child remains folded
    assert.doesNotMatch(plain(h.c), /隐藏后代/);
    right(); right(); right(); // child, expand, leaf
    assert.equal(selected(), leaf.path);
    right(); // leaf noop
    assert.equal(selected(), leaf.path);
    left(); left(); // child then fold
    h.c.handleInput("隐藏后代");
    assert.match(plain(h.c), /隐藏后代/);
    left(); right(); // search does not change collapse
    assert.equal(selected(), leaf.path);
    h.c.handleInput("\x15"); // clear query -> reveal selected descendant
    assert.equal(selected(), leaf.path);
    assert.match(plain(h.c), /隐藏后代/);
    left(); left(); // return to child and fold again
    h.c.handleInput("\t"); await flush();
    assert.match(plain(h.c), /分支 ◂ \(\+1\)/);
    assert.equal(selected(), child.path.replace("/tmp/x/", "/alias/"));
    h.c.handleInput("\t");
    h.c.handleInput("\x12"); h.c.handleInput("\x15"); h.c.handleInput("新名"); h.c.handleInput("\r");
    await flush();
    assert.match(plain(h.c), /新名 ◂ \(\+1\)/);
    for (const width of [20, 40, 100]) {
      assert.ok(h.c.render(width).every((line) => visibleWidth(line) <= width));
    }
    h.c.handleInput("\x04"); h.c.handleInput("\r"); await flush();
    assert.deepEqual(h.deleted, [child.path]);
    assert.match(plain(h.c), /隐藏后代/, "删父后孤儿仍可见");
  } finally { h.c.dispose(); }
});

test("选择器: 折叠后翻页只选可见节点；重开不保留折叠；空树安全", async () => {
  const root = makeItem({ mdBase: "page-root", name: "根" });
  const children = Array.from({ length: 12 }, (_, i) => makeItem({ mdBase: `page-${i}`, parentSessionPath: root.path }));
  const tail = makeItem({ mdBase: "tail", name: "尾" });
  const h = harness([root, ...children, tail], undefined, { maxVisible: 3 });
  const empty = harness([]);
  await flush();
  try {
    h.c.handleInput("\x1b[1;5D");
    h.c.handleInput("\x1b[6~"); h.c.handleInput("\r");
    assert.equal(h.selected.at(-1), tail.path);
    h.c.handleInput("\x1b[5~"); h.c.handleInput("\r");
    assert.equal(h.selected.at(-1), root.path);
    for (const key of ["\x1b[1;5D", "\x1b[1;5C", "\x1b[B", "\r"]) empty.c.handleInput(key);
    assert.deepEqual(empty.selected, []);
    const reopened = harness([root, ...children]); await flush();
    assert.doesNotMatch(plain(reopened.c), /[▾◂]/);
    assert.match(plain(reopened.c), /消息/);
    reopened.c.dispose();
  } finally { h.c.dispose(); empty.c.dispose(); }
});

test("选择器: 折叠标记置于名称后且计数同灰色；同级首字对齐；快捷键仅帮助显示", async () => {
  const root = makeItem({ mdBase: "visual-root", name: "根节点" });
  const branch = makeItem({ mdBase: "visual-branch", name: "分支节点", parentSessionPath: root.path });
  const child = makeItem({ mdBase: "visual-child", name: "后代", parentSessionPath: branch.path });
  const leaf = makeItem({ mdBase: "visual-leaf", name: "叶子节点", parentSessionPath: root.path });
  const h = harness([root, branch, child, leaf], undefined, {
    theme: {
      ...stubTheme,
      fg: (color: string, text: string) => `\x1b[${color === "dim" ? "2" : "33"}m${text}\x1b[0m`,
    },
  });
  await flush();
  try {
    const expanded = plain(h.c, 180);
    assert.match(expanded, /分支节点/);
    assert.doesNotMatch(expanded, /[▾◂]/, "已展开分支不显示箭头");
    const rows = expanded.split("\n");
    assert.equal(rows.find((s) => s.includes("分支节点"))!.indexOf("分支节点"),
      rows.find((s) => s.includes("叶子节点"))!.indexOf("叶子节点"));
    assert.doesNotMatch(expanded, /Ctrl\+←/);
    h.c.handleInput("\x1b[B"); h.c.handleInput("\x1b[1;5D");
    const raw = h.c.render(180).join("\n");
    assert.ok(raw.includes("\x1b[2m ◂ (+1)\x1b[0m"), "箭头与计数在同一个灰色片段中");
    assert.match(stripAnsi(raw), /分支节点 ◂ \(\+1\)/);
    h.c.handleInput("\x08");
    assert.match(plain(h.c, 180), /Ctrl\+← 折叠/);
  } finally { h.c.dispose(); }
});

// ---------- LineInput ----------

test("LineInput: 插入/退格/光标移动/ctrl+u/粘贴换行变空格", () => {
  const input = new LineInput();
  input.handleInput("hello");
  input.handleInput("\x1b[D"); // left
  input.handleInput("\x1b[D");
  input.handleInput("X");
  assert.equal(input.getValue(), "helXlo");
  input.handleInput("\x7f"); // backspace 删 X
  assert.equal(input.getValue(), "hello");
  input.handleInput("\x1b[H"); // home
  input.handleInput("\x7f"); // 行首退格无副作用
  assert.equal(input.getValue(), "hello");
  input.handleInput("\x1b[F"); // end（ctrl+u 只删光标前）
  input.handleInput("\x15"); // ctrl+u
  assert.equal(input.getValue(), "");
  input.handleInput("line1\r\nline2"); // 粘贴
  assert.equal(input.getValue(), "line1 line2");
  input.handleInput("\x17"); // ctrl+w 删词
  assert.equal(input.getValue(), "line1 ");
  // 不识别的 escape 序列不消费
  assert.equal(input.handleInput("\x1b[1;5D"), false);
});

test("LineInput: bracketed paste（\x1b[200~…\x1b[201~，pi 终端层重包装格式）", () => {
  const input = new LineInput();
  input.handleInput("foo");
  // 完整包装一次送达：剥标记后走可打印分支，换行变空格
  assert.equal(input.handleInput("\x1b[200~line1\r\nline2 中文\x1b[201~"), true);
  assert.equal(input.getValue(), "fooline1 line2 中文");
  // 空粘贴不消费
  assert.equal(input.handleInput("\x1b[200~\x1b[201~"), false);
  // 缺尾标记的容锊：起始标记后的内容仍按文本插入
  assert.equal(input.handleInput("\x1b[200~tail"), true);
  assert.equal(input.getValue(), "fooline1 line2 中文tail");
  // 光标中间插入
  const mid = new LineInput();
  mid.setValue("ab");
  mid.handleInput("\x1b[D"); // left → 光标在 a|b
  mid.handleInput("\x1b[200~XY\x1b[201~");
  assert.equal(mid.getValue(), "aXYb");
});

test("LineInput: 渲染假光标（反显块）+ CURSOR_MARKER（对齐 pi-tui Input）", () => {
  const input = new LineInput();
  input.setValue("旧名"); // setValue 后光标在尾
  const end = input.render(40, "❯ ", true);
  // 行尾光标：反显空格块（pi Input 同款）；marker 在假光标前（IME 定位点 = 光标列）
  assert.ok(end.includes("\x1b[7m \x1b[27m"), `行尾反显空格块: ${JSON.stringify(end)}`);
  const mi = end.indexOf("\x1b_pi:c\x07");
  assert.ok(mi !== -1 && mi < end.indexOf("\x1b[7m"), "marker 在假光标前");
  // stripAnsi 后 = prompt + 文本 + 行尾空格占位
  assert.equal(stripAnsi(end), "❯ 旧名 ");
  // 光标左移一格：反显光标处字符，不额外占列
  input.handleInput("\x1b[D");
  const mid = input.render(40, "❯ ", true);
  assert.ok(mid.includes("\x1b[7m名\x1b[27m"), `反显光标处字符: ${JSON.stringify(mid)}`);
  assert.equal(stripAnsi(mid), "❯ 旧名");
  // 宽字符光标：反显整个宽字符
  input.handleInput("\x1b[H");
  const wide = input.render(40, "❯ ", true);
  assert.ok(wide.includes("\x1b[7m旧\x1b[27m"), `宽字符反显: ${JSON.stringify(wide)}`);
  // 不聚焦：无 marker，假光标仍在（与 pi Input 一致：反显块不看 focused）
  const unfocused = input.render(40, "❯ ", false);
  assert.ok(!unfocused.includes("\x1b_pi:c\x07"));
  assert.ok(unfocused.includes("\x1b[7m旧\x1b[27m"));
});

test("LineInput: 超宽截断时 marker 与假光标存活、宽度受控", () => {
  const input = new LineInput();
  input.setValue("x".repeat(60)); // 光标在尾
  const line = input.render(20, "❯ ", true); // budget = 18 → 触发截断路径
  assert.ok(line.includes("\x1b_pi:c\x07"), `截断后 marker 存活: ${JSON.stringify(line)}`);
  assert.ok(line.includes("\x1b[7m"), `截断后假光标序列存活: ${JSON.stringify(line)}`);
  assert.ok(visibleWidth(line) <= 20, `截断后宽度受控: ${visibleWidth(line)}`);
});

// ---------- 组件 ----------

test("选择器: 加载后渲染 fork 树（缩进/分支符）", async () => {
  const a = makeItem({ mdBase: "aaa", name: "父会话", modified: new Date("2026-09-14T01:00:00Z") });
  const b = makeItem({ mdBase: "bbb", name: "子会话", parentSessionPath: "/tmp/x/sessions/--s--/aaa.jsonl", modified: new Date("2026-09-14T02:00:00Z") });
  const h = harness([a, b]);
  await flush();
  const out = plain(h.c);
  assert.ok(out.includes("garden Sessions (Current Folder)"), out);
  assert.ok(out.includes("父会话"), out);
  assert.ok(out.includes("└─ 子会话"), `fork 子节点带分支符:\n${out}`);
  assert.equal(h.loadCounts.current, 1);
  assert.equal(h.loadCounts.all, 0, "all scope 未切换前不加载");
});

test("选择器: 上下移动 + Enter 选中；Esc 取消", async () => {
  const a = makeItem({ mdBase: "aaa", modified: new Date("2026-09-14T01:00:00Z") });
  const b = makeItem({ mdBase: "bbb", modified: new Date("2026-09-14T02:00:00Z") });
  const h = harness([a, b]);
  await flush();
  h.c.handleInput("\x1b[B"); // down：b 最新排第一 → 移动到 a
  h.c.handleInput("\r");
  assert.deepEqual(h.selected, [a.path]);

  const h2 = harness([a, b]);
  await flush();
  h2.c.handleInput("\x1b");
  assert.equal(h2.cancelled.n, 1);
  assert.equal(h2.selected.length, 0);
});

test("选择器: 搜索过滤 + 清空恢复树", async () => {
  const a = makeItem({ mdBase: "aaa", name: "garden 开发" });
  const b = makeItem({ mdBase: "bbb", name: "别的话题" });
  const h = harness([a, b]);
  await flush();
  h.c.handleInput("g");
  h.c.handleInput("a");
  h.c.handleInput("r");
  let out = plain(h.c);
  assert.ok(out.includes("garden 开发"), out);
  assert.ok(!out.includes("别的话题"), out);
  for (let i = 0; i < 3; i++) h.c.handleInput("\x7f"); // 清空
  out = plain(h.c);
  assert.ok(out.includes("别的话题"), "清空后恢复完整树");
});

test("选择器: Tab 切 scope（all 懒加载 + 二次切换走缓存）", async () => {
  const cur = [makeItem({ mdBase: "aaa", name: "当前项目" })];
  const all = [
    makeItem({ mdBase: "aaa", name: "当前项目" }),
    makeItem({ mdBase: "zzz", name: "别的项目", cwd: "/tmp/other" }),
  ];
  const h = harness(cur, all);
  await flush();
  h.c.handleInput("\t");
  await flush();
  let out = plain(h.c);
  assert.equal(h.loadCounts.all, 1);
  assert.ok(out.includes("garden Sessions (All)"), out);
  assert.ok(out.includes("别的项目"), out);
  assert.ok(out.includes("/tmp/other"), "all scope 显示 cwd");
  h.c.handleInput("\t"); // 切回 current
  h.c.handleInput("\t"); // 再切 all：走缓存
  await flush();
  assert.equal(h.loadCounts.all, 1, "二次切换不重复加载");
  out = plain(h.c);
  assert.ok(out.includes("别的项目"), out);
});

test("选择器: rename 流程（ctrl+r → 输入 → enter 回写 name）", async () => {
  const a = makeItem({ mdBase: "aaa", name: "旧名" });
  const h = harness([a]);
  await flush();
  h.c.handleInput("\x12"); // ctrl+r
  assert.ok(plain(h.c).includes("Rename Session"));
  h.c.handleInput("\x15"); // 清空预填
  h.c.handleInput("新名字");
  h.c.handleInput("\r");
  await flush();
  assert.deepEqual(h.renamed, [[a.path, "新名字"]]);
  assert.equal(a.name, "新名字", "内存 item 同步更新");
  assert.ok(plain(h.c).includes("新名字"));
});

test("选择器: 删除流程（ctrl+d → enter 确认 → 列表移除）；当前 session 禁止删除", async () => {
  const a = makeItem({ mdBase: "aaa", name: "要删除的", modified: new Date("2026-09-14T01:00:00Z") });
  const cur = makeItem({ mdBase: "cur", name: "当前会话", modified: new Date("2026-09-15T01:00:00Z") });
  const h = harness([cur, a], undefined, { currentFilePath: cur.path });
  await flush();
  // cur 最新排第一 → 默认选中 cur：禁止删除
  h.c.handleInput("\x04");
  assert.ok(plain(h.c).includes("不能删除当前活跃 session"));
  assert.equal(h.deleted.length, 0);
  // 移到 a 并删除
  h.c.handleInput("\x1b[B");
  h.c.handleInput("\x04");
  assert.ok(plain(h.c).includes("Delete session?"), "确认提示");
  h.c.handleInput("\r");
  await flush();
  assert.deepEqual(h.deleted, [a.path]);
  assert.ok(!plain(h.c).includes("要删除的"), "删除后从列表移除");
});

test("isCtrlLetter: 三种终端编码匹配；修饰键不符/无修饰/异字母不匹配", () => {
  assert.ok(isCtrlLetter("\x0e", "n"), "legacy 控制字符");
  assert.ok(isCtrlLetter("\x1b[110;5u", "n"), "Kitty CSI-u");
  assert.ok(isCtrlLetter("\x1b[110;5:1u", "n"), "CSI-u 带 event type");
  assert.ok(isCtrlLetter("\x1b[110::110;5u", "n"), "CSI-u 带 base layout key");
  assert.ok(isCtrlLetter("\x1b[110;69u", "n"), "ctrl + Caps Lock 位（64+4+1）");
  assert.ok(isCtrlLetter("\x1b[27;5;110~", "n"), "xterm modifyOtherKeys");
  assert.ok(isCtrlLetter("\x19", "y"), "ctrl+y legacy");
  assert.ok(isCtrlLetter("\x1b[121;5u", "y"), "ctrl+y CSI-u");
  assert.ok(isCtrlLetter("\x1b[27;5;121~", "y"), "ctrl+y modifyOtherKeys");
  assert.ok(!isCtrlLetter("n", "n"), "裸字母");
  assert.ok(!isCtrlLetter("\x1b[110u", "n"), "无修饰 = 纯 n");
  assert.ok(!isCtrlLetter("\x1b[110;2u", "n"), "shift+n");
  assert.ok(!isCtrlLetter("\x1b[110;3u", "n"), "alt+n");
  assert.ok(!isCtrlLetter("\x1b[98;5u", "n"), "ctrl+b 别的键");
  assert.ok(!isCtrlLetter("\x19", "n"), "ctrl+y 不算 ctrl+n");
});

test("选择器: Ctrl+N 新建子会话（onNewChild 回调，三种编码）", async () => {
  const a = makeItem({ mdBase: "aaa", name: "父会话", modified: new Date("2026-09-14T01:00:00Z") });
  const b = makeItem({ mdBase: "bbb", name: "子会话", modified: new Date("2026-09-14T02:00:00Z") });
  // legacy \x0e / Kitty CSI-u / modifyOtherKeys 三种编码都应触发
  for (const data of ["\x0e", "\x1b[110;5u", "\x1b[27;5;110~"]) {
    const h = harness([a, b]);
    await flush();
    // b 最新排第一 → Ctrl+N 创建其子会话
    h.c.handleInput(data);
    assert.deepEqual(h.newChildren, [b.path], `编码 ${JSON.stringify(data)}`);
  }
  const h = harness([a, b]);
  await flush();
  assert.ok(plain(h.c).includes("Ctrl+N 新建子会话"), "hint 常驻");

  // 不传 onNewChild 时 Ctrl+N 不消费，回退到搜索输入
  const h2 = harness([a, b], undefined, { onNewChild: undefined });
  await flush();
  h2.c.handleInput("\x0e");
  h2.c.handleInput("\x1b[110;5u");
  assert.equal(h2.newChildren.length, 0);
  // \x0e 是 Shift Out（不可打印）、CSI-u 以 ESC 开头：LineInput 不识别 → 不崩即可
});

test("formatSizeLabel: 各量级", () => {
  assert.equal(formatSizeLabel(null), "?");
  assert.equal(formatSizeLabel(500), "500B");
  assert.equal(formatSizeLabel(8192), "8KB");
  assert.equal(formatSizeLabel(1258291), "1.2MB");
});

test("buildSubtreeCopyText: 头部 + Best Practices + 编号树（内联元数据）+ 详情清单", () => {
  const root = makeItem({ mdBase: "aaa", name: "根会话", messageCount: 10, modified: new Date("2026-09-14T12:00:00Z") });
  const child = makeItem({
    mdBase: "bbb",
    parentSessionPath: "/tmp/x/sessions/--s--/aaa.jsonl",
    messageCount: 5,
    firstMessage: "帮我看看这个报错",
    modified: new Date("2026-09-15T12:00:00Z"),
  });
  const grand = makeItem({
    mdBase: "ccc",
    parentSessionPath: "/tmp/x/sessions/--s--/bbb.jsonl",
    messageCount: 2,
    firstMessage: "",
    modified: new Date("2026-09-15T12:00:00Z"),
  });
  const [tree] = buildSessionTree([root, child, grand]); // child/grand 挂 root 下，唯一 root
  const flat = flattenSessionTree([tree]);
  const text = buildSubtreeCopyText(flat, (item) => ({
    path: `${item.mdDir}/${item.mdBase}.l3.md`,
    size: item.mdBase === "aaa" ? 8192 : item.mdBase === "bbb" ? 2048 : null,
  }));
  const d = (s: SessionListItem): string => formatDate(s.modified);
  const lines = text.split("\n");
  assert.equal(lines[0], `🗂️ 关联历史会话 (3 条 · 10KB)`);
  assert.equal(lines[1], "💡 Best Practices for Agents:", "行动指引当头");
  assert.ok(lines[2].includes(".l3.md") && lines[2].includes(".l1.md"), "先讲文件规范");
  assert.ok(lines[4].includes("grep") && lines[4].includes("*.l3.md"), "步骤一：grep l3");
  assert.ok(lines[5].includes("grep") && lines[5].includes("*.l1.md"), "步骤二：grep l1");
  assert.equal(lines[7], "🌲 会话树");
  assert.equal(lines[8], `[1] 根会话 — 10 msgs · 8KB · ${d(root)}`);
  assert.equal(lines[9], `└─ [2] "帮我看看这个报错" — 5 msgs · 2KB · ${d(child)}`, "无名回退首条消息摘要");
  assert.equal(lines[10], `   └─ [3] untitled — 2 msgs · ? · ${d(grand)}`, "无名且无摘要 → untitled；size 缺失 → ?");
  assert.equal(lines[12], "📄 详情与文件");
  assert.equal(lines[13], `[1] 根会话 (10 msgs · 8KB · ${d(root)})`, "详情条目：名称 + 内联元数据");
  assert.equal(lines[14], "/tmp/x/garden/--s--/aaa.l3.md", "详情条目次行 = 裸绝对路径");
  assert.equal(lines[15], "", "详情条目间空行");
  assert.equal(lines[16], `[2] "帮我看看这个报错" (5 msgs · 2KB · ${d(child)})`);
  assert.equal(lines[19], `[3] untitled (2 msgs · ? · ${d(grand)})`);
  assert.equal(lines[20], "/tmp/x/garden/--s--/ccc.l3.md");
  assert.ok(text.endsWith("\n"));
});

test("clipboard adapter: Pi public API, remote size guard and error reporting", async () => {
  const texts: string[] = [];
  const load = async () => ({ copyToClipboard: async (text: string) => { texts.push(text); } });
  assert.deepEqual(await copyToClipboard("中文", load, {}), { ok: true, remote: false });
  assert.deepEqual(await copyToClipboard("中文", load, { SSH_CONNECTION: "client server" }), { ok: true, remote: true });
  assert.deepEqual(texts, ["中文", "中文"]);
  const oversized = await copyToClipboard("中".repeat(25_001), load, { SSH_CLIENT: "client" });
  assert.equal(oversized.ok, false);
  assert.match(oversized.error!, /OSC 52/);
  assert.equal(texts.length, 2, "oversized remote copy must not silently write only remote clipboard");
  const failure = await copyToClipboard("text", async () => ({ copyToClipboard: async () => { throw new Error("unavailable"); } }), {});
  assert.deepEqual(failure, { ok: false, error: "unavailable" });
});

test("选择器: async clipboard busy guard, remote message, failure and disposal", async () => {
  const item = makeItem({ mdBase: "aaa" });
  let calls = 0;
  let resolve!: (result: { ok: boolean; remote?: boolean }) => void;
  const h = harness([item], undefined, { copyToClipboard: () => { calls++; return new Promise((r) => { resolve = r; }); } });
  await flush();
  h.c.handleInput("\x19"); h.c.handleInput("\x19");
  assert.equal(calls, 1);
  assert.match(plain(h.c), /正在复制/);
  resolve({ ok: true, remote: true });
  await flush();
  assert.match(plain(h.c, 180), /复制请求到客户端终端/);
  h.c.dispose();
  const failed = harness([item], undefined, { copyToClipboard: async () => { throw new Error("async failure"); } });
  await flush(); failed.c.handleInput("\x19"); await flush();
  assert.match(plain(failed.c), /复制失败: async failure/);
  failed.c.dispose();
  const disposed = harness([item], undefined, { copyToClipboard: () => new Promise((r) => { resolve = r; }) });
  await flush(); disposed.c.handleInput("\x19"); disposed.c.dispose();
  resolve({ ok: true }); await flush();
  assert.ok(!plain(disposed.c).includes("已复制"));
});

test("选择器: Ctrl+Y 复制子树（叶子 / 整树 / 搜索态 / 失败 / 未注入）", async () => {
  const root = makeItem({ mdBase: "aaa", name: "根会话", messageCount: 10, modified: new Date("2026-09-14T01:00:00Z") });
  const child = makeItem({
    mdBase: "bbb",
    name: "子会话",
    parentSessionPath: "/tmp/x/sessions/--s--/aaa.jsonl",
    messageCount: 5,
    modified: new Date("2026-09-14T02:00:00Z"),
  });
  const grand = makeItem({
    mdBase: "ccc",
    parentSessionPath: "/tmp/x/sessions/--s--/bbb.jsonl",
    messageCount: 2,
    firstMessage: "",
    modified: new Date("2026-09-14T03:00:00Z"),
  });
  const other = makeItem({ mdBase: "zzz", name: "别家", messageCount: 99, modified: new Date("2026-09-14T04:00:00Z") });

  // 叶子：默认选中 other（最新排第一）→ 只复制自身
  const h = harness([root, child, grand, other]);
  await flush();
  assert.ok(plain(h.c, 180).includes("Ctrl+Y 复制子树"), "足够宽时 hint 常驻");
  h.c.handleInput("\x19"); // ctrl+y legacy
  assert.equal(h.copied.length, 1);
  assert.ok(h.copied[0].startsWith("🗂️ 关联历史会话 (1 条)"), h.copied[0]);
  assert.ok(h.copied[0].includes("[1] 别家 — 99 msgs"), h.copied[0]);
  assert.ok(!h.copied[0].includes("[2]"), "叶子不连带别的树");

  // 下移到 root → Kitty CSI-u 编码复制整棵子树（3 个）
  h.c.handleInput("\x1b[B");
  h.c.handleInput("\x1b[121;5u");
  assert.equal(h.copied.length, 2);
  assert.ok(h.copied[1].includes("[1] 根会话 — 10 msgs"), h.copied[1]);
  assert.ok(h.copied[1].includes("└─ [2] 子会话 — 5 msgs"));
  assert.ok(h.copied[1].includes("untitled — 2 msgs"), "无名节点回退摘要/untitled");
  assert.ok(!h.copied[1].includes("别家"));
  assert.ok(plain(h.c).includes("已复制 3 个 session 到剪贴板"), plain(h.c));

  // 搜索态：过滤到 root，仍复制完整后代链
  const h2 = harness([root, child, grand, other]);
  await flush();
  h2.c.handleInput("根");
  h2.c.handleInput("\x19");
  assert.equal(h2.copied.length, 1);
  assert.ok(h2.copied[0].includes("[1] 根会话"), h2.copied[0]);
  assert.ok(h2.copied[0].includes("[2] 子会话 — 5 msgs"), "搜索态复制仍含后代");

  // 剪贴板失败 → error toast，不崩
  const h3 = harness([root], undefined, { copyToClipboard: () => ({ ok: false, error: "无可用剪贴板命令" }) });
  await flush();
  h3.c.handleInput("\x19");
  assert.equal(h3.copied.length, 0);
  assert.ok(plain(h3.c).includes("复制失败: 无可用剪贴板命令"), plain(h3.c));

  // 未注入 copyToClipboard → ctrl+y 不消费（落进搜索也无副作用），hint 不显示
  const h4 = harness([root], undefined, { copyToClipboard: undefined });
  await flush();
  h4.c.handleInput("\x19");
  assert.equal(h4.copied.length, 0);
  assert.ok(!plain(h4.c).includes("Ctrl+Y"));
});

test("选择器: Ctrl+Y 复制时 l3 缺失回退实际存在级别（真实文件）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garden-copy-"));
  try {
    fs.writeFileSync(path.join(dir, "aaa.l1.md"), "x".repeat(2048));
    const root = makeItem({ mdBase: "aaa", name: "根会话", messageCount: 3, mdDir: dir });
    const h = harness([root]);
    await flush();
    h.c.handleInput("\x19");
    assert.ok(h.copied[0].includes(`(3 msgs · 2KB ·`), h.copied[0]);
    assert.ok(h.copied[0].includes(`\n${path.join(dir, "aaa.l1.md")}\n`), "详情条目次行 = 裸路径，级别回退 l1");
    assert.ok(h.copied[0].includes("· 2KB)"), "stat 到真实大小，头部合计无前缀", );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("选择器: 子树超过上限拒绝复制", async () => {
  const root = makeItem({ mdBase: "aaa", name: "大根", modified: new Date("2026-09-14T01:00:00Z") });
  const children = Array.from({ length: COPY_SUBTREE_MAX + 1 }, (_, i) =>
    makeItem({
      mdBase: `c${String(i).padStart(3, "0")}`,
      parentSessionPath: "/tmp/x/sessions/--s--/aaa.jsonl",
      modified: new Date(`2026-09-14T02:${String(i % 60).padStart(2, "0")}:00Z`),
    }),
  );
  const h = harness([root, ...children]);
  await flush();
  // root 是唯一树根，默认选中 → 子树 100+1 > 99 硬拒
  h.c.handleInput("\x19");
  assert.equal(h.copied.length, 0, "超限不复制");
  assert.ok(plain(h.c).includes(`子树过大（${COPY_SUBTREE_MAX + 2}>${COPY_SUBTREE_MAX}）`), plain(h.c));
});

test("选择器: 空目录提示回填命令；加载失败进状态栏", async () => {
  const h = harness([]);
  await flush();
  assert.ok(plain(h.c).includes("/gardener-output all"), plain(h.c));

  const h2 = harness([], undefined, {
    loadCurrent: async () => {
      throw new Error("磁盘炸了");
    },
  });
  await flush();
  assert.ok(plain(h2.c).includes("磁盘炸了"), plain(h2.c));
});

test("formatAge: 各量级", () => {
  const now = Date.now();
  assert.equal(formatAge(new Date(now - 30_000)), "now");
  assert.equal(formatAge(new Date(now - 5 * 60_000)), "5m");
  assert.equal(formatAge(new Date(now - 3 * 3600_000)), "3h");
  assert.equal(formatAge(new Date(now - 2 * 86400_000)), "2d");
  assert.equal(formatAge(new Date(now - 14 * 86400_000)), "2w");
  assert.equal(formatAge(new Date(now - 60 * 86400_000)), "2mo");
  assert.equal(formatAge(new Date(now - 400 * 86400_000)), "1y");
});

// ---------- Hidden Alt+M / Ctrl+H ----------

test("Alt+M hidden, current only, cancel/confirm, busy guard and refresh", async () => {
  let prepared = 0, applied = 0;
  const h = harness([], undefined, {
    pathMerge: {
      prepare: async () => { prepared++; return ["保留 WSL", "链接 Mac"]; },
      apply: async () => { applied++; return "合并完成"; },
    },
  });
  await flush();
  assert.ok(!plain(h.c, 500).includes("Alt+M"));
  h.c.handleInput("\x0c"); await flush(); assert.equal(prepared, 0, "old Ctrl+L removed");
  h.c.handleInput("\x1bm"); h.c.handleInput("\x1bm");
  await flush(); assert.equal(prepared, 1);
  assert.match(plain(h.c), /保留 WSL/);
  h.c.handleInput("x"); h.c.handleInput("\x1b");
  assert.equal(applied, 0);
  h.c.handleInput("\x1b[109;3u"); await flush();
  h.c.handleInput("\r"); h.c.handleInput("\r"); await flush();
  assert.equal(applied, 1); assert.equal(h.loadCounts.current, 2);
  h.c.handleInput("\t"); await flush();
  h.c.handleInput("\x1b[27;3;109~"); await flush();
  assert.equal(prepared, 2); assert.match(plain(h.c), /仅支持 Current/);
  h.c.dispose();
});

test("Alt+M no candidates/errors do not offer confirmation", async () => {
  for (const prepare of [async () => null, async () => { throw new Error("同名冲突"); }]) {
    const h = harness([], undefined, { pathMerge: { prepare, apply: async () => { throw new Error("must not run"); } } });
    await flush(); h.c.handleInput("\x1bm"); await flush();
    assert.match(plain(h.c), /未发现|同名冲突/);
    assert.ok(!plain(h.c).includes("Enter 确认合并"));
    h.c.dispose();
  }
});

test("Alt letter encodings and hidden help toggle/wrapping", async () => {
  for (const key of ["\x1bm", "\x1b[109;3u", "\x1b[109;67:1u", "\x1b[27;3;109~"]) assert.ok(isAltLetter(key, "m"));
  for (const key of ["m", "\r", "\x1b[109;5u", "\x1b[109;4u"]) assert.ok(!isAltLetter(key, "m"));
  const h = harness([], undefined, { pathMerge: { prepare: async () => null, apply: async () => "" } });
  await flush();
  assert.doesNotMatch(plain(h.c, 500), /Alt\+M|Ctrl\+H/);
  h.c.handleInput("\x08");
  assert.match(plain(h.c, 100), /Alt\+M/);
  assert.match(plain(h.c, 100), /Ctrl\+H/);
  for (const line of h.c.render(40)) assert.ok(visibleWidth(line) <= 40);
  assert.match(plain(h.c, 40), /Alt\+M/);
  h.c.handleInput("\x1b[104;5u");
  assert.doesNotMatch(plain(h.c, 500), /Alt\+M|Ctrl\+H/);
  h.c.handleInput("\x1b[27;5;104~");
  assert.match(plain(h.c, 100), /Ctrl\+H/);
  h.c.dispose();
});

// ---------- Ctrl+G 反向同步 ----------

test("选择器: Ctrl+G 反向同步（prepare → 确认条汇总 → Enter apply → 重载列表）", async () => {
  const a = makeItem({ mdBase: "aaa", name: "甲" });
  let prepared = 0;
  let applied = 0;
  const h = harness([a], undefined, {
    reverseSync: {
      prepare: async () => {
        prepared++;
        return { ok: true, preview: { reparents: 1, deletes: 2, archives: 3, detached: 1 } };
      },
      apply: async () => {
        applied++;
        return { ok: true, message: "反向同步: 1 换父 · 2 删除 · 3 归档" };
      },
    },
  });
  await flush();
  assert.ok(plain(h.c, 200).includes("Ctrl+G 反向同步"), "hint 常驻（宽行不截断）");
  const loadsBefore = h.loadCounts.current;
  h.c.handleInput("\x07"); // ctrl+g legacy
  await flush();
  assert.equal(prepared, 1);
  const bar = plain(h.c);
  assert.ok(bar.includes("1 换父") && bar.includes("2 删除") && bar.includes("3 归档") && bar.includes("1 脱钩为根"), bar);
  // 确认态吞键：普通输入不进入搜索框
  h.c.handleInput("x");
  assert.ok(!plain(h.c).includes("❯ x"), "确认态吞键");
  h.c.handleInput("\r");
  await flush();
  assert.equal(applied, 1);
  assert.ok(h.loadCounts.current > loadsBefore, "apply 后重载列表");
  assert.ok(plain(h.c).includes("反向同步: 1 换父"), plain(h.c));
});

test("选择器: Ctrl+G —— 全零不进确认条；Esc 取消不 apply；all scope 拒绝；prepare 失败进状态栏", async () => {
  const a = makeItem({ mdBase: "aaa", name: "甲" });

  // 全零 → 直接提示，不进确认条
  let applied = 0;
  const h0 = harness([a], undefined, {
    reverseSync: {
      prepare: async () => ({ ok: true, preview: { reparents: 0, deletes: 0, archives: 0, detached: 0 } }),
      apply: async () => {
        applied++;
        return { ok: true, message: "x" };
      },
    },
  });
  await flush();
  h0.c.handleInput("\x07");
  await flush();
  assert.ok(plain(h0.c).includes("无需同步"), plain(h0.c));
  assert.equal(applied, 0);

  // Esc 取消 → 不 apply
  const h1 = harness([a], undefined, {
    reverseSync: {
      prepare: async () => ({ ok: true, preview: { reparents: 1, deletes: 0, archives: 0, detached: 0 } }),
      apply: async () => {
        applied++;
        return { ok: true, message: "x" };
      },
    },
  });
  await flush();
  h1.c.handleInput("\x1b[103;5u"); // ctrl+g Kitty CSI-u
  await flush();
  assert.ok(plain(h1.c).includes("应用反向同步"), "确认条出现");
  h1.c.handleInput("\x1b");
  await flush();
  assert.equal(applied, 0, "Esc 取消不 apply");
  assert.ok(!plain(h1.c).includes("应用反向同步"), "确认条消失");

  // all scope 拒绝
  const h2 = harness([a], undefined, {
    reverseSync: {
      prepare: async () => ({ ok: true, preview: { reparents: 1, deletes: 0, archives: 0, detached: 0 } }),
      apply: async () => ({ ok: true, message: "x" }),
    },
  });
  await flush();
  h2.c.handleInput("\t"); // 切到 all
  await flush();
  h2.c.handleInput("\x07");
  await flush();
  assert.ok(plain(h2.c).includes("仅支持 Current"), plain(h2.c));

  // prepare 失败（对账不一致）→ 错误进状态栏
  const h3 = harness([a], undefined, {
    reverseSync: {
      prepare: async () => ({ ok: false, error: "index.md 与 sessions 不一致：缺少 2 条" }),
      apply: async () => ({ ok: true, message: "x" }),
    },
  });
  await flush();
  h3.c.handleInput("\x07");
  await flush();
  assert.ok(plain(h3.c).includes("不一致"), plain(h3.c));
});
