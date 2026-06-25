// CENTRAL-KEY token-bucket — single point of global quota.
//
// The central key is shared: an abusive account or a spike can blow the global
// quota and blind ALL accounts. Defense (integracao-shopee §Quota):
//  - GLOBAL token-bucket in front of the calls (limits aggregate RPS).
//  - PER-ACCOUNT CAP so nobody monopolizes (per-account sub-bucket).
//
// The real rate-limit (RPS/quota/day) is not published by Shopee — only the
// 10030 error. The numbers here are CONFIGURABLE and measured empirically.
//
// EPHEMERAL by design (01-data-model §Durável vs efêmero: "token-bucket global da
// chave central" lives in memory). This impl is in-memory (single-process);
// in production swap for a shared store keeping the same interface.

export interface TokenBucketConfig {
  /** Global bucket capacity (max burst). */
  readonly globalCapacity: number;
  /** Global refill in tokens per second (sustained aggregate RPS). */
  readonly globalRefillPerSec: number;
  /** Per-account cap: capacity of each account's sub-bucket. */
  readonly perAccountCapacity: number;
  /** Per-account refill in tokens/sec. */
  readonly perAccountRefillPerSec: number;
}

interface Bucket {
  tokens: number;
  lastAt: number; // ms
}

/**
 * Two-layer token-bucket: a global bucket + a per-account sub-bucket. A call
 * only passes if BOTH have a token (the per-account cap prevents monopoly even
 * with global slack). Returns `false` when it degrades → the caller branches by
 * origin (central degrades to "no product data"; account becomes a key failure).
 * See integracao-shopee §Quota "bifurca pela origem da chamada".
 */
export class TokenBucket {
  private readonly cfg: TokenBucketConfig;
  private readonly now: () => number;
  private global: Bucket;
  private readonly perAccount = new Map<string, Bucket>();

  constructor(cfg: TokenBucketConfig, now: () => number = () => Date.now()) {
    this.cfg = cfg;
    this.now = now;
    this.global = { tokens: cfg.globalCapacity, lastAt: now() };
  }

  /**
   * Tries to consume 1 token for `accountId`. `true` = passes; `false` = no quota
   * (the caller degrades). Does NOT block — the 10030 backoff is the caller's
   * responsibility (see real-client.ts).
   */
  tryConsume(accountId: string): boolean {
    const t = this.now();
    this.refill(this.global, this.cfg.globalCapacity, this.cfg.globalRefillPerSec, t);

    const account = this.accountBucket(accountId, t);
    this.refill(account, this.cfg.perAccountCapacity, this.cfg.perAccountRefillPerSec, t);

    if (this.global.tokens < 1 || account.tokens < 1) {
      return false;
    }
    this.global.tokens -= 1;
    account.tokens -= 1;
    return true;
  }

  /** Global tokens available right now (after refill). For observability. */
  globalAvailable(): number {
    this.refill(this.global, this.cfg.globalCapacity, this.cfg.globalRefillPerSec, this.now());
    return this.global.tokens;
  }

  private accountBucket(accountId: string, t: number): Bucket {
    let b = this.perAccount.get(accountId);
    if (!b) {
      b = { tokens: this.cfg.perAccountCapacity, lastAt: t };
      this.perAccount.set(accountId, b);
    }
    return b;
  }

  private refill(b: Bucket, cap: number, refillPerSec: number, t: number): void {
    const dtSec = Math.max(0, (t - b.lastAt) / 1000);
    b.tokens = Math.min(cap, b.tokens + dtSec * refillPerSec);
    b.lastAt = t;
  }
}
