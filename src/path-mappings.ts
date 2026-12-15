import { readFileSync } from "node:fs";
import path from "node:path";

interface Mapping { root: string; name: string }

// cwd can belong to another OS or machine. Never resolve it against the host filesystem.
function normalize(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^([a-z]):\//, (_, drive) => `${drive.toUpperCase()}:/`).replace(/\/$/, "");
}

export function readPathMappings(sessionsRoot: string): Mapping[] {
  const file = path.join(path.dirname(sessionsRoot), "settings.json");
  let settings;
  try { settings = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  const raw = settings?.garden?.pathMappings;
  if (raw === undefined) return [];
  const invalid = (detail: string) => new Error(`${file}: garden.pathMappings ${detail}`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("应为对象");
  const roots = new Map<string, string>();
  for (const [name, values] of Object.entries(raw)) {
    if (!name.trim() || /[\\/:*?"<>|\x00-\x1f]/.test(name) || /^\.{1,2}$/.test(name) || !Array.isArray(values) || !values.length) {
      throw invalid(`无效分组: ${name}`);
    }
    for (const value of values) {
      if (typeof value !== "string" || !/^(?:[a-z]:)?[/\\]/i.test(value) || value.split(/[/\\]/).some(s => s === "." || s === "..")) {
        throw invalid(`${name} 需要绝对路径: ${value}`);
      }
      const root = normalize(value);
      if (roots.has(root) && roots.get(root) !== name) throw invalid(`重复根目录: ${value}`);
      roots.set(root, name);
    }
  }
  return Array.from(roots, ([root, name]) => ({ root, name })).sort((a, b) => b.root.length - a.root.length);
}

export function mappedProject(cwd: string | undefined, mappings: Mapping[]): string | undefined {
  if (!cwd || !mappings.length) return;
  const p = normalize(cwd);
  const match = mappings.find(({ root }) => p === root || p.startsWith(root + "/"));
  if (!match) return;
  const suffix = p.slice(match.root.length);
  if (suffix.split("/").some(s => s === "." || s === "..")) throw new Error(`无效 cwd: ${cwd}`);
  return match.name + suffix;
}

export function gardenSub(project: string | undefined, physical: string): string {
  return project ? `--${project.replace(/[/\\:]/g, "-")}--` : physical;
}
