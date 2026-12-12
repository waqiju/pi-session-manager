import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import path from "node:path";
import { INDEX_FILE_NAME } from "./index-page.ts";
import { parseIndexRows, planReverseSync, rewriteSessionParent } from "./reverse-sync.ts";
import { pickHighestLevelFile } from "./open.ts";
import { listProjectSessions, parseGardenFrontmatter, type SessionListItem } from "./session-list.ts";
import { basenameAny } from "./session-tree.ts";

// Live export does not rebuild the index. A new session missing from an older
// index is normal; compare the rows it actually covers, including their count.
function checkIndex(dir: string, text: string, items: SessionListItem[]): void {
  const rows = parseIndexRows(text.replaceAll("\r\n", "\n"));
  // Renames and live re-numbering can leave an older export in the index.
  // Resolve that alias by session id, never by a fuzzy title match.
  const current = new Set(items.map(s => s.mdBase));
  for (const row of rows) {
    if (current.has(row.mdBase) || path.basename(row.mdBase) !== row.mdBase) continue;
    const file = pickHighestLevelFile(dir, row.mdBase);
    if (!file) continue;
    const id = parseGardenFrontmatter(readFileSync(file, "utf8")).sessionId;
    const item = items.find(s => s.id === id);
    if (item) row.mdBase = item.mdBase;
  }
  const count = text.match(/^> `(\d+) 条对话/m);
  const bases = new Set(rows.map(r => r.mdBase));
  const covered = items.filter(s => bases.has(s.mdBase));
  const paths = new Set(covered.map(s => s.path));
  const result = planReverseSync(rows, covered.map(s =>
    s.parentSessionPath && !paths.has(s.parentSessionPath) ? { ...s, parentSessionPath: undefined } : s));
  if (!result.ok || (count && Number(count[1]) !== rows.length)) {
    throw new Error("index.md 与会话不一致，请检查并保留编辑后运行 /gardener-output index");
  }
  const { reparents, deletes, archives } = result.plan;
  if (reparents.length || deletes.length || archives.length) {
    throw new Error("index.md 有未同步的结构修改，请先检查并用 Ctrl+G 反向同步");
  }
}

// Read only the header, not multi-MB transcripts, on the destination ancestry.
function diskParent(item: SessionListItem): string | undefined {
  const fd = openSync(item.path, "r");
  try {
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf);
    const line = buf.subarray(0, n).toString("utf8").split("\n", 1)[0];
    const header = JSON.parse(line);
    if (header.type !== "session" || header.id !== item.id) throw new Error("会话身份已变更，请刷新");
    return header.parentSession ? basenameAny(header.parentSession) : undefined;
  } finally {
    closeSync(fd);
  }
}

export async function transplantSession(sessionDir: string, gardenDir: string, source: SessionListItem,
  parent: SessionListItem | null, isIdle: () => boolean): Promise<string | null> {
  const items = await listProjectSessions(gardenDir, { fullText: false });
  const byName = new Map(items.map(s => [basenameAny(s.path), s]));
  const validate = (item: SessionListItem) => {
    if (path.dirname(item.path) !== sessionDir || !item.path.endsWith(".jsonl") ||
        byName.get(basenameAny(item.path))?.id !== item.id) throw new Error("仅支持当前项目内的有效会话");
    const actual = diskParent(item);
    if (actual !== (item.parentSessionPath && basenameAny(item.parentSessionPath))) {
      throw new Error("会话父级已变化，请先刷新导出");
    }
    return actual;
  };
  validate(source);
  const seen = new Set([source.id]);
  let target = parent;
  while (target) {
    if (seen.has(target.id)) throw new Error("不能移栽到自身或后代节点");
    seen.add(target.id);
    const key = validate(target);
    if (key && !byName.has(key)) throw new Error("目标祖先缺失，无法验证是否成环");
    target = key ? byName.get(key)! : null;
  }
  const file = path.join(gardenDir, INDEX_FILE_NAME);
  const index = existsSync(file) ? readFileSync(file, "utf8") : null;
  if (index !== null) checkIndex(gardenDir, index, items);
  if (!isIdle()) throw new Error("请等待 Pi 空闲后再移栽");
  const result = rewriteSessionParent(source.path, source.id, parent?.path ?? null);
  if (!result.ok) throw new Error(result.error);
  return index;
}
