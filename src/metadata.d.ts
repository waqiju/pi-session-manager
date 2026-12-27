import type { Stats } from 'node:fs';
export function readGardenHead(file: string): {
  sessionId?: string; name?: string; source?: string; sourceBase?: string; parentSession?: string;
  firstMessage?: string; cwd?: string; started?: string; ended?: string; messageCount?: number;
};
export function sessionTitle(file: string, stat: Stats, md: { mtimeMs: number; name?: string } | undefined,
  firstMessage: () => string | undefined): { title: string; isNamed: boolean };
export function renameSession(file: string, name: string, write?: (name: string) => void | Promise<void>,
  levels?: readonly ('l0' | 'l1' | 'l2' | 'l3')[]): Promise<{ name: string; base?: string; warning?: string }>;
export function convertSessionFile(file: string, levels?: readonly ('l0' | 'l1' | 'l2' | 'l3')[], force?: boolean):
  { written: string[]; skipped: string[]; base: string } | null;
export function startGardenSync(agentDir: string, report: (result: { updated: number; failed: number }) => void): () => void;
