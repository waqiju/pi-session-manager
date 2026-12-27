import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { DEFAULT_LEVELS, parseLevels } from './cli.ts';
import { convertSessionFile, fileVersion, readGardenHead } from './session-meta.ts';

// Do not call collectJobs()/prepareGroup() for unchanged sessions. The first pass
// indexes only MD headers, later passes reuse them until their file version changes.
function* files(root: string, suffix: string) {
  if (!existsSync(root)) return;
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('.') || dir.name === '1_archived') continue;
    const sub = path.join(root, dir.name);
    for (const entry of readdirSync(sub, { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith(suffix)) yield path.join(sub, entry.name);
    }
  }
}

function sourceOf(md: string) {
  const { source } = readGardenHead(md);
  return source && (source.includes('/') ? source : `${path.basename(path.dirname(md))}/${source}`);
}

export function createGardenSweep(agentDir: string) {
  const levels = parseLevels(process.env.PI_GARDEN_LEVELS) ?? DEFAULT_LEVELS;
  let headers = new Map<string, { version: string; source?: string }>();
  let versions = new Map<string, string>();
  return () => {
    const outputs = new Map<string, number>();
    const nextHeaders = new Map<string, { version: string; source?: string }>();
    const nextVersions = new Map<string, string>();
    let updated = 0, failed = 0;
    for (const md of files(path.join(agentDir, 'garden'), '.md')) {
      const level = levels.find(l => md.endsWith(`.${l}.md`));
      if (!level) continue;
      try {
        const stat = statSync(md);
        const version = fileVersion(stat);
        const old = headers.get(md);
        const header = old?.version === version ? old : { version, source: sourceOf(md) };
        nextHeaders.set(md, header);
        if (!header.source) continue;
        const key = `${header.source}.${level}`;
        outputs.set(key, Math.max(outputs.get(key) ?? 0, stat.mtimeMs));
      } catch { failed++; }
    }
    headers = nextHeaders;
    for (const file of files(path.join(agentDir, 'sessions'), '.jsonl')) {
      try {
        const stat = statSync(file);
        if (!stat.size) continue;
        const key = `${path.basename(path.dirname(file))}/${path.basename(file)}`;
        const version = fileVersion(stat);
        const previous = versions.get(file);
        const changed = previous !== undefined && previous !== version;
        const stale = levels.some(level => (outputs.get(`${key}.${level}`) ?? -1) < stat.mtimeMs);
        if (stale || changed) {
          const res = convertSessionFile(file, levels, changed && !stale);
          if (!res || fileVersion(statSync(file)) !== version) {
            nextVersions.set(file, 'retry');
            failed++;
            continue;
          }
          if (res.written.length) updated++;
        }
        nextVersions.set(file, version);
      } catch { nextVersions.set(file, 'retry'); failed++; }
    }
    versions = nextVersions;
    return { updated, failed };
  };
}

// One host-owned worker, not a full-directory poller in every Pi extension.
export function startGardenSync(agentDir: string, report: (result: { updated: number; failed: number }) => void) {
  if (process.env.PI_GARDEN === '0') return () => {};
  const worker = new Worker(new URL(import.meta.url), { workerData: { gardenSweep: agentDir } });
  worker.on('message', report);
  worker.on('error', err => console.error('[garden] sync worker stopped:', err));
  worker.unref();
  return () => worker.postMessage('stop');
}

if (parentPort && workerData?.gardenSweep) {
  const sweep = createGardenSweep(workerData.gardenSweep);
  const timer = setInterval(() => {
    try { parentPort!.postMessage(sweep()); }
    catch (err) { console.error('[garden] sync failed:', err); }
  }, 60_000);
  parentPort.once('message', () => clearInterval(timer));
}
