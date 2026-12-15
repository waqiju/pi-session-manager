import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { mapOpenPath, readOpenMappings, sshOpenMessage } from "../src/open-mappings.ts";

const home = { from: "/Users/plato", to: "Q:/", client: ["192.0.2.5", "::1"] };

test("host/client filters, directory boundaries, longest prefix and deterministic ties", () => {
  const rules = [home, { ...home, from: "/Users/plato/docs/", to: "D:/Work" },
    { ...home, from: "/Users/plato/docs", to: "X:/" },
    { ...home, host: "another", from: "/Users/plato/docs/x", to: "Z:/" }];
  const map = (file: string) => mapOpenPath(file, rules, "server", ["::1"]);
  assert.equal(map("/Users/plato/docs/x/a"), "D:\\Work\\x\\a");
  assert.equal(map("/Users/plato/docs2"), "Q:\\docs2");
  assert.equal(map("/Users/plato2"), undefined);
  assert.equal(map("/Users/plato/../x"), undefined);
  assert.equal(map("/Users/plato/x\x1b]8;;"), undefined);
  assert.equal(mapOpenPath("/Users/plato/docs", rules, "server", ["unknown"]), undefined);
  assert.equal(mapOpenPath("c:\\Home\\A.md", [{ from: "C:/home", to: "/mnt/c", client: "mac" }], "pc", ["mac"]), "/mnt/c/A.md");
});

test("SSH identity: forwarded name first, IP fallback, SSH_CLIENT, encoded file URI, local bypass", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "open-mappings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = path.join(dir, "settings.json");
  const file = "/Users/plato/中 #%.md";
  assert.deepEqual(readOpenMappings(settings), []);
  writeFileSync(settings, JSON.stringify({ openMappings: [home, { host: hostname(), client: "mac", from: "/Users", to: "/Volumes/share" }] }));
  const env = { SSH_CONNECTION: "192.0.2.5 50123 192.0.2.6 22", SSH_CLIENT: "unknown 123 22" };
  const msg = (env: NodeJS.ProcessEnv) => sshOpenMessage(file, settings, env)?.text;
  const ipLink = "\x1b]8;;file:///Q:/%E4%B8%AD%20%23%25.md\x1b\\中 #%.md\x1b]8;;\x1b\\";
  assert.equal(msg(env), ipLink);
  assert.equal(msg({ SSH_CLIENT: "::1 4321 22" }), ipLink);
  assert.equal(msg({ ...env, PI_CLIENT_MACHINE: "missing" }), ipLink);
  assert.ok(msg({ ...env, PI_CLIENT_MACHINE: "mac" })?.includes("file:///Volumes/share/plato/"));
  assert.equal(msg({ PI_CLIENT_MACHINE: "mac" }), undefined);
  for (const openMappings of [{}, [null], [{ ...home, client: [] }], [{ ...home, to: "relative" }], [{ ...home, from: "/../" }]]) {
    writeFileSync(settings, JSON.stringify({ openMappings }));
    assert.throws(() => msg(env), /openMappings/);
  }
});
