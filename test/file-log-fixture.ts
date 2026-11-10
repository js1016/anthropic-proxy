import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createFileLogger } from "../src/file-logger.js";

export async function createLogRoot(t: TestContext): Promise<string> {
  const temporary = await mkdtemp(join(tmpdir(), "anthropic-proxy-logs-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  return join(temporary, "logs");
}

export async function createTestFileLogger(t: TestContext) {
  const rootDirectory = await createLogRoot(t);
  const logger = await createFileLogger(true, { rootDirectory, onError: () => {} });
  assert.ok(logger);
  return logger;
}
