// Token-bucket da CHAVE CENTRAL — ponto único de quota global.
//
// A chave central é compartilhada: uma conta abusiva ou um pico pode estourar a
// quota global e cegar TODAS as contas. Defesa (integracao-shopee §Quota):
//  - Token-bucket GLOBAL na frente das chamadas (limita RPS agregado).
//  - TETO POR CONTA pra ninguém monopolizar (sub-bucket por conta).
//
// O rate-limit real (RPS/quota/dia) não é publicado pela Shopee — só o erro
// 10030. Os números aqui são CONFIGURÁVEIS e medidos empiricamente.
//
// EFÊMERO por design (01-data-model §Durável vs efêmero: "token-bucket global da
// chave central" mora em memória/Redis). Esta impl é em-memória (single-process);
// em produção troca por Redis mantendo a mesma interface.

export interface TokenBucketConfig {
  /** Capacidade do balde global (burst máximo). */
  readonly globalCapacity: number;
  /** Recarga global em tokens por segundo (RPS agregado sustentado). */
  readonly globalRefillPerSec: number;
  /** Teto por conta: capacidade do sub-balde de cada conta. */
  readonly perAccountCapacity: number;
  /** Recarga por conta em tokens/seg. */
  readonly perAccountRefillPerSec: number;
}

interface Bucket {
  tokens: number;
  lastAt: number; // ms
}

/**
 * Token-bucket de duas camadas: um balde global + um sub-balde por conta. Uma
 * chamada só passa se AMBOS tiverem token (o teto por conta impede monopólio
 * mesmo com folga global). Devolve `false` quando degrada → o caller bifurca
 * pela origem (central degrada pra "sem dado de produto"; conta vira falha de
 * chave). Ver integracao-shopee §Quota "bifurca pela origem da chamada".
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
   * Tenta consumir 1 token pra `contaId`. `true` = passa; `false` = sem quota
   * (caller degrada). NÃO bloqueia — o backoff do 10030 é responsabilidade de
   * quem chama (ver real-client.ts).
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

  /** Tokens globais disponíveis no instante (após recarga). Pra observabilidade. */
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
