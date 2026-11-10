export interface AccessToken {
  token: string;
  expiresOnTimestamp: number;
}

export interface Credential {
  getToken(): Promise<AccessToken | null>;
}

export interface TokenProvider {
  getToken(): Promise<string>;
  invalidate(rejectedToken: string): void;
}

export interface TokenProviderOptions {
  now?: () => number;
  log?: (message: string) => void;
  schedule?: (callback: () => void, delayMs: number) => () => void;
  onDispose?: () => void;
}

const refreshWindowMs = 5 * 60_000;
const minimumValidityMs = 30_000;
const authenticationErrorMessage = "无法获取 Azure 登录令牌；请检查网络和租户，必要时重启代理完成浏览器登录/MFA。";

export class AzureAuthenticationError extends Error {
  constructor(message = authenticationErrorMessage, readonly requiresLogin = false) {
    super(message);
    this.name = "AzureAuthenticationError";
  }

  static from(error: unknown): AzureAuthenticationError {
    if (error instanceof AzureAuthenticationError) {
      return error;
    }
    // 仅保留便于排障的 Entra 错误代码，不附带账户、令牌或完整异常内容。
    const code = error instanceof Error ? error.message.match(/\bAADSTS\d+\b/)?.[0] : undefined;
    const errorCode = typeof error === "object" && error !== null && "errorCode" in error ? error.errorCode : undefined;
    const requiresLogin = (error instanceof Error && error.name === "InteractionRequiredAuthError") ||
      ["invalid_grant", "interaction_required", "login_required", "consent_required", "no_tokens_found"].includes(String(errorCode)) ||
      (code !== undefined && /^(?:AADSTS50058|AADSTS50076|AADSTS50079|AADSTS50173|AADSTS65001|AADSTS70000|AADSTS70043|AADSTS700082)$/.test(code));
    return new AzureAuthenticationError(code ? `${authenticationErrorMessage}（${code}）` : authenticationErrorMessage, requiresLogin);
  }
}

export class CachedTokenProvider implements TokenProvider {
  private cached?: AccessToken;
  private pending?: Promise<string>;
  private cancelTimer?: () => void;
  private nextAttemptAt = 0;
  private failures = 0;
  private invalidated = false;
  private disposed = false;
  private lastFailure?: AzureAuthenticationError;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly schedule: (callback: () => void, delayMs: number) => () => void;

  constructor(
    private readonly credential: Credential,
    initialToken: AccessToken,
    private readonly options: TokenProviderOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console.log;
    this.schedule = options.schedule ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref();
      return () => clearTimeout(timer);
    });
    this.acceptToken(initialToken, "浏览器登录成功");
  }

  async getToken(): Promise<string> {
    if (this.disposed) {
      throw new AzureAuthenticationError("身份认证服务已停止。");
    }
    const remaining = (this.cached?.expiresOnTimestamp ?? 0) - this.now();
    if (!this.invalidated && this.cached && remaining > minimumValidityMs) {
      if (remaining <= refreshWindowMs && this.now() >= this.nextAttemptAt && !this.lastFailure?.requiresLogin) {
        void this.refresh("请求触发提前续期").catch(() => {});
      }
      return this.cached.token;
    }
    if (this.lastFailure?.requiresLogin || (!this.pending && this.lastFailure && this.now() < this.nextAttemptAt)) {
      throw this.lastFailure;
    }
    return this.refresh("令牌已失效或剩余有效期不足");
  }

  invalidate(rejectedToken: string): void {
    // 较早请求的 401 不应删除另一个请求刚刚刷新的令牌。
    if (this.cached?.token === rejectedToken) {
      this.invalidated = true;
      this.nextAttemptAt = 0;
      this.log("[认证] 上游返回 401，当前 access token 已标记失效，将使用 refresh token 重新获取。");
    }
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.cancelTimer?.();
      this.cancelTimer = undefined;
      this.cached = undefined;
      this.options.onDispose?.();
    }
  }

  private validateToken(token: AccessToken | null): asserts token is AccessToken {
    if (!token?.token || !Number.isFinite(token.expiresOnTimestamp) || token.expiresOnTimestamp <= this.now()) {
      throw new AzureAuthenticationError("认证服务器没有返回有效且未过期的 access token，请重新启动代理登录。");
    }
  }

  private acceptToken(token: AccessToken, reason: string): void {
    this.validateToken(token);
    this.cached = token;
    this.invalidated = false;
    this.failures = 0;
    this.lastFailure = undefined;
    const remaining = token.expiresOnTimestamp - this.now();
    this.log(`[认证] ${reason}；access token 到期：${formatTimestamp(token.expiresOnTimestamp)}，剩余 ${(remaining / 60_000).toFixed(2)} 分钟。`);
    this.log("[认证] Refresh token 由 MSAL 在内存中管理；精确到期时间未知，可能因撤销、MFA 或条件访问提前失效。");
    // 短期令牌避免立即续期造成死循环；常规令牌固定提前五分钟刷新。
    const delay = remaining > refreshWindowMs ? remaining - refreshWindowMs : Math.max(1000, Math.min(30_000, remaining / 2));
    this.scheduleRefresh(delay);
  }

  private scheduleRefresh(delayMs: number): void {
    this.cancelTimer?.();
    if (this.disposed) {
      return;
    }
    const delay = Math.min(2_147_483_647, Math.max(1000, Math.floor(delayMs)));
    this.nextAttemptAt = this.now() + delay;
    this.log(`[认证] 下一次主动续期：${formatTimestamp(this.nextAttemptAt)}，${(delay / 1000).toFixed(0)} 秒后。`);
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = undefined;
      void this.refresh("定时提前续期").catch(() => {});
    }, delay);
  }

  private refresh(reason: string): Promise<string> {
    if (this.disposed) {
      return Promise.reject(new AzureAuthenticationError("身份认证服务已停止。"));
    }
    // 定时任务、并发请求和 401 重试共用同一次刷新。
    if (!this.pending) {
      this.cancelTimer?.();
      this.cancelTimer = undefined;
      this.log(`[认证] ${reason}：正在使用 refresh token 续期，等待认证服务器返回……`);
      this.pending = this.acquireToken().finally(() => {
        this.pending = undefined;
      });
    }
    return this.pending;
  }

  private async acquireToken(): Promise<string> {
    try {
      const token = await this.credential.getToken();
      this.validateToken(token);
      if (this.disposed) {
        throw new AzureAuthenticationError("身份认证服务已停止。");
      }
      this.acceptToken(token, "续期成功");
      return token.token;
    } catch (error) {
      const failure = AzureAuthenticationError.from(error);
      this.lastFailure = failure;
      if (!this.disposed) {
        const remaining = Math.max(0, (this.cached?.expiresOnTimestamp ?? 0) - this.now());
        this.log(`[认证] 续期失败：${failure.message} 当前 access token 剩余 ${(remaining / 60_000).toFixed(2)} 分钟；不会发送过期令牌。`);
        if (failure.requiresLogin) {
          this.log("[认证] Refresh token 需要重新交互登录；停止自动重试，请重启代理完成浏览器登录。");
        } else {
          const backoff = Math.min(60_000, 15_000 * 2 ** Math.min(this.failures++, 2));
          this.log("[认证] 将自动重试续期；有足够有效期且未被上游拒绝的旧令牌可暂时继续使用。");
          this.scheduleRefresh(remaining > 0 ? Math.min(backoff, Math.max(1000, remaining / 2)) : backoff);
        }
      }
      throw failure;
    }
  }
}
import { formatTimestamp } from "./date-time.js";

