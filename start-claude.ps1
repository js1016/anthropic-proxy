#requires -Version 5.1

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-FoundryLauncherStatus {
    param([string]$Message, [ConsoleColor]$Color = 'Cyan')
    if ($null -ne [Environment]::GetEnvironmentVariable('NO_COLOR', 'Process')) {
        Write-Host $Message
    } else {
        Write-Host $Message -ForegroundColor $Color
    }
}

function Get-FoundryLauncherSettings {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw '未找到项目 .env，请先复制 .env.example 为 .env 并填写配置。'
    }

    $values = @{}
    $required = @('AZURE_TENANT_ID', 'FOUNDRY_ENDPOINT', 'DEFAULT_MODEL')
    foreach ($line in [IO.File]::ReadAllLines($Path, [Text.Encoding]::UTF8)) {
        if ($line -notmatch '^\s*(?:export\s+)?(?<key>[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?<value>.*)$') {
            continue
        }
        $key = $Matches['key']
        $value = $Matches['value'].Trim()
        if ($required -notcontains $key) {
            continue
        }
        if ($value.StartsWith('"')) {
            if ($value -notmatch '^"(?<value>(?:[^"\\]|\\.)*)"\s*(?:#.*)?$') {
                throw "$key 的引号格式无效，请使用单行配置。"
            }
            $value = $Matches['value'].Replace('\"', '"').Replace('\\', '\')
        } elseif ($value.StartsWith("'")) {
            if ($value -notmatch '^''(?<value>[^'']*)''\s*(?:#.*)?$') {
                throw "$key 的引号格式无效，请使用单行配置。"
            }
            $value = $Matches['value']
        } else {
            $value = ($value -split '#', 2)[0].Trim()
        }
        $values[$key] = $value.Trim()
    }

    foreach ($key in $required) {
        if (-not $values.ContainsKey($key) -or [string]::IsNullOrWhiteSpace($values[$key])) {
            throw "请在项目 .env 中设置 $key。"
        }
    }
    if ($values['AZURE_TENANT_ID'] -notmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]*$') {
        throw 'AZURE_TENANT_ID 必须是租户 ID 或租户域名。'
    }
    if ($values['DEFAULT_MODEL'] -match '[\r\n]') {
        throw 'DEFAULT_MODEL 必须是单行部署名。'
    }

    $endpoint = $null
    if (-not [Uri]::TryCreate($values['FOUNDRY_ENDPOINT'], [UriKind]::Absolute, [ref]$endpoint) -or
        $endpoint.Scheme -ne 'https' -or $endpoint.UserInfo -or $endpoint.Query -or $endpoint.Fragment) {
        throw 'FOUNDRY_ENDPOINT 必须是 HTTPS 地址，不能包含凭据、查询参数或片段。'
    }
    if ($endpoint.AbsolutePath.TrimEnd('/') -notmatch '^/anthropic(?:/v1(?:/messages)?)?$') {
        throw 'FOUNDRY_ENDPOINT 路径必须是 /anthropic、/anthropic/v1 或 /anthropic/v1/messages。'
    }
    return [PSCustomObject]@{
        TenantId = $values['AZURE_TENANT_ID']
        Model = $values['DEFAULT_MODEL']
        BaseUrl = $endpoint.GetLeftPart([UriPartial]::Authority) + '/anthropic'
    }
}

function Find-FoundryAzureCli {
    $command = Get-Command az -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) {
        throw '未找到 Azure CLI。请先安装 Azure CLI，重新打开终端后再运行本脚本。'
    }
    return $command.Source
}

function Find-FoundryClaude {
    $command = Get-Command claude.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $command) {
        return $command.Source
    }
    $profileDirectory = $env:USERPROFILE
    if ([string]::IsNullOrWhiteSpace($profileDirectory)) {
        $profileDirectory = [Environment]::GetFolderPath('UserProfile')
    }
    $fallback = Join-Path $profileDirectory '.local\bin\claude.exe'
    if (Test-Path -LiteralPath $fallback -PathType Leaf) {
        return $fallback
    }
    $command = Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $command) {
        return $command.Source
    }
    throw '未找到 Claude Code。请先安装，或确认 claude.exe 位于 PATH 或 %USERPROFILE%\.local\bin。'
}

