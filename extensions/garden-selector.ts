/**
 * garden 自绘 session 选择器 —— 替代 pi 的 SessionSelectorComponent。
 *
 * 动机（pi 0.85.1 实测）：内建组件 buildSessionTree 对每个 session 调 3 次
 * canonicalizePath（= realpathSync），`~/.pi/agent/sessions` 是 drvfs symlink 时
 * ~23ms/次：315 session 首次渲染 ≈ 22s，且搜索清空 / 切 scope / 删除重命名后重付。
 * 本组件零 realpath：fork 树按文件名配对（session-tree.ts），列表数据全部来自
 * garden md（session-list.ts），315 session 加载 ≈ 2-3s、渲染与按键 <50ms。
 *
 * 零运行时 pi 依赖（node --test 可直测）：theme / keybindings 由 ctx.ui.custom
 * 工厂注入，只需满足下面的结构化接口（pi 的 Theme / KeybindingsManager 天然满足）。
 *
 * 兄弟模块：garden-clipboard.ts（Ctrl+Y 子树复制）、garden-files.ts（删除操作）；
 * 展示格式化（nodeLabel / formatSizeLabel / formatDate）在 src/format.ts（与 CLI 的
 * index.md 生成共用）。
 */

import { statSync } from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { pickHighestLevelFile } from "../src/open.ts";
import type { ReverseSyncPreview } from "../src/reverse-sync.ts";
import type { SessionListItem } from "../src/session-list.ts";
import {
  basenameAny,
  buildSessionTree,
  visibleSessionTree,
  filterAndSortSessions,
  flattenSessionTree,
  parseSearchQuery,
  type FlatNode,
  type TreeNode,
  type VisibleFlatNode,
} from "../src/session-tree.ts";
import { getGraphemeSegmenter, truncateToWidth, visibleWidth } from "../src/textwidth.ts";
import { buildSubtreeCopyText, COPY_SUBTREE_MAX } from "./garden-clipboard.ts";

/** pi-tui 的硬件光标定位标记（IME 用）；内联以避免运行时依赖 pi 包 */
const CURSOR_MARKER = "\x1b_pi:c\x07";

/** 结构化主题接口：pi 的 Theme 类直接满足（方法参数双变） */
export interface SelectorTheme {
  fg(color: string, text: string): string;
  bg(color: string, text: string): string;
  bold(text: string): string;
}

/** 结构化按键接口：pi 的 KeybindingsManager.matches 直接满足 */
export interface SelectorKeybindings {
  matches(data: string, action: string): boolean;
}

export interface SelectorOptions {
  theme: SelectorTheme;
  keybindings: SelectorKeybindings;
  requestRender: () => void;
  /** 当前 session 的 jsonl 路径（高亮 + 禁止删除）；ephemeral 会话无 */
  currentFilePath?: string;
  loadCurrent: (onProgress: (loaded: number, total: number) => void) => Promise<SessionListItem[]>;
  loadAll: (onProgress: (loaded: number, total: number) => void) => Promise<SessionListItem[]>;
  onSelect: (path: string) => void;
  onCancel: () => void;
  transplant?: (source: SessionListItem, parent: SessionListItem | null) => Promise<void>;
  /** 重命名（pi SessionManager.appendSessionInfo 同路径）；成功返回新 mdBase（可选） */
  renameSession?: (item: SessionListItem, name: string) => Promise<string | undefined>;
  /** 新建子 session（parentSession = 选中项；空 session，pi 自动切换过去） */
  onNewChild?: (item: SessionListItem) => void;
  /** Pi clipboard adapter; remote success means OSC 52 sent, not client acknowledgment. */
  copyToClipboard?: (text: string) => { ok: boolean; error?: string; remote?: boolean } | Promise<{ ok: boolean; error?: string; remote?: boolean }>;
  /** 删除（jsonl + garden md 产物）；返回 ok/error */
  deleteSession?: (item: SessionListItem) => Promise<{ ok: boolean; error?: string }>;
  /**
   * Ctrl+G 反向同步：把人工编辑过的 index.md（换父缩进 / to-delete / to-archive）
   * 应用回 sessions（src/reverse-sync.ts）。仅 current scope 有意义（index.md 是项目级文件）。
   * prepare 做一一对账并返回确认条汇总；apply 执行并返回人读简报。
   */
  reverseSync?: {
    prepare: () => Promise<{ ok: true; preview: ReverseSyncPreview } | { ok: false; error: string }>;
    apply: () => Promise<{ ok: true; message: string } | { ok: false; error: string }>;
  };
  /** Hidden Alt+M: current cwd only; shown only in expanded help. */
  pathMerge?: {
    prepare: () => Promise<string[] | null>;
    apply: () => Promise<string>;
  };
  /** 终端高度（可选，用于自适应 maxVisible）；不传则回退 process.stdout.rows / 24 */
  getTerminalHeight?: () => number;
  maxVisible?: number;
}

// ---------- 显示小工具 ----------

function sessionLabel(s: SessionListItem): string {
  return (s.name ?? s.firstMessage).replace(/[\x00-\x1f\x7f]/g, " ").trim() || s.mdBase;
}

function shortenPath(p: string): string {
  const home = os.homedir();
  return p && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

/** 相对时间（与内建 formatSessionDate 一致：now/m/h/d/w/mo/y） */
export function formatAge(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);
  if (diffMins < 1) return "now";
  if (diffMins < 60) return `${diffMins}m`;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)}w`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo`;
  return `${Math.floor(diffDays / 365)}y`;
}

function treePrefix(node: FlatNode): string {
  if (node.depth === 0) return "";
  const parts = node.ancestorContinues.map((c) => (c ? "│  " : "   "));
  return parts.join("") + (node.isLast ? "└─ " : "├─ ");
}

// ---------- 极简行输入（搜索框 / 重命名框共用） ----------

