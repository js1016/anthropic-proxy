import { stripVTControlCharacters } from "node:util";

export interface ErrorDetails {
  name: string;
  message: string;
  code?: string;
  cause?: ErrorDetails;
  errors?: ErrorDetails[];
}

export interface ProxyErrorRecord {
  statusCode: number | null;
  responseStarted: boolean;
  stage: "request" | "authentication" | "upstream-request" | "upstream-response";
  message: string;
  error: ErrorDetails;
}

export function redactDiagnostic(value: string, secrets: Iterable<string> = []): string {
  let result = value;
  for (const secret of secrets) {
    if (secret) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  return stripVTControlCharacters(result)
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
    .replace(/((?:access_token|refresh_token|client_secret|api[-_]?key|password|authorization)["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, "$1[REDACTED]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (address) => {
      try {
        const url = new URL(address);
        return `${url.origin}${url.pathname}${url.search ? "?[REDACTED]" : ""}`;
      } catch {
        return "[URL]";
      }
    })
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .slice(0, 2048);
}

export function describeError(error: unknown, secrets: Iterable<string> = []): ErrorDetails {
  const visited = new Set<object>();
  const read = (value: unknown, depth: number): ErrorDetails => {
    if (typeof value !== "object" || value === null) {
      return { name: "Error", message: redactDiagnostic(typeof value === "string" ? value : "未知异常", secrets) };
    }
    if (depth > 4 || visited.has(value)) {
      return { name: "Error", message: "错误链已截断" };
    }
    visited.add(value);
    const record = value as Record<string, unknown>;
    return {
      name: redactDiagnostic(typeof record.name === "string" ? record.name : "Error", secrets).slice(0, 100),
      message: redactDiagnostic(typeof record.message === "string" ? record.message : "未知异常", secrets),
      ...(typeof record.code === "string" ? { code: redactDiagnostic(record.code, secrets).slice(0, 100) } : {}),
      ...(record.cause !== undefined ? { cause: read(record.cause, depth + 1) } : {}),
      ...(Array.isArray(record.errors) ? { errors: record.errors.slice(0, 8).map((child) => read(child, depth + 1)) } : {}),
    };
  };
  return read(error, 0);
}

export function errorSummary(error: ErrorDetails): string {
  const parts: string[] = [];
  const append = (entry: ErrorDetails) => {
    parts.push(`${entry.name}${entry.code ? ` (${entry.code})` : ""}: ${entry.message}`);
    if (entry.cause) {
      append(entry.cause);
    }
    entry.errors?.forEach(append);
  };
  append(error);
  return parts.join(" ← ").slice(0, 600);
}

export function upstreamErrorReason(statusCode: number, statusText: string, body: string, secrets: Iterable<string>): string {
  let message = statusText;
  try {
    const data = JSON.parse(body) as { error?: { message?: unknown; code?: unknown }; message?: unknown };
    const reason = typeof data?.error === "string" ? data.error : data?.error?.message ?? data?.message ?? data?.error?.code;
    if (typeof reason === "string") {
      message = reason;
    }
  } catch {
    if (body.trim()) {
      message = body;
    }
  }
  return `上游 HTTP ${statusCode}${message ? `：${redactDiagnostic(message, secrets).slice(0, 400)}` : ""}`;
}
