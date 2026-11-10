# Anthropic Proxy

将支持 Anthropic API 的客户端（如 GitHub Copilot）接入 Azure AI Foundry 的本地代理。通过浏览器登录 Microsoft Entra ID，支持流式响应、令牌自动续期和可选请求日志。

## 快速开始

需要 Node.js 22+、npm，以及具有 Foundry 模型访问权限的 Azure 账户。

```powershell
npm install
Copy-Item .env.example .env
```

已有 `.env` 时跳过复制。编辑其中的配置：

| 变量 | 说明 |
| --- | --- |
| `LOCAL_API_KEY` | 自行指定的本地 key，客户端需填写相同值 |
| `FOUNDRY_ENDPOINT` | Foundry 的 Anthropic Messages 地址 |
| `AZURE_TENANT_ID` | Azure 租户 ID |
| `DEFAULT_MODEL` | Foundry 中的实际模型部署名 |
| `PORT` | 本地端口，默认 `8787` |

启动并在浏览器中完成登录：

```powershell
npm run dev
```

登录成功后即可使用，按 `Ctrl+C` 停止服务。

## 客户端配置

在 GitHub Copilot 或其他客户端中添加自定义 provider：

| 字段 | 值 |
| --- | --- |
| 类型 | `Anthropic` |
| Base URL | `http://127.0.0.1:8787` |
| API key | `.env` 中的 `LOCAL_API_KEY` |
| 模型 | `.env` 中的 `DEFAULT_MODEL` |

Base URL 不要附加 `/v1/messages`；修改端口后同步调整地址。

## 请求日志

默认不写文件日志，需要时开启：

```powershell
npm run dev -- --log
```

每次运行创建独立目录，每个请求生成一个 JSON 文件，例如：

```text
logs\20261110-15-14-03\15-14-03-015.json
```

日志包含请求、响应、起止时间和耗时。普通 JSON 保存为对象，SSE 保存为原始事件文本；请求结束后补齐响应信息。

日志包含完整对话，请妥善保管。`logs` 已加入 `.gitignore`。

## 编译运行

```powershell
npm run build
npm start
```

`npm start -- --log` 同样可以开启请求日志。