/**
 * 单行文本编辑：可打印字符插入（含粘贴整段）、backspace/delete、左右/Home/End、
 * ctrl+a/e/u/k/w。按字素簇操作（不劈开组合字符或 emoji）。不处理 escape 序列以外的
 * 控制字符；不认识的一律不消费（交回调用方）。
 *
 * 粘贴：pi 终端层开启 bracketed paste（\x1b[?2004h）并把粘贴重包装为
 * `\x1b[200~<内容>\x1b[201~` 整串一次送达（pi-tui terminal.js），这里先剥标记
 * 再走可打印分支——否则整串命中下面的 \x1b 守卫被静默丢弃。
 * （对照：pi-tui Input.handleInput 同样显式识别 200~/201~。）
 */
export class LineInput {
  private chars: string[] = [];
  private cursor = 0;

  getValue(): string {
    return this.chars.join("");
  }

  setValue(v: string): void {
    this.chars = Array.from(getGraphemeSegmenter().segment(v), ({ segment }) => segment);
    this.cursor = this.chars.length;
  }

  /** 返回 true = 按键被消费（文本可能变了） */
  handleInput(data: string): boolean {
    if (data === "\x7f") {
      // backspace
      if (this.cursor === 0) return true;
      this.chars.splice(this.cursor - 1, 1);
      this.cursor--;
      return true;
    }
    if (data === "\x1b[3~") {
      // delete
      if (this.cursor < this.chars.length) this.chars.splice(this.cursor, 1);
      return true;
    }
    if (data === "\x1b[D") {
      this.cursor = Math.max(0, this.cursor - 1);
      return true;
    }
    if (data === "\x1b[C") {
      this.cursor = Math.min(this.chars.length, this.cursor + 1);
      return true;
    }
    if (data === "\x1b[H" || data === "\x01") {
      this.cursor = 0;
      return true;
    }
    if (data === "\x1b[F" || data === "\x05") {
      this.cursor = this.chars.length;
      return true;
    }
    if (data === "\x15") {
      // ctrl+u：删到行首
      this.chars.splice(0, this.cursor);
      this.cursor = 0;
      return true;
    }
    if (data === "\x0b") {
      // ctrl+k：删到行尾
      this.chars.length = this.cursor;
      return true;
    }
    if (data === "\x17") {
      // ctrl+w：删前一个词
      let i = this.cursor;
      while (i > 0 && this.chars[i - 1] === " ") i--;
      while (i > 0 && this.chars[i - 1] !== " ") i--;
      this.chars.splice(i, this.cursor - i);
      this.cursor = i;
      return true;
    }
    // bracketed paste 解包：剥掉 \x1b[200~ / \x1b[201~ 标记，内容落到可打印分支
    if (data.startsWith("\x1b[200~")) {
      const body = data.slice(6);
      const endIdx = body.indexOf("\x1b[201~");
      data = endIdx === -1 ? body : body.slice(0, endIdx);
    }
    if (data.startsWith("\x1b")) return false; // 不认识的 escape 序列不消费
    // 可打印输入（含中文等宽字符、粘贴的整段文本）：剥掉控制字符，换行变空格
    const cleaned = data.replace(/[\r\n]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "");
    if (!cleaned) return false;
    const before = this.chars.slice(0, this.cursor).join("") + cleaned;
    const after = this.chars.slice(this.cursor).join("");
    this.setValue(before + after);
    let offset = 0;
    this.cursor = 0;
    while (this.cursor < this.chars.length && offset < before.length) {
      offset += this.chars[this.cursor++].length;
    }
    return true;
  }

  /**
   * 渲染为一行：prompt + 文本；光标处渲染反显假光标（`\x1b[7m…\x1b[27m`，对齐 pi-tui
   * Input.render / editor.js）；聚焦时假光标前再嵌 CURSOR_MARKER（IME/硬件光标定位）。
   * 超宽时窗口跟随光标。
   *
   * 为什么必须有假光标：pi 的 showHardwareCursor 默认关（settings-manager.js
   * getShowHardwareCursor = settings ?? PI_HARDWARE_CURSOR==="1"），CURSOR_MARKER 链路
   * 默认以 `\x1b[?25l` 隐藏真光标收尾 —— 反显块是默认配置下唯一可见的光标
   * （2026-09-15 rename 无光标事故的根因：当时只嵌了 marker）。
   */
  render(width: number, prompt: string, focused = true): string {
    const budget = Math.max(0, width - visibleWidth(prompt));
    if (budget === 0) return truncateToWidth(prompt, width, "");
    // Keep the complete cursor grapheme visible; use a blank if it cannot fit.
    const current = this.chars[this.cursor] ?? " ";
    const atCursor = visibleWidth(current) <= budget ? current : " ";
    const leftBudget = budget - visibleWidth(atCursor);
    let start = this.cursor;
    let before = "";
    while (start > 0 && visibleWidth(this.chars[start - 1] + before) <= leftBudget) {
      before = this.chars[--start] + before;
    }
    // Indicate hidden text only when there is room without sacrificing the cursor.
    if (start > 0 && leftBudget > 0) {
      while (before && visibleWidth("…" + before) > leftBudget) {
        before = this.chars.slice(++start, this.cursor).join("");
      }
      before = "…" + before;
    }
    const afterBudget = budget - visibleWidth(before) - visibleWidth(atCursor);
    const after = truncateToWidth(this.chars.slice(this.cursor + 1).join(""), afterBudget, "");
    const marker = focused ? CURSOR_MARKER : "";
    return truncateToWidth(`${prompt}${before}${marker}\x1b[7m${atCursor}\x1b[27m${after}`, width, "");
  }
}

// ---------- Ctrl+字母 匹配（编码无关） ----------

/** Kitty 协议修饰键里的 Lock 位（Caps Lock + Num Lock），对齐 pi-tui keys.js 的 LOCK_MASK */
const KITTY_LOCK_MASK = 64 + 128;

