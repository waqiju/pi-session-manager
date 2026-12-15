import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface OpenMapping {
  host?: string;
  client: string | string[];
  from: string;
  to: string;
}

const controls = /[\x00-\x1f\x7f-\x9f]/g;
const drive = /^[a-z]:[\\/]/i;

// Client paths need not exist on this host. Only support absolute local paths, not UNC URLs.
function absolute(value: unknown): value is string {
  return typeof value === "string" && (drive.test(value) || /^\/(?!\/)/.test(value)) &&
    !/[\x00-\x1f\x7f-\x9f]/.test(value) && !value.split(/[/\\]/).includes("..");
}

export function readOpenMappings(settingsFile: string): OpenMapping[] {
  let rules;
  try { rules = JSON.parse(readFileSync(settingsFile, "utf8"))?.openMappings; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${settingsFile}: ${(e as Error).message}`);
  }
  if (rules === undefined) return [];
  if (!Array.isArray(rules)) throw new Error(`${settingsFile}: openMappings 应为数组`);
  const name = (s: unknown) => typeof s === "string" && s.trim().length > 0;
  for (const [i, rule] of rules.entries()) {
    const clients = Array.isArray(rule?.client) ? rule.client : [rule?.client];
    if (!clients.length || !clients.every(name) || (rule.host !== undefined && !name(rule.host)) ||
        !absolute(rule.from) || !absolute(rule.to)) {
      throw new Error(`${settingsFile}: openMappings[${i}] 需要 client、绝对路径 from/to 和可选 host`);
    }
  }
  return rules;
}

/** Client names in priority order. Longest directory prefix wins; ties keep config order. */
export function mapOpenPath(file: string, rules: OpenMapping[], host: string, clients: string[]): string | undefined {
  if (!absolute(file)) return;
  const source = drive.test(file) ? path.win32 : path.posix;
  for (const client of clients) {
    let best = -1;
    let target;
    for (const rule of rules) {
      if (rule.host && rule.host !== host) continue;
      if (Array.isArray(rule.client) ? !rule.client.includes(client) : rule.client !== client) continue;
      if (drive.test(file) !== drive.test(rule.from)) continue;
      const root = source.normalize(rule.from).replace(/[/\\]$/, "");
      const rest = source.relative(rule.from, file);
      if (root.length <= best || rest === ".." || rest.startsWith(`..${source.sep}`) || source.isAbsolute(rest)) continue;
      const dest = drive.test(rule.to) ? path.win32 : path.posix;
      if (source === path.posix && dest === path.win32 && rest.includes("\\")) continue;
      target = dest.join(rule.to, ...rest.split(source.sep));
      best = root.length;
    }
    if (target) return target;
  }
}

/** Undefined means local. Never launch the server's opener for an unmapped SSH client. */
export function sshOpenMessage(file: string, settingsFile: string, env: NodeJS.ProcessEnv = process.env) {
  const ssh = env.SSH_CONNECTION?.trim() || env.SSH_CLIENT?.trim();
  if (!ssh) return;
  const ip = ssh.split(/\s+/)[0];
  const alias = env.PI_CLIENT_MACHINE?.trim();
  const clients = alias ? [alias, ip] : [ip];
  const target = mapOpenPath(file, readOpenMappings(settingsFile), hostname(), clients);
  if (!target) {
    const identity = clients.join(" / ").replace(controls, "");
    return { mapped: false, text: `未匹配 openMappings (${identity})\n${file.replace(controls, "")}` };
  }
  const url = pathToFileURL(target, { windows: drive.test(target) }).href;
  const label = (drive.test(target) ? path.win32 : path.posix).basename(target) || target;
  return { mapped: true, text: `\x1b]8;;${url}\x1b\\${label}\x1b]8;;\x1b\\` };
}
