import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const VPATH_PREFIX = "vpath://";

// cwd can belong to another OS or machine. Never resolve it against the host filesystem.
export function normalizePath(value) {
  return value
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^([a-z]):\//, (_, drive) => `${drive.toUpperCase()}:/`)
    .replace(/\/$/, "");
}

export function parseVpath(input) {
  if (typeof input !== "string" || !input.startsWith(VPATH_PREFIX)) return undefined;
  const rest = input.slice(VPATH_PREFIX.length).replace(/^\/+/, "");
  if (!rest || rest.split("/").some((s) => s === "." || s === "..")) return undefined;
  return rest;
}

export function isAbsoluteCrossOs(p) {
  return typeof p === "string" && /^(?:[a-zA-Z]:[/\\]|\/)/.test(p);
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

export function canonicalizePath(inputPath, workspaceRoots = [], mappings = []) {
  const normInput = normalizePath(inputPath);
  const multiRoot = workspaceRoots.length > 1;
  // Priority 1: relative to workspace_roots
  for (const root of workspaceRoots) {
    const normRoot = normalizePath(root);
    if (normInput === normRoot || normInput.startsWith(normRoot + "/")) {
      const rel = normInput.slice(normRoot.length).replace(/^\/+/, "");
      const rootPrefix = path.basename(normRoot);
      const relPath = multiRoot ? `${rootPrefix}/${rel}` : rel;
      return { path: relPath, kind: "relative" };
    }
  }
  // Priority 2: vpath:// via pathMappings
  const virtual = mappedProject(normInput, mappings);
  if (virtual) {
    return { path: `${VPATH_PREFIX}${virtual}`, kind: "vpath" };
  }
  // Priority 3: absolute path fallback
  return { path: normInput, kind: "absolute" };
}

export function resolvePathWithFallback(storedPath, workspaceRoots = [], mappings = [], existsFn = existsSync) {
  if (!storedPath) return undefined;
  // Case 1: explicit vpath://
  const virtual = parseVpath(storedPath);
  if (virtual) {
    return resolveLocalPath(virtual, mappings, existsFn);
  }
  // Case 2: relative path under workspace_roots
  if (!isAbsoluteCrossOs(storedPath)) {
    const rel = storedPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (workspaceRoots.length === 1) {
      return path.resolve(workspaceRoots[0], rel);
    }
    if (workspaceRoots.length > 1) {
      const slashIdx = rel.indexOf("/");
      if (slashIdx > 0) {
        const prefix = rel.slice(0, slashIdx);
        const rest = rel.slice(slashIdx + 1);
        for (const root of workspaceRoots) {
          if (path.basename(root) === prefix) {
            return path.resolve(root, rest);
          }
        }
      }
      for (const root of workspaceRoots) {
        const candidate = path.resolve(root, rel);
        if (existsFn(candidate)) return candidate;
      }
      return path.resolve(workspaceRoots[0], rel);
    }
    return undefined;
  }
  // Case 3: absolute path (direct check, then self-heal via pathMappings)
  if (existsFn(storedPath)) {
    return storedPath;
  }
  const healedVirtual = mappedProject(storedPath, mappings);
  if (healedVirtual) {
    return resolveLocalPath(healedVirtual, mappings, existsFn);
  }
  return undefined;
}