/**
 * Ctrl+<letter> 判定，与 pi-tui matchesKey(data, "ctrl+<letter>") 等价但内联，保持本文件零 pi 依赖。
 * 覆盖三种终端编码（以 ctrl+n 为例）：
 *   legacy          → "\x0e"（控制字符：letter charCode & 0x1f）
 *   Kitty CSI-u     → "\x1b[110;5u"（可带 alternate keys / event type 段；pi-tui 协商 flags=7）
 *   modifyOtherKeys → "\x1b[27;5;110~"（Kitty 不可用时的回退）
 * 不走 kb.matches("app.session.*")：pi 0.85.1 把 ctrl+n 默认绑定从 app.session.new 挪给
 * toggleNamedFilter 已证明上游会改绑；且 pi 的 KeybindingsManager 不认扩展自定义 action，
 * 用户配置无法补绑。garden 选择器的自有快捷键直接认物理键。
 */
export function isCtrlLetter(data: string, letter: string): boolean {
  const code = letter.charCodeAt(0); // 期望 a-z
  if (data === String.fromCharCode(code & 0x1f)) return true;
  if (data === `\x1b[27;5;${code}~`) return true;
  // CSI-u：\x1b[<codepoint>[:shifted[:base]]][;<mod>[:event]]u；mod 值 = 修饰位 + 1，ctrl = 4
  const m = data.match(/^\x1b\[(\d+)(?::\d*)?(?::\d+)?(?:;(\d+))?(?::\d+)?u$/);
  if (!m) return false;
  const modifier = m[2] === undefined ? 0 : Number(m[2]) - 1;
  return Number(m[1]) === code && (modifier & ~KITTY_LOCK_MASK) === 4;
}

export function isAltLetter(data: string, letter: string): boolean {
  const code = letter.charCodeAt(0);
  if (data === `\x1b${letter}` || data === `\x1b[27;3;${code}~`) return true;
  const m = data.match(/^\x1b\[(\d+)(?::\d*)?(?::\d+)?(?:;(\d+))?(?::\d+)?u$/);
  if (!m) return false;
  const modifier = m[2] === undefined ? 0 : Number(m[2]) - 1;
  return Number(m[1]) === code && (modifier & ~KITTY_LOCK_MASK) === 2;
}

// ---------- 选择器组件 ----------

type Scope = "current" | "all";
type Mode = "list" | "rename";

export class GardenSelectorComponent {
  private theme: SelectorTheme;
  private keybindings: SelectorKeybindings;
  private requestRender: () => void;
  private opts: SelectorOptions;

  private showHelp = false;
  private copying = false;
  private disposed = false;
  private scope: Scope = "current";
  private mode: Mode = "list";
  private items: Record<Scope, SessionListItem[] | null> = { current: null, all: null };
  private loading: Record<Scope, boolean> = { current: false, all: false };
  private progress: { loaded: number; total: number } | null = null;
  private loadSeq: Record<Scope, number> = { current: 0, all: 0 };

  private searchInput = new LineInput();
  private moving?: {
    source: SessionListItem;
    targets: SessionListItem[];
    byPath: Map<string, SessionListItem>;
    search: LineInput;
    preSearchKey?: string;
    collapsed: Set<string>;
    help: boolean;
    saving: boolean;
  };
  private renameInput = new LineInput();
  private renameTarget: SessionListItem | null = null;
  private confirmingPathMerge: string[] | null = null;
  private mergingPaths = false;
  private confirmingDelete: SessionListItem | null = null;
  private confirmingReverseSync: ReverseSyncPreview | null = null;
  private flat: VisibleFlatNode[] = [];
  /** JSONL basename 稳定跨目录别名/改名；只在本次打开期间保留。 */
  private collapsed = new Set<string>();
  private selectedIndex = 0;
  private initialSelectionPending = true;
  private preSearchKey: string | undefined;
  private statusMessage: { type: "info" | "error"; message: string } | null = null;
  private statusTimeout: ReturnType<typeof setTimeout> | null = null;
  private maxVisible: number;
  private queryError: string | null = null;

  // Pi 1.5+: keep viewport keys in this focused inline dialog, not the transcript.
  // Also capture during rename/confirmation/loading: those modes deliberately ignore
  // paging rather than unexpectedly scrolling the chat behind the dialog.
  readonly capturesViewportInput = true;

  /** Focusable：TUI 聚焦时置位；聚焦才输出硬件光标标记 */
  focused = true;

  constructor(opts: SelectorOptions) {
    this.opts = opts;
    this.theme = opts.theme;
    this.keybindings = opts.keybindings;
    this.requestRender = opts.requestRender;
    const height = opts.getTerminalHeight?.() ?? process.stdout.rows ?? 24;
    this.maxVisible = opts.maxVisible ?? Math.max(8, height - 10); // 上下留白 ≈ 行（border×2 + header + search + blank + hints）
    void this.loadScope("current");
  }

  invalidate(): void {
    /* 无渲染缓存 */
  }

  dispose(): void {
    this.disposed = true;
    if (this.statusTimeout) clearTimeout(this.statusTimeout);
  }

  // ----- 数据加载 -----

  private async loadScope(scope: Scope): Promise<void> {
    const seq = ++this.loadSeq[scope];
    this.loading[scope] = true;
    if (scope === this.scope) {
      this.progress = null;
      this.requestRender();
    }
    const onProgress = (loaded: number, total: number): void => {
      if (scope !== this.scope || seq !== this.loadSeq[scope]) return;
      this.progress = { loaded, total };
      this.requestRender();
    };
    try {
      const loader = scope === "current" ? this.opts.loadCurrent : this.opts.loadAll;
      const items = await loader(onProgress);
      if (seq !== this.loadSeq[scope]) return; // 过期加载结果丢弃
      this.items[scope] = items;
      this.loading[scope] = false;
      if (scope !== this.scope) return;
      this.progress = null;
      if (this.initialSelectionPending) {
        this.initialSelectionPending = false;
        const current = items.find((item) => this.isCurrent(item));
        this.refilter("reveal", current && basenameAny(current.path));
      } else {
        this.refilter();
      }
      this.requestRender();
    } catch (err) {
      if (seq !== this.loadSeq[scope]) return;
      this.loading[scope] = false;
      if (scope !== this.scope) return;
      this.progress = null;
      this.setStatus(`加载失败: ${err instanceof Error ? err.message : String(err)}`, "error", 4000);
      this.items[scope] = this.items[scope] ?? [];
      this.refilter();
      this.requestRender();
    }
  }

  private toggleScope(): void {
    this.scope = this.scope === "current" ? "all" : "current";
    this.progress = null;
    if (this.items[this.scope] === null && !this.loading[this.scope]) {
      void this.loadScope(this.scope);
    } else {
      this.refilter();
    }
    this.requestRender();
  }

  /** 按当前 scope + 搜索词重建显示列表（空查询 = fork 树，非空 = 平铺搜索结果） */
  private selectedKey(): string | undefined {
    const node = this.flat[this.selectedIndex];
    return node && basenameAny(node.session.path);
  }

  private refilter(policy: "preserve" | "first" | "reveal" = "preserve", targetKey?: string): void {
    const items = this.moving?.targets ?? this.items[this.scope] ?? [];
    let selectedKey = policy === "reveal" ? targetKey : this.selectedKey();
    const query = this.searchInput.getValue().trim();
    this.queryError = null;
    if (!query) {
      const roots = buildSessionTree(items);
      if (policy === "reveal" && selectedKey) {
        const parents = new Map(visibleSessionTree(roots, new Set()).map((n) => [basenameAny(n.session.path), n.parentKey]));
        let parent = parents.get(selectedKey);
        while (parent) {
          this.collapsed.delete(parent);
          parent = parents.get(parent);
        }
      }
      this.flat = visibleSessionTree(roots, this.collapsed);
      // The virtual root is a destination only, never a search hit or session action.
      if (this.moving) this.flat.unshift({
        session: { ...this.moving.source, path: "", name: "⟨ Root · 提升为独立根节点 ⟩" },
        depth: 0, isLast: true, ancestorContinues: [], descendantCount: 0, collapsed: false,
      });
      // 普通结构更新保留身份；目标被折叠时回退到最近可见祖先。
      if (selectedKey && !this.flat.some((n) => basenameAny(n.session.path) === selectedKey)) {
        const parents = new Map(visibleSessionTree(roots, new Set()).map((n) => [basenameAny(n.session.path), n.parentKey]));
        while (selectedKey && parents.has(selectedKey)) {
          selectedKey = parents.get(selectedKey);
          if (this.flat.some((n) => basenameAny(n.session.path) === selectedKey)) break;
        }
      }
    } else {
      const parsed = parseSearchQuery(query);
      if (parsed.mode === "regex" && parsed.error) this.queryError = parsed.error;
      this.flat = filterAndSortSessions(items, query).map((session) => ({
        session,
        depth: 0,
        isLast: true,
        ancestorContinues: [],
        descendantCount: 0,
        collapsed: false,
      }));
    }
    const preserved = this.flat.findIndex((n) => basenameAny(n.session.path) === selectedKey);
    this.selectedIndex = policy === "first" ? 0 : preserved >= 0 ? preserved :
      policy === "reveal" ? 0 : Math.max(0, Math.min(this.selectedIndex, this.flat.length - 1));
  }

  private searchChanged(previous: string): void {
    const next = this.searchInput.getValue();
    if (next === previous) return;
    if (!previous.trim() && next.trim()) this.preSearchKey = this.selectedKey();
    if (!next.trim()) {
      this.refilter("reveal", this.selectedKey() ?? this.preSearchKey);
      this.preSearchKey = undefined;
    } else {
      this.refilter("first");
    }
  }

  private navigateTree(expand: boolean): void {
    if (this.searchInput.getValue().trim()) return;
    const node = this.flat[this.selectedIndex];
    if (!node) return;
    const key = basenameAny(node.session.path);
    if (expand) {
      if (node.collapsed) {
        this.collapsed.delete(key);
        this.refilter();
      } else if (node.descendantCount > 0) {
        this.selectedIndex++;
      }
    } else if (node.descendantCount > 0 && !node.collapsed) {
      this.collapsed.add(key);
      this.refilter();
    } else if (node.parentKey) {
      const parent = this.flat.findIndex((n) => basenameAny(n.session.path) === node.parentKey);
      if (parent >= 0) this.selectedIndex = parent;
    }
  }

  // ----- 状态与提示 -----

  private setStatus(message: string | null, type: "info" | "error" = "info", autoHideMs = 0): void {
    if (this.statusTimeout) {
      clearTimeout(this.statusTimeout);
      this.statusTimeout = null;
    }
    this.statusMessage = message ? { type, message } : null;
    if (message && autoHideMs) {
      this.statusTimeout = setTimeout(() => {
        this.statusMessage = null;
        this.statusTimeout = null;
        this.requestRender();
      }, autoHideMs);
    }
  }

  private isCurrent(item: SessionListItem): boolean {
    if (!this.opts.currentFilePath) return false;
    // Project aliases may give the same session a different directory in All scope.
    return item.path === this.opts.currentFilePath || path.basename(item.path) === path.basename(this.opts.currentFilePath);
  }

  // ----- 删除 / 重命名 -----

  private async doDelete(item: SessionListItem): Promise<void> {
    if (!this.opts.deleteSession) return;
    const result = await this.opts.deleteSession(item);
    if (result.ok) {
      for (const scope of ["current", "all"] as const) {
        const list = this.items[scope];
        if (list) this.items[scope] = list.filter((s) => s.path !== item.path);
      }
      this.refilter();
      this.setStatus("Session deleted", "info", 2000);
    } else {
      this.setStatus(`删除失败: ${result.error ?? "未知错误"}`, "error", 3000);
    }
    this.requestRender();
  }

  private async doRename(name: string): Promise<void> {
    const target = this.renameTarget;
    this.mode = "list";
    this.renameTarget = null;
    if (!target || !this.opts.renameSession) return;
    const next = name.trim();
    if (!next) {
      this.requestRender();
      return;
    }
    try {
      const newBase = await this.opts.renameSession(target, next);
      target.name = next;
      if (newBase) target.mdBase = newBase;
      this.refilter();
      this.setStatus("已重命名", "info", 2000);
    } catch (err) {
      this.setStatus(`重命名失败: ${err instanceof Error ? err.message : String(err)}`, "error", 3000);
    }
    this.requestRender();
  }

  // ----- 子树复制 -----

  private async doCopySubtree(): Promise<void> {
    if (!this.opts.copyToClipboard || this.copying || this.disposed) return;
    const selected = this.flat[this.selectedIndex];
    if (!selected) return;
    // 从当前 scope 全量 items 重建树（纯 Map 操作，亚毫秒），按对象同一性定位选中节点；
    // 搜索态下 flat 是平铺结果，子树仍从全量树取（语义：复制完整后代链）
    const roots = buildSessionTree(this.items[this.scope] ?? []);
    const find = (nodes: TreeNode[]): TreeNode | undefined => {
      for (const n of nodes) {
        if (n.session === selected.session) return n;
        const hit = find(n.children);
        if (hit) return hit;
      }
      return undefined;
    };
    const node = find(roots);
    if (!node) return; // 不会发生：selected 来自当前 items
    const subtree = flattenSessionTree([node]);
    if (subtree.length > COPY_SUBTREE_MAX) {
      this.setStatus(`子树过大（${subtree.length}>${COPY_SUBTREE_MAX}），请缩小范围`, "error", 3000);
      this.requestRender();
      return;
    }
    // 每个 session 取实际存在的最高级别 md（导出级别不含 l3 时不产死链）；stat 失败 → size null
    const text = buildSubtreeCopyText(subtree, (item) => {
      const p = pickHighestLevelFile(item.mdDir, item.mdBase) ?? path.join(item.mdDir, `${item.mdBase}.l3.md`);
      let size: number | null = null;
      try {
        size = statSync(p).size;
      } catch {
        /* 文件不存在等 → null */
      }
      return { path: p, size };
    });
    this.copying = true;
    this.setStatus("正在复制 …");
    this.requestRender();
    try {
      const pending = this.opts.copyToClipboard(text);
      // Preserve synchronous injected callbacks; production Pi clipboard API is async.
      const r = pending instanceof Promise ? await pending : pending;
      if (this.disposed) return;
      if (r.ok) {
        this.setStatus(r.remote ? `已发送 ${subtree.length} 个 session 的复制请求到客户端终端（需支持 OSC 52）` : `已复制 ${subtree.length} 个 session 到剪贴板`, "info", r.remote ? 5000 : 2000);
      } else {
        this.setStatus(`复制失败: ${r.error ?? "未知错误"}`, "error", 4000);
      }
    } catch (e) {
      if (!this.disposed) this.setStatus(`复制失败: ${e instanceof Error ? e.message : String(e)}`, "error", 4000);
    } finally {
      this.copying = false;
      if (!this.disposed) this.requestRender();
    }
  }

  // ----- 反向同步（index.md → sessions） -----

  private async doPrepareReverseSync(): Promise<void> {
    if (!this.opts.reverseSync) return;
    if (this.scope !== "current") {
      this.setStatus("反向同步仅支持 Current 作用域（index.md 是项目级索引）", "error", 3000);
      this.requestRender();
      return;
    }
    this.setStatus("正在校验 index.md …");
    this.requestRender();
    const r = await this.opts.reverseSync.prepare();
    if (!r.ok) {
      this.setStatus(r.error, "error", 8000);
    } else if (!r.preview.reparents && !r.preview.deletes && !r.preview.archives) {
      this.setStatus("index.md 无需同步（无换父 / 无标记）", "info", 3000);
    } else {
      this.setStatus(null);
      this.confirmingReverseSync = r.preview;
    }
    this.requestRender();
  }

  private async doApplyReverseSync(): Promise<void> {
    if (!this.opts.reverseSync) return;
    this.confirmingReverseSync = null;
    this.setStatus("反向同步应用中…");
    this.requestRender();
    const r = await this.opts.reverseSync.apply();
    if (r.ok) {
      this.setStatus(r.message, "info", 5000);
    } else {
      this.setStatus(r.error, "error", 10000);
    }
    // 无论成败都重载：数据源是 garden md，删除/归档清产物、换父重转后需刷新
    void this.loadScope("current");
    this.requestRender();
  }

  // Hidden path alias maintenance; no background scan and no global chooser.
  private async mergePaths(apply = false): Promise<void> {
    if (!this.opts.pathMerge || this.mergingPaths || this.disposed) return;
    if (this.scope !== "current") {
      this.setStatus("目录合并仅支持 Current 作用域", "error", 3000);
      this.requestRender();
      return;
    }
    this.mergingPaths = true;
    this.confirmingPathMerge = null;
    this.setStatus(apply ? "正在合并目录…" : "正在检测当前目录…");
    this.requestRender();
    try {
      if (apply) {
        const message = await this.opts.pathMerge.apply();
        if (this.disposed) return;
        this.setStatus(message);
      } else {
        const preview = await this.opts.pathMerge.prepare();
        if (this.disposed) return;
        this.confirmingPathMerge = preview;
        this.setStatus(preview ? null : "当前目录未发现可合并的路径", "info", 4000);
      }
    } catch (e) {
      if (!this.disposed) this.setStatus(`目录合并: ${(e as Error).message}`, "error");
    } finally {
      this.mergingPaths = false;
      if (!this.disposed) {
        if (apply) {
          // Invalidate in-flight All loads as well as the cache after mutation/rollback.
          ++this.loadSeq.all;
          this.loading.all = false;
          this.items.all = null;
          await this.loadScope("current");
        }
        this.requestRender();
      }
    }
  }

  private beginTransplant(): void {
    if (this.scope !== "current") return this.setStatus("移栽仅支持 Current", "error", 3000);
    const source = this.flat[this.selectedIndex]?.session;
    if (!source || this.loading.current) return;
    const items = this.items.current ?? [];
    const byPath = new Map(items.map(s => [s.path, s]));
    const excluded = new Set([source.path]);
    for (const { session } of flattenSessionTree(buildSessionTree(items))) {
      if (session.parentSessionPath && excluded.has(session.parentSessionPath)) excluded.add(session.path);
    }
    this.moving = {
      source, byPath, targets: items.filter(s => !excluded.has(s.path)), saving: false,
      search: this.searchInput, preSearchKey: this.preSearchKey, collapsed: this.collapsed, help: this.showHelp,
    };
    this.setStatus(null);
    this.showHelp = false;
    this.searchInput = new LineInput();
    this.preSearchKey = undefined;
    this.collapsed = new Set(this.collapsed);
    this.refilter("reveal", source.parentSessionPath && basenameAny(source.parentSessionPath));
    if (!this.selectedIndex && this.flat.length > 1) this.selectedIndex = 1;
  }

  private endTransplant(moved: boolean): void {
    const m = this.moving!;
    this.moving = undefined;
    this.showHelp = m.help;
    this.collapsed = m.collapsed;
    this.searchInput = moved ? new LineInput() : m.search;
    this.preSearchKey = moved ? undefined : m.preSearchKey;
    this.refilter("reveal", basenameAny(m.source.path));
  }

  private async applyTransplant(parent: SessionListItem | null): Promise<void> {
    const m = this.moving!;
    if (m.source.parentSessionPath === parent?.path) {
      this.endTransplant(false);
      this.setStatus("父节点未变化", "info", 2000);
      return;
    }
    m.saving = true;
    this.setStatus("正在移栽…");
    try {
      await this.opts.transplant!(m.source, parent);
      this.items.current = this.items.current!.map(s => s === m.source ? { ...s, parentSessionPath: parent?.path } : s);
      this.items.all = null;
      ++this.loadSeq.all;
      this.loading.all = false;
      this.endTransplant(true);
      this.setStatus(`已移栽到 ${parent ? sessionLabel(parent) : "Root"}`, "info", 3000);
    } catch (e) {
      this.endTransplant(false);
      this.setStatus((e as Error).message, "error", 6000);
      await this.loadScope("current");
    } finally {
      if (!this.disposed) this.requestRender();
    }
  }

  // ----- 输入分发 -----

  handleInput(data: string): void {
    // Never let a delayed initial load override an interaction already in progress.
    this.initialSelectionPending = false;
    const kb = this.keybindings;
    if (this.mergingPaths || this.moving?.saving) return;
    if (this.confirmingPathMerge) {
      if (kb.matches(data, "tui.select.confirm")) void this.mergePaths(true);
      else if (kb.matches(data, "tui.select.cancel")) this.confirmingPathMerge = null;
      this.requestRender();
      return;
    }
    // 删除确认态：吞掉所有其他键
    if (this.confirmingDelete) {
      if (kb.matches(data, "tui.select.confirm")) {
        const target = this.confirmingDelete;
        this.confirmingDelete = null;
        void this.doDelete(target);
      } else if (kb.matches(data, "tui.select.cancel")) {
        this.confirmingDelete = null;
      }
      this.requestRender();
      return;
    }
    // 反向同步确认态：同上吞键
    if (this.confirmingReverseSync) {
      if (kb.matches(data, "tui.select.confirm")) {
        void this.doApplyReverseSync();
      } else if (kb.matches(data, "tui.select.cancel")) {
        this.confirmingReverseSync = null;
      }
      this.requestRender();
      return;
    }
    if (this.mode === "rename") {
      if (kb.matches(data, "tui.select.cancel")) {
        this.mode = "list";
        this.renameTarget = null;
        this.requestRender();
        return;
      }
      if (kb.matches(data, "tui.select.confirm")) {
        void this.doRename(this.renameInput.getValue());
        return;
      }
      if (this.renameInput.handleInput(data)) this.requestRender();
      return;
    }
    if (!this.moving && isCtrlLetter(data, "h")) {
      this.showHelp = !this.showHelp;
      this.requestRender();
      return;
    }
    if (kb.matches(data, "app.tree.foldOrUp")) {
      this.navigateTree(false);
    } else if (kb.matches(data, "app.tree.unfoldOrDown")) {
      this.navigateTree(true);
    } else if (kb.matches(data, "tui.select.up")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
    } else if (kb.matches(data, "tui.select.down")) {
      this.selectedIndex = Math.min(this.flat.length - 1, this.selectedIndex + 1);
    } else if (kb.matches(data, "tui.select.pageUp")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisible);
    } else if (kb.matches(data, "tui.select.pageDown")) {
      this.selectedIndex = Math.min(this.flat.length - 1, this.selectedIndex + this.maxVisible);
    } else if (kb.matches(data, "tui.select.confirm")) {
      const selected = this.flat[this.selectedIndex];
      if (selected && this.moving) {
        void this.applyTransplant(selected.session.path ? selected.session : null);
      } else if (selected) {
        this.setStatus(null);
        this.opts.onSelect(selected.session.path);
        return; // done() 后组件即销毁，不再渲染
      }
    } else if (kb.matches(data, "tui.select.cancel")) {
      this.setStatus(null);
      const previous = this.searchInput.getValue();
      if (this.moving) {
        this.endTransplant(false);
      } else if (previous) {
        this.searchInput.setValue("");
        this.searchChanged(previous);
      } else {
        this.opts.onCancel();
        return;
      }
    } else if (this.moving) {
      const previous = this.searchInput.getValue();
      if (this.searchInput.handleInput(data)) this.searchChanged(previous);
    } else if (this.opts.transplant && isCtrlLetter(data, "t")) {
      this.beginTransplant();
    } else if (kb.matches(data, "tui.input.tab")) {
      this.toggleScope();
      return;
    } else if (this.opts.renameSession && kb.matches(data, "app.session.rename")) {
      const selected = this.flat[this.selectedIndex];
      if (selected) {
        this.mode = "rename";
        this.renameTarget = selected.session;
        this.renameInput.setValue(selected.session.name ?? "");
      }
    } else if (this.opts.deleteSession && kb.matches(data, "app.session.delete")) {
      const selected = this.flat[this.selectedIndex];
      if (selected) {
        if (this.isCurrent(selected.session)) {
          this.setStatus("不能删除当前活跃 session", "error", 3000);
        } else {
          this.confirmingDelete = selected.session;
        }
      }
    } else if (this.opts.onNewChild && isCtrlLetter(data, "n")) {
      const selected = this.flat[this.selectedIndex];
      if (selected) {
        this.setStatus(null);
        this.opts.onNewChild(selected.session);
        return;
      }
    } else if (this.opts.copyToClipboard && isCtrlLetter(data, "y")) {
      void this.doCopySubtree();
      return; // doCopySubtree 自渲染
    } else if (this.opts.pathMerge && isAltLetter(data, "m")) {
      void this.mergePaths();
      return;
    } else if (this.opts.reverseSync && isCtrlLetter(data, "g")) {
      void this.doPrepareReverseSync();
      return;
    } else {
      const previous = this.searchInput.getValue();
      if (this.searchInput.handleInput(data)) this.searchChanged(previous);
    }
    this.requestRender();
  }

  // ----- 渲染 -----

  private border(width: number): string {
    return this.theme.fg("accent", "─".repeat(Math.max(1, width)));
  }

  private renderHeader(width: number): string[] {
    if (this.moving) {
      const { source, byPath } = this.moving;
      const parent = byPath.get(source.parentSessionPath ?? "");
      return [this.theme.bold(truncateToWidth(`Transplant · ${sessionLabel(source)} · 当前父级: ${parent ? sessionLabel(parent) : "Root"}`, width, "…"))];
    }
    const title = this.theme.bold(this.scope === "current" ? "garden Sessions (Current Folder)" : "garden Sessions (All)");
    let scopeText: string;
    if (this.loading[this.scope]) {
      const p = this.progress;
      scopeText = this.theme.fg("accent", `Loading ${p ? `${p.loaded}/${p.total}` : "..."}`);
    } else if (this.scope === "current") {
      scopeText = this.theme.fg("accent", "◉ Current Folder") + this.theme.fg("muted", " | ○ All");
    } else {
      scopeText = this.theme.fg("muted", "○ Current Folder | ") + this.theme.fg("accent", "◉ All");
    }
    const right = truncateToWidth(scopeText, width, "");
    const leftW = Math.max(0, width - visibleWidth(right) - 1);
    const left = truncateToWidth(title, leftW, "");
    const spacing = Math.max(0, width - visibleWidth(left) - visibleWidth(right));
    return [`${left}${" ".repeat(spacing)}${right}`];
  }

  private renderHint(width: number): string {
    if (this.confirmingDelete) {
      return this.theme.fg("error", truncateToWidth(`Delete session? Enter confirm · Esc cancel`, width, "…"));
    }
    if (this.confirmingReverseSync) {
      const p = this.confirmingReverseSync;
      const parts = [`${p.reparents} 换父`, `${p.deletes} 删除`, `${p.archives} 归档`];
      if (p.detached) parts.push(`${p.detached} 脱钩为根`);
      return this.theme.fg("error", truncateToWidth(`应用反向同步: ${parts.join(" · ")} — Enter 确认 · Esc 取消`, width, "…"));
    }
    if (this.queryError) {
      return this.theme.fg("error", truncateToWidth(`正则无效: ${this.queryError}`, width, "…"));
    }
    if (this.statusMessage) {
      const color = this.statusMessage.type === "error" ? "error" : "accent";
      return this.theme.fg(color, truncateToWidth(this.statusMessage.message, width, "…"));
    }
    if (this.moving) return this.theme.fg("muted", truncateToWidth("↑↓ 选择父节点 · Enter 移栽 · Esc 取消 · 输入搜索", width, "…"));
    const hints = [this.searchInput.getValue() ? "Esc 清除搜索并定位" : "Esc 关闭", 'Enter 切换 · Tab scope · re:<正则> · "精确短语"'];
    if (this.opts.transplant && this.scope === "current") hints.splice(1, 0, "Ctrl+T 移栽");
    if (this.opts.onNewChild) hints.push("Ctrl+N 新建子会话");
    if (this.opts.copyToClipboard) hints.push("Ctrl+Y 复制子树");
    if (this.opts.renameSession) hints.push("Ctrl+R 改名");
    if (this.opts.deleteSession) hints.push("Ctrl+D 删除");
    if (this.opts.reverseSync) hints.push("Ctrl+G 反向同步");
    return this.theme.fg("muted", truncateToWidth(hints.join(" · "), width, "…"));
  }

  private helpLines(width: number): string[] {
    const commands = [
      "↑/↓ 选择 · PageUp/PageDown 翻页 · Enter 切换",
      "Esc：有搜索时清除并回树定位；无搜索时关闭",
      "修改非空查询选第一条；清空定位当前结果（无结果则回搜索前选择）",
      "Ctrl+← 折叠 / 到父节点 · Ctrl+→ 展开 / 到首个子节点（仅空搜索）",
      'Tab 切换 Current/All · 输入搜索 · re:<正则> · "精确短语"',
      "搜索编辑：←/→ · Home/End · Backspace/Delete · Ctrl+A/E/U/K/W",
    ];
    if (this.opts.transplant) commands.push("Ctrl+T Transplant 移栽子树（仅 Current；选父节点或 Root）");
    if (this.opts.onNewChild) commands.push("Ctrl+N 新建子会话");
    if (this.opts.copyToClipboard) commands.push("Ctrl+Y 复制子树");
    if (this.opts.renameSession) commands.push("Ctrl+R 改名（Enter 保存 / Esc 取消）");
    if (this.opts.deleteSession) commands.push("Ctrl+D 删除（Enter 确认 / Esc 取消）");
    if (this.opts.reverseSync) commands.push("Ctrl+G 反向同步 index.md（仅 Current）");
    if (this.opts.pathMerge) commands.push("Alt+M 合并当前目录别名（仅 Current；Enter 确认 / Esc 取消）");
    commands.push("Ctrl+H 展开 / 收起全部操作说明");
    // Wrap rather than truncate: even narrow terminals must expose every command.
    const lines: string[] = [];
    for (const command of commands) {
      let line = "";
      for (const char of command) {
        if (line && visibleWidth(line + char) > Math.max(2, width)) { lines.push(line); line = ""; }
        line += char;
      }
      if (line) lines.push(line);
    }
    return lines.map((line) => this.theme.fg("muted", line));
  }

  private renderRow(width: number, node: VisibleFlatNode, isSelected: boolean): string {
    const s = node.session;
    const isConfirming = this.confirmingDelete?.path === s.path;
    const isCurrent = this.isCurrent(s);
    const prefix = treePrefix(node);
    if (this.moving && !s.path) return truncateToWidth((isSelected ? "› " : "  ") + s.name, width, "…");
    let displayText = sessionLabel(s);
    if (this.moving && this.searchInput.getValue().trim()) {
      const seen = new Set([s.path]);
      let ancestor = s.parentSessionPath;
      while (ancestor && !seen.has(ancestor)) {
        seen.add(ancestor);
        const parent = this.moving.byPath.get(ancestor);
        if (!parent) break;
        displayText += ` ‹ ${sessionLabel(parent)}`;
        ancestor = parent.parentSessionPath;
      }
    }
    let rightPart = `${s.messageCount} ${formatAge(s.modified)}`;
    if (this.scope === "all" && s.cwd) rightPart = `${shortenPath(s.cwd)} ${rightPart}`;
    const cursor = isSelected ? this.theme.fg("accent", "› ") : "  ";
    const foldSuffix = node.collapsed ? ` ◂ (+${node.descendantCount})` : "";
    const availableForMsg = Math.max(0, width - 2 - visibleWidth(prefix) - visibleWidth(rightPart) - visibleWidth(foldSuffix) - 2);
    const truncatedMsg = truncateToWidth(displayText, availableForMsg, "…");
    let msgColor: string | null = null;
    if (isConfirming) msgColor = "error";
    else if (isCurrent) msgColor = "accent";
    else if (s.name) msgColor = "warning";
    let styledMsg = msgColor ? this.theme.fg(msgColor, truncatedMsg) : truncatedMsg;
    if (isSelected) styledMsg = this.theme.bold(styledMsg);
    const leftPart = cursor + this.theme.fg("dim", prefix) + styledMsg + this.theme.fg("dim", foldSuffix);
    const spacing = Math.max(1, width - visibleWidth(leftPart) - visibleWidth(rightPart));
    const styledRight = this.theme.fg(isConfirming ? "error" : "dim", rightPart);
    let line = leftPart + " ".repeat(spacing) + styledRight;
    if (isSelected) line = this.theme.bg("selectedBg", line);
    return truncateToWidth(line, width, "");
  }

  private renderEmpty(width: number): string {
    let msg: string;
    const items = this.items[this.scope];
    if (this.loading[this.scope]) {
      msg = "  加载中…";
    } else if (!items || items.length === 0) {
      msg =
        this.scope === "current"
          ? "  当前目录无 garden 产物。先跑 /gardener-output all 回填；或 Tab 查看全部。"
          : "  无 garden 产物。先跑 /gardener-output all 回填。";
    } else {
      msg = "  无匹配结果";
    }
    return this.theme.fg("muted", truncateToWidth(msg, width, "…"));
  }

  private renderRename(width: number): string[] {
    const lines: string[] = [];
    lines.push(this.theme.bold("Rename Session"));
    lines.push("");
    lines.push(this.renameInput.render(width, "❯ ", this.focused));
    lines.push("");
    lines.push(this.theme.fg("muted", truncateToWidth("Enter 保存 · Esc 取消", width, "…")));
    return lines;
  }

  render(width: number): string[] {
    width = Math.max(0, Math.floor(width));
    return this.renderLines(width).map((line) => truncateToWidth(line, width, ""));
  }

  private renderLines(width: number): string[] {
    const lines: string[] = [];
    lines.push(this.border(width));
    lines.push(...this.renderHeader(width));
    if (this.confirmingPathMerge) {
      for (const line of this.confirmingPathMerge) {
        lines.push(truncateToWidth(line, width, "…"));
      }
      lines.push(truncateToWidth("Enter 确认合并 · Esc 取消", width, "…"));
      lines.push(this.border(width));
      return lines;
    }
    if (this.mode === "rename") {
      lines.push(...this.renderRename(width));
      lines.push(this.border(width));
      return lines;
    }
    lines.push(this.searchInput.render(width, this.theme.fg("accent", "❯ "), this.focused));
    lines.push("");
    if (this.flat.length === 0) {
      lines.push(this.renderEmpty(width));
    } else {
      const helpHeight = this.showHelp ? this.helpLines(width).length : 0;
      const visible = Math.max(1, this.maxVisible - helpHeight);
      const startIndex = Math.max(
        0,
        Math.min(this.selectedIndex - Math.floor(visible / 2), this.flat.length - visible),
      );
      const endIndex = Math.min(startIndex + visible, this.flat.length);
      for (let i = startIndex; i < endIndex; i++) {
        lines.push(this.renderRow(width, this.flat[i], i === this.selectedIndex));
      }
      if (startIndex > 0 || endIndex < this.flat.length) {
        lines.push(this.theme.fg("muted", `  (${this.selectedIndex + 1}/${this.flat.length})`));
      }
    }
    if (this.showHelp) {
      if (this.statusMessage || this.confirmingDelete || this.confirmingReverseSync || this.queryError) lines.push(this.renderHint(width));
      lines.push(...this.helpLines(width));
    } else lines.push(this.renderHint(width));
    lines.push(this.border(width));
    return lines;
  }
}
