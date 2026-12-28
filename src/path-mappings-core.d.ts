import type { Mapping } from '@waqiju/vpath';
export * from '@waqiju/vpath';
export function readPathMappings(sessionsRoot: string): Mapping[];
export function gardenSub(project: string | undefined, physical: string): string;
