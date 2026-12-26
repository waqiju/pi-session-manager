import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const READ_JSON_BACKOFF_MS = [25, 50, 100];

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isRetryableReadError(error: any): boolean {
  return (
    error?.code === "ENOENT" ||
    error?.code === "EBUSY" ||
    error?.code === "EACCES" ||
    error?.code === "EPERM" ||
    error instanceof SyntaxError
  );
}

export function readJson(file: string, fallback?: any): any {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error: any) {
      if (error.code === "ENOENT" && fallback !== undefined) return fallback;
      if (attempt < READ_JSON_BACKOFF_MS.length && isRetryableReadError(error)) {
        sleepSync(READ_JSON_BACKOFF_MS[attempt]);
        continue;
      }
      throw new Error(`Cannot read JSON: ${file}: ${error.message}`, { cause: error });
    }
  }
}

export function atomicWrite(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, file);
}

export function writeJson(file: string, value: unknown): void {
  atomicWrite(file, JSON.stringify(value, null, 2) + "\n");
}

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const now = () => new Date().toISOString();
