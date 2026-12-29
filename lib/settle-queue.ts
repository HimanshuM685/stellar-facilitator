/**
 * Two things that stop us broadcasting a transaction that is bound to fail.
 *
 * A Stellar account has one sequence number, and every transaction consumes the
 * next one. Two settlements built from the same account at the same moment pick
 * the same number, and one of them is rejected. So each source account carries
 * one settlement at a time, and the rest wait their turn.
 *
 * ponytail: per-process state. Several server instances sharing the same keys
 * can still collide; that surfaces as a retryable submission error, never as a
 * double payment. Give each instance its own CHANNEL_SECRET_KEYS, or move the
 * lease to Postgres, if that starts to matter.
 */

/** Every source account stayed busy for the whole wait. Nothing was broadcast. */
export class SettleBusyError extends Error {
  constructor() {
    super("All settlement accounts are busy.");
    this.name = "SettleBusyError";
  }
}

export class SignerPool {
  private free: string[];
  private waiters: ((address: string) => void)[] = [];

  constructor(
    addresses: string[],
    private readonly maxWaitMs: number,
  ) {
    this.free = [...addresses];
  }

  /** Runs `task` with exclusive use of one source account. */
  async run<T>(task: (address: string) => Promise<T>): Promise<T> {
    const address = await this.acquire();
    try {
      return await task(address);
    } finally {
      const next = this.waiters.shift();
      if (next) next(address);
      else this.free.push(address);
    }
  }

  private acquire(): Promise<string> {
    const address = this.free.shift();
    if (address) return Promise.resolve(address);
    return new Promise((resolve, reject) => {
      const waiter = (granted: string) => {
        clearTimeout(timer);
        resolve(granted);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new SettleBusyError());
      }, this.maxWaitMs);
      this.waiters.push(waiter);
    });
  }
}

/**
 * Authorizations being settled now, or settled moments ago.
 *
 * A repeat is refused, not handed the first call's result. A merchant that
 * settles one payment for two simultaneous requests must hear "yes" once, or the
 * payer gets two responses for one payment. The chain enforces this too, since a
 * nonce works once, but only after we have paid a fee for the loser.
 */
export class InFlight {
  private keys = new Set<string>();

  constructor(private readonly holdMs: number) {}

  /** False when this key is already claimed. */
  claim(key: string): boolean {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    return true;
  }

  /**
   * `settled` keeps the key a little longer, covering an RPC node that has not
   * yet seen the ledger that consumed the nonce. A failure frees it for a retry.
   */
  release(key: string, settled: boolean): void {
    if (!settled) {
      this.keys.delete(key);
      return;
    }
    const timer = setTimeout(() => this.keys.delete(key), this.holdMs);
    timer.unref?.();
  }
}
