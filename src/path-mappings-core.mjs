import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadMappings } from '@waqiju/vpath';

// Keep the existing PSM entry point for Garden and older Cortex clients.
export * from '@waqiju/vpath';

export function readPathMappings(sessionsRoot) {
  const file = path.join(path.dirname(sessionsRoot), 'settings.json');
  let legacy;
  try {
    legacy = JSON.parse(readFileSync(file, 'utf8'))?.garden?.pathMappings;
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`${file}: ${e.message}`);
  }
  return loadMappings(legacy);
}

export function gardenSub(project, physical) {
  return project ? `--${project.replace(/[/\\:]/g, '-')}--` : physical;
}
