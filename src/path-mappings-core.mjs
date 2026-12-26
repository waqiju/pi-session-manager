import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// cwd can belong to another OS or machine. Never resolve it against the host filesystem.
export function normalizePath(value) {
  return value
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^([a-z]):\//, (_, drive) => `${drive.toUpperCase()}:/`)
    .replace(/\/$/, "");
}

function validateVirtualName(name) {
  if (!name.trim() || name.startsWith("/") || name.endsWith("/") || /[\\:*?"<>|\x00-\x1f]/.test(name)) {
    return false;
  }
  const segments = name.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

export function readPathMappings(sessionsRoot) {
  const file = path.join(path.dirname(sessionsRoot), "settings.json");
  let settings;
  try {
    settings = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if (e && e.code === "ENOENT") return [];
    throw new Error(`${file}: ${e.message}`);
  }
  const raw = settings?.garden?.pathMappings;
  if (raw === undefined) return [];
  const invalid = (detail) => new Error(`${file}: garden.pathMappings ${detail}`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("应为对象");
  const roots = new Map();
  for (const [name, values] of Object.entries(raw)) {
    if (!validateVirtualName(name) || !Array.isArray(values) || !values.length) {
      throw invalid(`无效分组: ${name}`);
    }
    for (const value of values) {
      if (
        typeof value !== "string" ||
        !/^(?:[a-z]:)?[/\\]/i.test(value) ||
        value.split(/[/\\]/).some((s) => s === "." || s === "..")
      ) {
        throw invalid(`${name} 需要绝对路径: ${value}`);
      }
      const root = normalizePath(value);
      if (roots.has(root) && roots.get(root) !== name) throw invalid(`重复根目录: ${value}`);
      roots.set(root, name);
    }
  }
  return Array.from(roots, ([root, name]) => ({ root, name })).sort((a, b) => b.root.length - a.root.length);
}

export function mappedProject(cwd, mappings) {
  if (!cwd || !mappings.length) return undefined;
  const p = normalizePath(cwd);
  const match = mappings.find(({ root }) => p === root || p.startsWith(root + "/"));
  if (!match) return undefined;
  const suffix = p.slice(match.root.length);
  if (suffix.split("/").some((s) => s === "." || s === "..")) throw new Error(`无效 cwd: ${cwd}`);
  return match.name + suffix;
}

export function gardenSub(project, physical) {
  return project ? `--${project.replace(/[/\\:]/g, "-")}--` : physical;
}

export function resolveLocalPath(virtualPath, mappings, existsFn = existsSync) {
  if (!virtualPath || !mappings.length) return undefined;
  const norm = normalizePath(virtualPath).replace(/^\/+/, "");
  const sorted = [...mappings].sort((a, b) => b.name.length - a.name.length);
  for (const { root, name } of sorted) {
    if (norm === name || norm.startsWith(name + "/")) {
      const suffix = norm.slice(name.length);
      const candidate = root + suffix;
      if (existsFn(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}
