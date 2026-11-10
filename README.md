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

Copilot app 的模型设置：Max prompt tokens `1000000`、Max output tokens `64000`，启用 Max effort 能力并勾选 Supports image input。**模型编辑页只声明支持哪些 effort，使用时还需在会话里选择 Max。** 启动信息区会显示同样的提示。

### GitHub Copilot CLI

启动时若发现 `%USERPROFILE%\.copilot` 目录，会自动创建或更新其中的 `providers.json`，保留其他 provider/model 配置。目录不存在时跳过；已有文件格式有误时保留原文件并提示。

服务就绪后，控制台会显示配置位置和启动命令，例如：

```powershell
copilot --model 'anthropic-proxy/claude-opus-5-5' --context long_context --reasoning-effort max
```

配置会同步本地地址、API key 和模型部署名，并写入总窗口 `1000000`、输入预算 `1000000`、输出上限 `64000`；请妥善保管用户目录中的配置文件。1M 是输入和输出共享的窗口，输入接近上限时，可生成的输出会相应减少。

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
