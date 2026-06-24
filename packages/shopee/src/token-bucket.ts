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
  readonly capacidadeGlobal: number;
  /** Recarga global em tokens por segundo (RPS agregado sustentado). */
  readonly refillGlobalPorSeg: number;
  /** Teto por conta: capacidade do sub-balde de cada conta. */
  readonly capacidadePorConta: number;
  /** Recarga por conta em tokens/seg. */
  readonly refillPorContaPorSeg: number;
}

interface Balde {
  tokens: number;
  ultimoEm: number; // ms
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
  private readonly agora: () => number;
  private global: Balde;
  private readonly porConta = new Map<string, Balde>();

  constructor(cfg: TokenBucketConfig, agora: () => number = () => Date.now()) {
    this.cfg = cfg;
    this.agora = agora;
    this.global = { tokens: cfg.capacidadeGlobal, ultimoEm: agora() };
  }

  /**
   * Tenta consumir 1 token pra `contaId`. `true` = passa; `false` = sem quota
   * (caller degrada). NÃO bloqueia — o backoff do 10030 é responsabilidade de
   * quem chama (ver real-client.ts).
   */
  tentarConsumir(contaId: string): boolean {
    const t = this.agora();
    this.recarregar(this.global, this.cfg.capacidadeGlobal, this.cfg.refillGlobalPorSeg, t);

    const conta = this.baldeConta(contaId, t);
    this.recarregar(conta, this.cfg.capacidadePorConta, this.cfg.refillPorContaPorSeg, t);

    if (this.global.tokens < 1 || conta.tokens < 1) {
      return false;
    }
    this.global.tokens -= 1;
    conta.tokens -= 1;
    return true;
  }

  /** Tokens globais disponíveis no instante (após recarga). Pra observabilidade. */
  disponivelGlobal(): number {
    this.recarregar(this.global, this.cfg.capacidadeGlobal, this.cfg.refillGlobalPorSeg, this.agora());
    return this.global.tokens;
  }

  private baldeConta(contaId: string, t: number): Balde {
    let b = this.porConta.get(contaId);
    if (!b) {
      b = { tokens: this.cfg.capacidadePorConta, ultimoEm: t };
      this.porConta.set(contaId, b);
    }
    return b;
  }

  private recarregar(b: Balde, cap: number, refillPorSeg: number, t: number): void {
    const dtSeg = Math.max(0, (t - b.ultimoEm) / 1000);
    b.tokens = Math.min(cap, b.tokens + dtSeg * refillPorSeg);
    b.ultimoEm = t;
  }
}