function Invoke-FoundryAzQuery {
    param([string]$AzureCli, [string[]]$Arguments)
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $PSNativeCommandUseErrorActionPreference = $false
        $output = @(& $AzureCli @Arguments 2>$null)
        return [PSCustomObject]@{
            Success = $LASTEXITCODE -eq 0
            Output = ($output -join "`n").Trim()
        }
    } finally {
        $ErrorActionPreference = $previousPreference
    }
}

function Get-FoundryAzureTokenTenant {
    param([string]$AzureCli, [string]$Tenant)
    # 只查询令牌所属租户，绝不把 access token 输出到控制台或放入环境变量。
    return Invoke-FoundryAzQuery -AzureCli $AzureCli -Arguments @(
        'account', 'get-access-token', '--tenant', $Tenant,
        '--scope', 'https://ai.azure.com/.default',
        '--query', 'tenant', '--output', 'tsv', '--only-show-errors'
    )
}

function Invoke-FoundryAzLogin {
    param([string]$AzureCli, [string]$Tenant)
    $PSNativeCommandUseErrorActionPreference = $false
    & $AzureCli login --tenant $Tenant --scope 'https://ai.azure.com/.default' --allow-no-subscriptions --output none
    if ($LASTEXITCODE -ne 0) {
        throw 'Azure CLI 登录未完成，请完成登录/MFA 后重试。'
    }
}

function Confirm-FoundryAzureLogin {
    param([string]$AzureCli, [string]$Tenant)
    $accountArguments = @('account', 'show', '--query', 'tenantId', '--output', 'tsv', '--only-show-errors')
    $current = Invoke-FoundryAzQuery -AzureCli $AzureCli -Arguments $accountArguments
    $expectedGuid = [Guid]::Empty
    $hasExpectedGuid = [Guid]::TryParse($Tenant, [ref]$expectedGuid)
    if ($current.Success -and (-not $hasExpectedGuid -or $current.Output -ieq $expectedGuid.ToString())) {
        $token = Get-FoundryAzureTokenTenant -AzureCli $AzureCli -Tenant $Tenant
        $tokenGuid = [Guid]::Empty
        if ($token.Success -and [Guid]::TryParse($token.Output, [ref]$tokenGuid) -and
            $current.Output -ieq $tokenGuid.ToString() -and
            (-not $hasExpectedGuid -or $tokenGuid -eq $expectedGuid)) {
            Write-FoundryLauncherStatus '[Azure] 登录可用，当前租户与 .env 匹配。' Green
            return
        }
    }

    Write-FoundryLauncherStatus '[Azure] 当前未登录、登录已失效或租户不匹配，将登录 .env 指定的租户。' Yellow
    Write-FoundryLauncherStatus '[Azure] 请完成登录/MFA；若提示选择订阅，请选择目标租户下的订阅。' Yellow
    Invoke-FoundryAzLogin -AzureCli $AzureCli -Tenant $Tenant

    $current = Invoke-FoundryAzQuery -AzureCli $AzureCli -Arguments $accountArguments
    $token = Get-FoundryAzureTokenTenant -AzureCli $AzureCli -Tenant $Tenant
    $tokenGuid = [Guid]::Empty
    if (-not $current.Success -or -not $token.Success -or
        -not [Guid]::TryParse($token.Output, [ref]$tokenGuid)) {
        throw '登录后仍无法获取 Foundry 访问凭据，请检查 MFA、租户和访问策略后重试。'
    }
    if ($current.Output -ine $tokenGuid.ToString() -or ($hasExpectedGuid -and $tokenGuid -ne $expectedGuid)) {
        throw "当前默认账户仍未切到目标租户，请执行 az account set --subscription '<目标租户中的订阅ID>' 后重试。"
    }
    Write-FoundryLauncherStatus '[Azure] 目标租户登录成功。' Green
}

