import assert from "node:assert/strict";
import { test } from "node:test";
import { describeError, errorSummary, redactDiagnostic } from "../src/error-diagnostics.js";

test("保留 fetch 的底层原因和多个连接尝试，但不输出令牌、URL 凭据或终端控制字符", () => {
  const timeout = Object.assign(new Error("connect timeout at https://user:password@example.invalid/?access_token=hidden"), {
    code: "UND_ERR_CONNECT_TIMEOUT",
  });
  const reset = Object.assign(new Error("Bearer hidden-token\napi_key=local-secret\u001b[31m"), { code: "ECONNRESET" });
  const error = new TypeError("fetch failed", { cause: new AggregateError([timeout, reset], "connection attempts failed") });
  const details = describeError(error, ["local-secret"]);
  const summary = errorSummary(details);
  assert.equal(details.name, "TypeError");
  assert.equal(details.cause?.name, "AggregateError");
  assert.equal(details.cause?.errors?.[0]?.code, "UND_ERR_CONNECT_TIMEOUT");
  assert.equal(details.cause?.errors?.[1]?.code, "ECONNRESET");
  assert.match(summary, /UND_ERR_CONNECT_TIMEOUT/);
  assert.match(summary, /ECONNRESET/);
  assert.doesNotMatch(JSON.stringify(details), /user:password|hidden-token|access_token=hidden|local-secret|\\u001b|\\n/);
});

test("循环错误链安全终止，并清理已知凭据和敏感键值", () => {
  const error = new Error('refresh_token="refresh-secret" client_secret=client-secret');
  Object.assign(error, { cause: error });
  const details = describeError(error);
  assert.equal(details.cause?.message, "错误链已截断");
  assert.doesNotMatch(errorSummary(details), /refresh-secret|client-secret/);
  assert.doesNotMatch(redactDiagnostic('{"apiKey":"private-key"}', ["private-key"]), /private-key/);
});
