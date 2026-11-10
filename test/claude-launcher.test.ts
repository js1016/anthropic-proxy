import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const windowsTest = process.platform === "win32" ? test : test.skip;
const launcher = resolve(dirname(fileURLToPath(import.meta.url)), "..", "start-claude.ps1");
const tenant = "00000000-0000-0000-0000-000000000001";
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

function powershell(body: string, cwd?: string): any {
  const command = `
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
. ${quote(launcher)}
${body}
`;
  const result = spawnSync("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text",
    "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64"),
  ], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const line = result.stdout.split(/\r?\n/).find((entry) => entry.startsWith("RESULT="));
  assert.ok(line, result.stdout);
  return JSON.parse(line.slice("RESULT=".length));
}

async function fixture(t: TestContext, content?: string) {
  const directory = await mkdtemp(join(tmpdir(), "anthropic-proxy-claude-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = join(directory, ".env");
  await writeFile(env, content ?? [
    `AZURE_TENANT_ID=${tenant}`,
    "FOUNDRY_ENDPOINT=https://example.services.ai.azure.com/anthropic/v1/messages",
    "DEFAULT_MODEL=claude-opus-5-5",
  ].join("\n"));
  return { directory, env };
}

windowsTest("读取 .env 的引号和注释，完整 Messages 地址归一为 Foundry 基础地址", async (t) => {
  const target = await fixture(t, [
    "# 中文配置",
    `export AZURE_TENANT_ID = '${tenant}' # 租户`,
    'FOUNDRY_ENDPOINT = "https://example.services.ai.azure.com/anthropic/v1/messages/" # 地址',
    "DEFAULT_MODEL = claude-opus-5-5 # 部署名",
    "LOCAL_API_KEY='不需要解析的未闭合字符串",
  ].join("\n"));
  const settings = powershell(`
$settings = Get-FoundryLauncherSettings -Path ${quote(target.env)}
Write-Output ('RESULT=' + ($settings | ConvertTo-Json -Compress))
`);
  assert.deepEqual(settings, {
    TenantId: tenant,
    Model: "claude-opus-5-5",
    BaseUrl: "https://example.services.ai.azure.com/anthropic",
  });
});

windowsTest("拒绝缺失配置与不安全 endpoint，诊断不回显配置凭据", async (t) => {
  const target = await fixture(t);
  const invalidFiles: string[] = [];
  for (const [index, endpoint] of [
    "http://example.invalid/anthropic",
    "https://user:private-password@example.invalid/anthropic",
    "https://example.invalid/anthropic?key=private-password",
    "https://example.invalid/v1/messages",
  ].entries()) {
    const path = join(target.directory, `invalid-${index}.env`);
    await writeFile(path, `AZURE_TENANT_ID=${tenant}\nDEFAULT_MODEL=test\nFOUNDRY_ENDPOINT=${endpoint}`);
    invalidFiles.push(path);
  }
  const missing = join(target.directory, "missing.env");
  await writeFile(missing, "DEFAULT_MODEL=test");
  const messages = powershell(`
$messages = @()
foreach ($path in @(${[...invalidFiles, missing].map(quote).join(", ")})) {
    try { Get-FoundryLauncherSettings -Path $path | Out-Null; throw '应拒绝此配置' }
    catch { $messages += $_.Exception.Message }
}
Write-Output ('RESULT=' + (ConvertTo-Json -InputObject $messages -Compress))
`) as string[];
  assert.equal(messages.length, 5);
  assert.ok(messages.every((message) => !message.includes("应拒绝此配置")));
  assert.ok(messages.every((message) => !message.includes("private-password")));
  assert.match(messages[4]!, /AZURE_TENANT_ID/);
});

windowsTest("优先使用 PATH 中的原生 Claude，未进 PATH 时使用用户默认目录，并提示缺失依赖", async (t) => {
  const target = await fixture(t);
  const fallback = join(target.directory, ".local", "bin", "claude.exe");
  await mkdir(dirname(fallback), { recursive: true });
  await writeFile(fallback, "");
  const result = powershell(`
$env:USERPROFILE = ${quote(target.directory)}
$script:PreferPath = $true
function Get-Command {
    param($Name, $CommandType, $ErrorAction)
    if ($Name -eq 'claude.exe' -and $script:PreferPath) {
        return [PSCustomObject]@{ Source = 'C:\\preferred\\claude.exe' }
    }
}
$preferred = Find-FoundryClaude
$script:PreferPath = $false
$fallback = Find-FoundryClaude
try { Find-FoundryAzureCli; throw '应提示未安装' } catch { $missingAz = $_.Exception.Message }
$env:USERPROFILE = Join-Path ${quote(target.directory)} 'absent'
try { Find-FoundryClaude; throw '应提示未安装' } catch { $missingClaude = $_.Exception.Message }
Write-Output ('RESULT=' + (@{ preferred = $preferred; fallback = $fallback; missingAz = $missingAz; missingClaude = $missingClaude } | ConvertTo-Json -Compress))
`);
  assert.equal(result.preferred, "C:\\preferred\\claude.exe");
  assert.equal(result.fallback, fallback);
  assert.match(result.missingAz, /未找到 Azure CLI/);
  assert.match(result.missingClaude, /未找到 Claude Code/);
});

windowsTest("租户与凭据有效时不重新登录，仅查询令牌租户而非令牌内容", () => {
  const result = powershell(`
$script:LoginCalls = 0
$script:TokenQueries = 0
function Invoke-FoundryAzQuery {
    param($AzureCli, [string[]]$Arguments)
    if ($Arguments[1] -eq 'get-access-token') {
        $script:TokenQueries++
        if ($Arguments[[Array]::IndexOf($Arguments, '--query') + 1] -ne 'tenant') { throw '不可查询令牌内容' }
        if ($Arguments[[Array]::IndexOf($Arguments, '--scope') + 1] -ne 'https://ai.azure.com/.default') { throw 'scope 错误' }
    }
    return [PSCustomObject]@{ Success = $true; Output = '${tenant}' }
}
function Invoke-FoundryAzLogin { param($AzureCli, $Tenant); $script:LoginCalls++ }
Confirm-FoundryAzureLogin -AzureCli 'fake-az' -Tenant '${tenant}'
Confirm-FoundryAzureLogin -AzureCli 'fake-az' -Tenant 'example.onmicrosoft.com'
Write-Output ('RESULT=' + (@{ logins = $script:LoginCalls; tokenQueries = $script:TokenQueries } | ConvertTo-Json -Compress))
`);
  assert.equal(result.logins, 0);
  assert.equal(result.tokenQueries, 2);
});

windowsTest("未登录、租户错误和令牌失效时登录指定租户，并重新验证结果", () => {
  const result = powershell(`
$outcomes = @()
foreach ($scenario in @('missing', 'wrong-tenant', 'expired')) {
    $script:Scenario = $scenario
    $script:LoggedIn = $false
    $script:LoginCalls = 0
    function Invoke-FoundryAzQuery {
        param($AzureCli, [string[]]$Arguments)
        if ($script:LoggedIn) { return [PSCustomObject]@{ Success = $true; Output = '${tenant}' } }
        if ($script:Scenario -eq 'missing') { return [PSCustomObject]@{ Success = $false; Output = '' } }
        if ($script:Scenario -eq 'wrong-tenant') { return [PSCustomObject]@{ Success = $true; Output = '00000000-0000-0000-0000-000000000002' } }
        return [PSCustomObject]@{ Success = ($Arguments[1] -eq 'show'); Output = '${tenant}' }
    }
    function Invoke-FoundryAzLogin {
        param($AzureCli, $Tenant)
        if ($Tenant -ne '${tenant}') { throw '登录租户错误' }
        $script:LoginCalls++
        $script:LoggedIn = $true
    }
    Confirm-FoundryAzureLogin -AzureCli 'fake-az' -Tenant '${tenant}'
    $outcomes += @{ scenario = $scenario; logins = $script:LoginCalls }
}
Write-Output ('RESULT=' + (ConvertTo-Json -InputObject $outcomes -Compress))
`) as { scenario: string; logins: number }[];
  assert.deepEqual(result.map((entry) => entry.logins), [1, 1, 1]);
});

windowsTest("登录后默认账户仍未切换时停止，不擅自选择其他订阅", () => {
  const result = powershell(`
function Invoke-FoundryAzQuery {
    param($AzureCli, [string[]]$Arguments)
    $value = if ($Arguments[1] -eq 'show') { '00000000-0000-0000-0000-000000000002' } else { '${tenant}' }
    return [PSCustomObject]@{ Success = $true; Output = $value }
}
function Invoke-FoundryAzLogin { param($AzureCli, $Tenant) }
try { Confirm-FoundryAzureLogin -AzureCli 'fake-az' -Tenant '${tenant}'; throw '应停止启动' }
catch { $message = $_.Exception.Message }
Write-Output ('RESULT=' + (@{ message = $message } | ConvertTo-Json -Compress))
`);
  assert.match(result.message, /az account set --subscription/);
});

windowsTest("工作目录支持带空格的相对路径与引号，拒绝无效目录或文件后重新询问", async (t) => {
  const target = await fixture(t);
  const selected = join(target.directory, "work folder");
  await mkdir(selected);
  const result = powershell(`
$script:Responses = @('missing-folder', '.env', '"work folder"')
$script:ReadCount = 0
function Read-Host {
    param($Prompt)
    if ($script:ReadCount -ge $script:Responses.Count) { throw '不应继续询问' }
    $value = $script:Responses[$script:ReadCount]
    $script:ReadCount++
    return $value
}
$selected = Read-FoundryWorkingDirectory
$env:CLAUDE_TEST_DIRECTORY = ${quote(selected)}
$script:Responses = @('%CLAUDE_TEST_DIRECTORY%')
$firstReadCount = $script:ReadCount
$script:ReadCount = 0
$expanded = Read-FoundryWorkingDirectory
Write-Output ('RESULT=' + (@{ selected = $selected; expanded = $expanded; readCount = $firstReadCount; cwd = (Get-Location).Path } | ConvertTo-Json -Compress))
`, target.directory);
  assert.equal(result.selected.toLowerCase(), selected.toLowerCase());
  assert.equal(result.expanded.toLowerCase(), selected.toLowerCase());
  assert.equal(result.readCount, 3);
  assert.equal(result.cwd.toLowerCase(), target.directory.toLowerCase());
});

windowsTest("工作目录留空时默认使用当前目录", async (t) => {
  const target = await fixture(t);
  const result = powershell(`
function Read-Host { param($Prompt); return '' }
$selected = Read-FoundryWorkingDirectory
Write-Output ('RESULT=' + (@{ selected = $selected } | ConvertTo-Json -Compress))
`, target.directory);
  assert.equal(result.selected.toLowerCase(), target.directory.toLowerCase());
});

windowsTest("在用户选择的目录启动 Claude，退出或失败均恢复环境和原目录", async (t) => {
  const target = await fixture(t);
  const selected = join(target.directory, "selected project");
  await mkdir(selected);
  const result = powershell(`
function Find-FoundryAzureCli { return 'fake-az' }
function Find-FoundryClaude { return 'fake-claude' }
function Confirm-FoundryAzureLogin { param($AzureCli, $Tenant); if ($Tenant -ne '${tenant}') { throw '租户错误' } }
function Read-FoundryWorkingDirectory { return ${quote(selected)} }
$env:ANTHROPIC_API_KEY = 'parent-api-key'
$env:ANTHROPIC_FOUNDRY_AUTH_TOKEN = 'parent-token'
$env:CLAUDE_CODE_USE_FOUNDRY = 'parent-mode'
$env:ANTHROPIC_MODEL = 'parent-model'
$script:ShouldFail = $false
function Invoke-FoundryClaudeProcess {
    param($Executable, [string[]]$Arguments)
    $script:Captured = @{
        executable = $Executable
        arguments = @($Arguments)
        mode = $env:CLAUDE_CODE_USE_FOUNDRY
        baseUrl = $env:ANTHROPIC_FOUNDRY_BASE_URL
        model = $env:ANTHROPIC_MODEL
        aliases = @($env:ANTHROPIC_DEFAULT_OPUS_MODEL, $env:ANTHROPIC_DEFAULT_SONNET_MODEL, $env:ANTHROPIC_DEFAULT_HAIKU_MODEL)
        keyCleared = ($null -eq [Environment]::GetEnvironmentVariable('ANTHROPIC_API_KEY', 'Process'))
        bearerCleared = ($null -eq [Environment]::GetEnvironmentVariable('ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'Process'))
        cwd = (Get-Location).Path
    }
    if ($script:ShouldFail) { throw '模拟启动失败' }
    $script:ClaudeFoundryExitCode = 7
}
Invoke-ClaudeFoundryLauncher -EnvPath ${quote(target.env)} -ClaudeArguments @('--continue', '--model', 'opus')
$firstInvocation = $script:Captured
$exitCode = $script:ClaudeFoundryExitCode
$normalRestored = $env:ANTHROPIC_API_KEY -eq 'parent-api-key' -and $env:ANTHROPIC_FOUNDRY_AUTH_TOKEN -eq 'parent-token' -and $env:ANTHROPIC_MODEL -eq 'parent-model'
$normalDirectoryRestored = (Get-Location).Path -eq ${quote(target.directory)}
$script:ShouldFail = $true
try { Invoke-ClaudeFoundryLauncher -EnvPath ${quote(target.env)} } catch {}
$failureRestored = $env:CLAUDE_CODE_USE_FOUNDRY -eq 'parent-mode' -and $env:ANTHROPIC_API_KEY -eq 'parent-api-key'
$failureDirectoryRestored = (Get-Location).Path -eq ${quote(target.directory)}
Write-Output ('RESULT=' + (@{ captured = $firstInvocation; exitCode = $exitCode; normalRestored = $normalRestored; failureRestored = $failureRestored; normalDirectoryRestored = $normalDirectoryRestored; failureDirectoryRestored = $failureDirectoryRestored } | ConvertTo-Json -Compress -Depth 6))
`, target.directory);
  assert.equal(result.captured.executable, "fake-claude");
  assert.deepEqual(result.captured.arguments, ["--continue", "--model", "opus"]);
  assert.equal(result.captured.mode, "1");
  assert.equal(result.captured.baseUrl, "https://example.services.ai.azure.com/anthropic");
  assert.equal(result.captured.model, "claude-opus-5-5");
  assert.deepEqual(result.captured.aliases, Array(3).fill("claude-opus-5-5"));
  assert.equal(result.captured.keyCleared, true);
  assert.equal(result.captured.bearerCleared, true);
  assert.equal(result.captured.cwd.toLowerCase(), selected.toLowerCase());
  assert.equal(result.exitCode, 7);
  assert.equal(result.normalRestored, true);
  assert.equal(result.failureRestored, true);
  assert.equal(result.normalDirectoryRestored, true);
  assert.equal(result.failureDirectoryRestored, true);
});
