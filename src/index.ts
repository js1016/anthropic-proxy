import { createAuthenticatedTokenProvider } from "./authentication.js";
import { readArguments } from "./arguments.js";
import { loadEnvironment, readConfig } from "./config.js";
import { consoleOutput } from "./console-output.js";
import { registerCopilotProvider } from "./copilot-provider.js";
import { createFileLogger } from "./file-logger.js";
import { createProxyServer } from "./server.js";
import { AzureAuthenticationError } from "./token-provider.js";

async function main(): Promise<void> {
  const startedAt = Date.now();
  const args = readArguments();
  loadEnvironment();
  const config = readConfig();
  const fileLogger = await createFileLogger(args.writeLogs, { startedAt, onError: consoleOutput.error });
  const copilot = await registerCopilotProvider(config);
  if (copilot.status === "missing-directory") {
    consoleOutput.log("[Copilot CLI] 未发现用户目录中的 .copilot，跳过自动配置。");
  } else if (copilot.status === "failed") {
    consoleOutput.error(`[Copilot CLI] ${copilot.message}`);
  }
  const tokenProvider = await createAuthenticatedTokenProvider(config, { log: consoleOutput.log });

  const server = createProxyServer(config, { tokenProvider, fileLogger });
  server.once("close", () => {
    tokenProvider.dispose();
    void fileLogger?.flush();
  });
  server.on("error", (error: NodeJS.ErrnoException) => {
    consoleOutput.error(error.code === "EADDRINUSE" ? "启动失败：端口已被占用，请修改 PORT。" : "本地服务发生错误，请检查监听地址和端口。");
    process.exitCode = 1;
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    tokenProvider.dispose();
    throw error;
  }

  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  const localUrl = `http://${host}:${config.port}`;
  const commands = copilot.status === "configured" ? copilot.commands : {};
  consoleOutput.startup({
    localUrl,
    logDirectory: fileLogger?.directory,
    copilotConfigPath: copilot.status === "configured" ? copilot.configPath : undefined,
    models: [
      {
        api: "anthropic",
        baseUrl: localUrl,
        deployment: config.defaultModel,
        upstream: `${config.foundryBaseUrl}/v1/messages`,
        command: commands.anthropic,
      },
      ...(config.openai ? [{
        api: "openai" as const,
        baseUrl: `${localUrl}/openai/v1`,
        deployment: config.openai.model,
        upstream: `${config.openai.baseUrl}/v1/responses`,
        command: commands.openai,
      }] : []),
    ],
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    consoleOutput.log("正在停止本地服务……");
    tokenProvider.dispose();
    const forceClose = setTimeout(() => server.closeAllConnections(), 5_000);
    forceClose.unref();
    server.close(() => {
      clearTimeout(forceClose);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  if (error instanceof AzureAuthenticationError) {
    consoleOutput.error(`启动失败：${error.message}`);
  } else if (error instanceof Error && !("code" in error)) {
    consoleOutput.error(`启动失败：${error.message}`);
  } else {
    consoleOutput.error("启动失败，请检查 .env、浏览器登录状态和监听端口。");
  }
  process.exitCode = 1;
});