function Read-FoundryWorkingDirectory {
    $currentDirectory = (Get-Location).Path
    while ($true) {
        $response = Read-Host "请输入 Claude 工作目录（回车使用 $currentDirectory）"
        $candidate = if ([string]::IsNullOrWhiteSpace($response)) { $currentDirectory } else { $response.Trim() }
        if ($candidate.Length -ge 2 -and (
            ($candidate.StartsWith('"') -and $candidate.EndsWith('"')) -or
            ($candidate.StartsWith("'") -and $candidate.EndsWith("'")))) {
            $candidate = $candidate.Substring(1, $candidate.Length - 2)
        }
        $candidate = [Environment]::ExpandEnvironmentVariables($candidate)
        $profileDirectory = [Environment]::GetFolderPath('UserProfile')
        if ($candidate -eq '~') {
            $candidate = $profileDirectory
        } elseif ($candidate.StartsWith('~\')) {
            $candidate = Join-Path $profileDirectory $candidate.Substring(2)
        }
        try {
            $resolved = Resolve-Path -LiteralPath $candidate -ErrorAction Stop
            if ($resolved.Provider.Name -eq 'FileSystem' -and
                (Test-Path -LiteralPath $resolved.ProviderPath -PathType Container)) {
                return $resolved.ProviderPath
            }
        } catch {
        }
        Write-FoundryLauncherStatus '[Claude] 目录不存在、不是文件夹或无法访问，请重新输入。' Yellow
    }
}

function Invoke-FoundryClaudeProcess {
    param([string]$Executable, [string[]]$Arguments)
    $PSNativeCommandUseErrorActionPreference = $false
    & $Executable @Arguments
    $script:ClaudeFoundryExitCode = $LASTEXITCODE
}

function Invoke-ClaudeFoundryLauncher {
    param([string]$EnvPath, [string[]]$ClaudeArguments = @())
    $script:ClaudeFoundryExitCode = 1
    $azureCli = Find-FoundryAzureCli
    $claude = Find-FoundryClaude
    $settings = Get-FoundryLauncherSettings -Path $EnvPath
    Confirm-FoundryAzureLogin -AzureCli $azureCli -Tenant $settings.TenantId
    $workingDirectory = Read-FoundryWorkingDirectory

    $environment = @{
        CLAUDE_CODE_USE_FOUNDRY = '1'
        ANTHROPIC_FOUNDRY_BASE_URL = $settings.BaseUrl
        ANTHROPIC_MODEL = $settings.Model
        ANTHROPIC_DEFAULT_OPUS_MODEL = $settings.Model
        ANTHROPIC_DEFAULT_SONNET_MODEL = $settings.Model
        ANTHROPIC_DEFAULT_HAIKU_MODEL = $settings.Model
        AZURE_TENANT_ID = $settings.TenantId
        ANTHROPIC_FOUNDRY_RESOURCE = $null
        ANTHROPIC_FOUNDRY_API_KEY = $null
        ANTHROPIC_FOUNDRY_AUTH_TOKEN = $null
        ANTHROPIC_API_KEY = $null
        ANTHROPIC_AUTH_TOKEN = $null
        ANTHROPIC_BASE_URL = $null
        CLAUDE_CODE_USE_BEDROCK = $null
        CLAUDE_CODE_USE_VERTEX = $null
    }
    $original = @{}
    foreach ($name in $environment.Keys) {
        $original[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
    }
    $locationPushed = $false
    try {
        Push-Location -LiteralPath $workingDirectory
        $locationPushed = $true
        foreach ($name in $environment.Keys) {
            [Environment]::SetEnvironmentVariable($name, $environment[$name], 'Process')
        }
        Write-FoundryLauncherStatus "[Claude] Microsoft Foundry：$($settings.BaseUrl)"
        Write-FoundryLauncherStatus "[Claude] 模型及 Opus/Sonnet/Haiku 别名：$($settings.Model)"
        Write-FoundryLauncherStatus "[Claude] 工作目录：$((Get-Location).Path)"
        Invoke-FoundryClaudeProcess -Executable $claude -Arguments $ClaudeArguments
    } finally {
        try {
            foreach ($name in $original.Keys) {
                [Environment]::SetEnvironmentVariable($name, $original[$name], 'Process')
            }
        } finally {
            if ($locationPushed) {
                Pop-Location
            }
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $script:ClaudeFoundryExitCode = 1
    try {
        Invoke-ClaudeFoundryLauncher -EnvPath (Join-Path $PSScriptRoot '.env') -ClaudeArguments $args
    } catch {
        Write-FoundryLauncherStatus ("启动失败：" + $_.Exception.Message) Red
    }
    exit $script:ClaudeFoundryExitCode
}
