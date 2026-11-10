import { parseArgs } from "node:util";

export function readArguments(args = process.argv.slice(2)): { writeLogs: boolean } {
  try {
    const { values } = parseArgs({
      args,
      options: { log: { type: "boolean", default: false } },
      allowPositionals: false,
      strict: true,
    });
    return { writeLogs: values.log ?? false };
  } catch {
    throw new Error("启动参数无效；使用 npm run dev -- --log 开启文件日志，不加参数时关闭。");
  }
}
