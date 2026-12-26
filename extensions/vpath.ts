import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isAbsoluteCrossOs,
  mappedProject,
  parseVpath,
  readPathMappings,
  resolveLocalPath,
} from "../src/path-mappings.ts";

const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "find"]);
const PATH_KEYS = ["path", "file_path", "directory"];

export function rewritePathArg(value: string, mappings: ReturnType<typeof readPathMappings>, existsFn = existsSync): string | undefined {
  const virtual = parseVpath(value);
  if (virtual) {
    return resolveLocalPath(virtual, mappings, existsFn);
  }
  if (isAbsoluteCrossOs(value) && !existsFn(value)) {
    const healed = mappedProject(value, mappings);
    if (healed) {
      return resolveLocalPath(healed, mappings, existsFn);
    }
  }
  return undefined;
}

export default function vpathExtension(pi: any) {
  const agentDir = process.env.PI_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const sessionsRoot = path.join(agentDir, "sessions");

  pi.on("message_end", (event: any) => {
    const message = event?.message;
    if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return;

    let mappings;
    try {
      mappings = readPathMappings(sessionsRoot);
    } catch {
      return;
    }
    if (!mappings.length) return;

    let changed = false;
    const content = message.content.map((block: any) => {
      if (!block || block.type !== "toolCall" || !PATH_TOOLS.has(block.name)) return block;
      const args = block.arguments;
      if (!args || typeof args !== "object") return block;

      let nextArgs: Record<string, any> | null = null;
      for (const key of PATH_KEYS) {
        const val = args[key];
        if (typeof val !== "string" || !val) continue;
        const resolved = rewritePathArg(val, mappings);
        if (resolved && resolved !== val) {
          if (!nextArgs) nextArgs = { ...args };
          nextArgs[key] = resolved;
          changed = true;
        }
      }
      return nextArgs ? { ...block, arguments: nextArgs } : block;
    });

    if (!changed) return;
    return { message: { ...message, content } };
  });
}
