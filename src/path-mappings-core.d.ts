export const VPATH_PREFIX = "vpath://";

export interface Mapping {
  root: string;
  name: string;
}

export interface CanonicalizedPath {
  path: string;
  kind: "relative" | "vpath" | "absolute";
}

export function normalizePath(value: string): string;
export function parseVpath(input: string): string | undefined;
export function isAbsoluteCrossOs(p: string): boolean;
export function readPathMappings(sessionsRoot: string): Mapping[];
export function mappedProject(cwd: string | undefined, mappings: Mapping[]): string | undefined;
export function gardenSub(project: string | undefined, physical: string): string;
export function resolveLocalPath(
  virtualPath: string,
  mappings: Mapping[],
  existsFn?: (candidate: string) => boolean
): string | undefined;
export function canonicalizePath(
  inputPath: string,
  workspaceRoots?: string[],
  mappings?: Mapping[]
): CanonicalizedPath;
export function resolvePathWithFallback(
  storedPath: string,
  workspaceRoots?: string[],
  mappings?: Mapping[],
  existsFn?: (candidate: string) => boolean
): string | undefined;
