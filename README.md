# Anthropic Proxy

将 GitHub Copilot 等客户端接入 Azure AI Foundry 的本地代理：Claude 走 Anthropic Messages API，GPT 走 OpenAI Responses API，两者共用一次 Microsoft Entra ID 浏览器登录。支持流式响应、令牌自动续期和可选请求日志。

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
| `FOUNDRY_ENDPOINT` | Foundry 的 Anthropic Messages 地址（Claude） |
| `DEFAULT_MODEL` | Claude 在 Foundry 中的部署名，默认 `claude-opus-5-5` |
| `FOUNDRY_OPENAI_ENDPOINT` | Foundry 的 OpenAI Responses 地址（GPT），例如 `https://xxx.services.ai.azure.com/openai/v1/responses`；留空则不启用 GPT |
| `OPENAI_MODEL` | GPT 在 Foundry 中的部署名，默认 `gpt-6.3-astra` |
| `OPENAI_MAX_IMAGES` | GPT 单次请求最多保留的图片数，默认 `50`（Azure 上限）；超出时代理把最早的图片替换为文字占位 |
| `AZURE_TENANT_ID` | Azure 租户 ID |
| `PORT` | 本地端口，默认 `8787` |
| `MAX_REQUEST_BODY_MB` | 请求体大小上限（MiB），默认 `256`，最大 `512` |

两个模型使用同一个登录令牌，需要在同一租户内都有 Foundry 访问权限。

启动并在浏览器中完成登录：

```powershell
npm run dev
```

登录成功后即可使用，按 `Ctrl+C` 停止服务。

## 客户端配置

在 GitHub Copilot 或其他客户端中添加自定义 provider：

| 字段 | Claude | GPT |
| --- | --- | --- |
| 类型 | `Anthropic` | `OpenAI`，使用 Responses API |
| Base URL | `http://127.0.0.1:8787` | `http://127.0.0.1:8787/openai/v1` |
| API key | `.env` 中的 `LOCAL_API_KEY` | 同左 |
| 模型 | `.env` 中的 `DEFAULT_MODEL` | `.env` 中的 `OPENAI_MODEL` |

Base URL 不要附加 `/v1/messages` 或 `/responses`；修改端口后同步调整地址。GPT 只支持 HTTP 上的 Responses API，不支持 Chat Completions 和 WebSocket。

Copilot app 的模型设置：

| 模型 | Max prompt tokens | Max output tokens | Effort | 图片输入 |
| --- | --- | --- | --- | --- |
| Claude | `1000000` | `64000` | 启用 Max | 勾选 Supports image input |
| GPT | `922000` | `128000` | 启用 Max | 勾选 Supports image input |

**模型编辑页只声明支持哪些 effort，使用时还需在会话里选择 Max。** 启动信息区会显示同样的提示。

### GitHub Copilot CLI

启动时若发现 `%USERPROFILE%\.copilot` 目录，会自动创建或更新其中的 `providers.json`，保留其他 provider/model 配置。目录不存在时跳过；已有文件格式有误时保留原文件并提示。

配置会同步本地地址、API key 和模型部署名，写入两个 provider：

| Provider | 协议 | 模型 | 总窗口 | 输入预算 | 输出上限 |
| --- | --- | --- | --- | --- | --- |
| `anthropic-proxy` | Anthropic Messages | `DEFAULT_MODEL` | `1000000` | `1000000` | `64000` |
| `openai-proxy` | OpenAI Responses（HTTP） | `OPENAI_MODEL` | `1050000` | `922000` | `128000` |

未设置 `FOUNDRY_OPENAI_ENDPOINT` 时只写入 Claude。请妥善保管用户目录中的配置文件。总窗口由输入和输出共享，输入接近上限时，可生成的输出会相应减少。

服务就绪后，控制台会显示配置位置和两条启动命令，例如：

```powershell
copilot --model 'anthropic-proxy/claude-opus-5-5' --context long_context --reasoning-effort max
```

```powershell
copilot --model 'openai-proxy/gpt-6.3-astra' --context long_context --reasoning-effort max
```

GPT-6.3 Astra 的 effort 可选 `low`、`medium`、`high`、`xhigh`、`max`，不支持 `none`；单次请求输入超过 272k tokens 时整次请求按长上下文价格计费。控制台的请求记录会显示模型名，便于区分两种流量。

### Codex

Codex 与 Copilot 使用相同的 Responses API，代理不区分客户端。在 `%USERPROFILE%\.codex\config.toml` 中添加 provider，并把 `LOCAL_API_KEY` 写入 `env_key` 指定的环境变量：

```toml
model = "gpt-6.3-astra"
model_provider = "foundry-proxy"

[model_providers.foundry-proxy]
name = "foundry-proxy"
base_url = "http://127.0.0.1:8787/openai/v1"
wire_api = "responses"
env_key = "FOUNDRY_PROXY_KEY"
```

Codex 每轮都会重发完整历史，浏览器和 computer use 的截图会一直留在请求里：

- Azure 单次请求最多接受 50 张图片，超出会返回 400。代理会把最早的图片按批次替换为文字占位，控制台显示省略数量；日志仍保存 Codex 发来的原始请求。
- 每张截图约 0.6 MiB，请求体可能远大于 token 数所显示的规模，因此默认上限为 256 MiB。超过上限时，请新开会话或压缩上下文。
- Codex 收到 `response.completed` 后会立即断开连接，代理按正常完成记录。
- Codex 可能请求未部署的模型（例如 `gpt-6-luna`），Azure 返回 404 `DeploymentNotFound`。需要时可在 Foundry 部署同名模型。

### Claude Code

安装 Azure CLI 和 Claude Code 后，可直接连接 Foundry，无需启动本地代理：

```powershell
.\start-claude.ps1
```

脚本读取项目 `.env` 的 `AZURE_TENANT_ID`、`FOUNDRY_ENDPOINT` 和 `DEFAULT_MODEL`；租户不匹配或登录失效时会提示并运行 `az login`，需要你完成登录/MFA。优先从 PATH 查找 Claude Code，再检查 `%USERPROFILE%\.local\bin\claude.exe`。

启动前会询问工作目录，回车沿用当前目录，无效路径会重新提示；始终读取脚本所在项目的 `.env`。Opus/Sonnet/Haiku 别名均指向 `DEFAULT_MODEL`，参数可透传（例如 `.\start-claude.ps1 --continue`），退出后恢复原目录和环境变量。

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
