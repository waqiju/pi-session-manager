import { closeSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { rewriteSessionParent } from "./reverse-sync.ts";
import { gardenDirForSessionDir, listProjectSessions, type SessionListItem } from "./session-list.ts";
import { basenameAny } from "./session-tree.ts";

// Read only the header, not multi-MB transcripts, on the destination ancestry.
function diskParent(item: SessionListItem, gardenDir: string): string | undefined {
  const fd = openSync(item.path, "r");
  try {
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf);
    const line = buf.subarray(0, n).toString("utf8").split("\n", 1)[0];
    const header = JSON.parse(line);
    if (header.type !== "session" || header.id !== item.id) throw new Error("会话身份已变更，请刷新");
    if (gardenDirForSessionDir(path.dirname(item.path), header.cwd) !== gardenDir) throw new Error("仅支持当前项目内的有效会话");
    return header.parentSession ? basenameAny(header.parentSession) : undefined;
  } finally {
    closeSync(fd);
  }
}

export async function transplantSession(sessionDir: string, gardenDir: string, source: SessionListItem,
  parent: SessionListItem | null, isIdle: () => boolean): Promise<void> {
  const items = await listProjectSessions(gardenDir, { fullText: false });
  const byName = new Map(items.map(s => [basenameAny(s.path), s]));
  const validate = (item: SessionListItem) => {
    const listed = byName.get(basenameAny(item.path));
    if (path.dirname(path.dirname(item.path)) !== path.dirname(sessionDir) || !item.path.endsWith(".jsonl") ||
        listed?.id !== item.id || listed.path !== item.path) throw new Error("仅支持当前项目内的有效会话");
    const actual = diskParent(item, gardenDir);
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
  if (!isIdle()) throw new Error("请等待 Pi 空闲后再移栽");
  const result = rewriteSessionParent(source.path, source.id, parent?.path ?? null);
  if (!result.ok) throw new Error(result.error);
}
