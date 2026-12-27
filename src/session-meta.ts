import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, statSync, type Stats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { avoidForeignBase, DEFAULT_LEVELS, parseLevels, pathsForFile, prepareGroup, processFile, type LevelName } from './cli.ts';
import { parseSessionText } from './parser.ts';
import { parseGardenFrontmatter, extractFirstUserMessage, stripFrontmatter, FRONTMATTER_READ_BYTES } from './session-list.ts';

/** Same frontmatter and first-message semantics as the /garden selector. */
export function readGardenHead(file: string) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(FRONTMATTER_READ_BYTES);
    const text = buf.toString('utf8', 0, readSync(fd, buf)).replace(/\r\n/g, '\n');
    const meta = parseGardenFrontmatter(text);
    return { ...meta, sourceBase: meta.source && path.win32.basename(meta.source),
      firstMessage: extractFirstUserMessage(stripFrontmatter(text)) };
  } finally { closeSync(fd); }
}

export function gardenPathsFor(file: string) {
  if (!file.endsWith('.jsonl') || path.basename(path.dirname(path.dirname(file))) !== 'sessions') return null;
  return pathsForFile(file);
}

export function convertSessionFile(file: string, levels: readonly LevelName[] = DEFAULT_LEVELS, force = false) {
  const dest = gardenPathsFor(file);
  if (!dest || !existsSync(file)) return null;
  const dir = path.join(dest.outRoot, dest.sub);
  const [one] = prepareGroup([{ src: file, sub: dest.sub }], () => {});
  if (!one?.parsed.header?.id) return null;
  // A single-session plan starts at 001; never overwrite a sibling with the same slug.
  const base = avoidForeignBase(dir, one.base, one.id);
  return { ...processFile({ ...one, base, srcMtime: force ? Infinity : one.srcMtime }, dir, levels), base };
}

export function fileVersion(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

const names = new Map<string, { version: string; name?: string }>();

// Scan backwards only on a cold/stale export. Don't parse messages (including images).
function latestName(file: string, size: number): string | undefined {
  const fd = openSync(file, 'r');
  try {
    const block = Buffer.allocUnsafe(65536);
    const suffix: Buffer[] = [];
    while (size) {
      const n = Math.min(block.length, size);
      size -= n;
      if (readSync(fd, block, 0, n, size) !== n) throw new Error('会话读取期间发生变更');
      const bytes = block.subarray(0, n);
      let end = n;
      while (end > 0) {
        const start = bytes.lastIndexOf(10, end - 1) + 1;
        const part = bytes.subarray(start, end);
        if (!start && size) {
          // Keep chunks, not repeated copies of a multi-MB single line.
          suffix.push(Buffer.from(part));
          break;
        }
        if (suffix.length || part.includes('"session_info"')) {
          const line = suffix.length ? Buffer.concat([part, ...suffix.reverse()]) : part;
          suffix.length = 0;
          if (line.includes('"session_info"')) {
            try {
              const entry = JSON.parse(line.toString('utf8'));
              if (entry?.type === 'session_info') return entry.name?.trim() || undefined;
            } catch { /* incomplete trailing entry */ }
          }
        }
        end = start - 1;
      }
    }
    return undefined;
  } finally { closeSync(fd); }
}

/** An empty session_info clears the name. Never resurrect it from an older MD. */
export function sessionTitle(file: string, stat: Stats, md: { mtimeMs: number; name?: string } | undefined,
  firstMessage: () => string | undefined) {
  let name: string | undefined;
  if (md && md.mtimeMs >= stat.mtimeMs) name = md.name;
  else {
    const version = fileVersion(stat);
    let cached = names.get(file);
    if (cached?.version !== version) {
      cached = { version, name: latestName(file, stat.size) };
      names.set(file, cached);
    }
    name = cached.name;
  }
  const clean = (s?: string) => (s || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  const title = clean(name);
  if (title) return { title: title.slice(0, 120), isNamed: true };
  const first = clean(firstMessage());
  return { title: first && first !== '(no messages)' ? first.slice(0, 64) : 'untitled', isNamed: false };
}

// Offline writer for hosts without a Pi SDK. Use the last entry (not the header
// or a fixed-size tail), and refuse to append to incomplete or changing JSONL.
function appendName(file: string, name: string) {
  const before = statSync(file);
  const raw = readFileSync(file, 'utf8');
  const parsed = parseSessionText(raw);
  if (!parsed.header?.id) throw new Error('会话文件头无效');
  JSON.parse(raw.trimEnd().split('\n').at(-1)!);
  const parentId = parsed.entries.findLast(e => e.id)?.id ?? null;
  const entry = { type: 'session_info', id: randomBytes(4).toString('hex'), parentId, timestamp: new Date().toISOString(), name };
  if (fileVersion(statSync(file)) !== fileVersion(before)) throw new Error('会话正在写入，请重试');
  appendFileSync(file, (raw.endsWith('\n') ? '' : '\n') + JSON.stringify(entry) + '\n');
}

/** A live Pi writer owns the mutation. Never append again after an ambiguous RPC failure. */
export async function renameSession(file: string, value: string, write?: (name: string) => void | Promise<void>,
  levels: readonly LevelName[] = parseLevels(process.env.PI_GARDEN_LEVELS) ?? DEFAULT_LEVELS) {
  const name = value.replace(/[\r\n]+/g, ' ').trim();
  if (write) await write(name);
  else appendName(file, name);
  names.delete(file);
  try {
    const result = convertSessionFile(file, levels, true);
    if (!result) throw new Error('无法生成会话导出');
    return { name, base: result.base };
  } catch (err) {
    return { name, warning: `标题已写入，Garden 刷新失败：${(err as Error).message}` };
  }
}
