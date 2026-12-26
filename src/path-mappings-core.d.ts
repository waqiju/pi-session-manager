export interface Mapping {
  root: string;
  name: string;
}

export function normalizePath(value: string): string;
export function readPathMappings(sessionsRoot: string): Mapping[];
export function mappedProject(cwd: string | undefined, mappings: Mapping[]): string | undefined;
export function gardenSub(project: string | undefined, physical: string): string;
export function resolveLocalPath(
  virtualPath: string,
  mappings: Mapping[],
  existsFn?: (candidate: string) => boolean
): string | undefined;
