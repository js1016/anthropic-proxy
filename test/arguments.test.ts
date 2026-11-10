import assert from "node:assert/strict";
import { test } from "node:test";
import { readArguments } from "../src/arguments.js";

test("只有显式 --log 才开启文件日志", () => {
  assert.deepEqual(readArguments([]), { writeLogs: false });
  assert.deepEqual(readArguments(["--log"]), { writeLogs: true });
});

test("拒绝拼错的开关和值参数，不把用户输入回显到错误中", () => {
  for (const args of [["--logs"], ["--log=false"], ["private-input"]]) {
    assert.throws(() => readArguments(args), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /npm run dev -- --log/);
      assert.doesNotMatch(error.message, /private-input/);
      return true;
    });
  }
});
