import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renameSession, sessionTitle } from '../src/metadata.ts';
import { createGardenSweep } from '../src/garden-sync.ts';
import { listProjectSessions } from '../src/session-list.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'garden-meta-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'sessions', '--demo--', 'session.jsonl');
  mkdirSync(path.dirname(file), { recursive: true });
  const md = path.join(root, 'garden', '--demo--');
  const add = (entry: object) => appendFileSync(file, JSON.stringify(entry) + '\n');
  add({ type: 'session', version: 3, id: 'demo', cwd: '/demo', timestamp: '2026-10-01T00:00:00Z' });
  add({ type: 'message', id: 'first', parentId: null, timestamp: '2026-10-01T00:01:00Z', message: { role: 'user', content: 'hello' } });
  return { root, file, md, add };
}

test('stale exports: reverse scan handles long lines, split UTF-8, explicit clears and partial trailing records', t => {
  const { file, add } = fixture(t);
  const title = () => sessionTitle(file, statSync(file), { name: 'old', mtimeMs: 0 }, () => 'hello');
  add({ type: 'session_info', name: '新标题' });
  for (const size of [65500, 65535, 200000]) {
    add({ type: 'custom', text: 'x'.repeat(size) });
    assert.deepEqual(title(), { title: '新标题', isNamed: true });
  }
  add({ type: 'session_info', name: '' });
  appendFileSync(file, '{"type":"session_info","name":"unfinished');
  assert.deepEqual(title(), { title: 'hello', isNamed: false });
});

test('offline rename keeps the leaf and refreshes Garden; an uncertain RPC error never appends twice', async t => {
  const { file, md, add } = fixture(t);
  add({ type: 'custom', id: 'large', data: 'x'.repeat(90000) });
  const result = await renameSession(file, '  project\nname  ');
  assert.equal(result.warning, undefined);
  const line = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
  assert.equal(line.parentId, 'large');
  assert.equal(line.name, 'project name');
  assert.equal((await listProjectSessions(md))[0].name, 'project name');
  await assert.rejects(renameSession(file, 'rpc', async name => {
    add({ type: 'session_info', name });
    throw new Error('timeout');
  }), /timeout/);
  assert.equal(readFileSync(file, 'utf8').match(/"session_info"/g)?.length, 2);
  const live = await renameSession(file, 'live', name => add({ type: 'session_info', name }));
  assert.equal(live.warning, undefined);
  assert.equal((await listProjectSessions(md))[0].name, 'live');
});

test('sweep exports missing or changed sessions only and skips archived sessions', async t => {
  const { root, file, md, add } = fixture(t);
  const archived = path.join(path.dirname(file), '1_archived');
  mkdirSync(archived);
  writeFileSync(path.join(archived, 'ignored.jsonl'), 'broken');
  const sweep = createGardenSweep(root);
  assert.deepEqual(sweep(), { updated: 1, failed: 0 });
  const times = () => readdirSync(md).map(f => statSync(path.join(md, f)).mtimeMs);
  const first = times();
  assert.deepEqual(sweep(), { updated: 0, failed: 0 });
  assert.deepEqual(times(), first);
  add({ type: 'session_info', name: 'external' });
  assert.deepEqual(sweep(), { updated: 1, failed: 0 });
  assert.equal((await listProjectSessions(md))[0].name, 'external');
  assert.deepEqual(sweep(), { updated: 0, failed: 0 });
});
