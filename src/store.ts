import { DatabaseSync } from 'node:sqlite';

export type Coupon = {
  code: string;
  type: 'percentage' | 'fixed';
  amount: number;
  expiresAt: string;
  totalLimit: number;
  perUserLimit: number;
};

export type Redemption = { userId: string; subtotalCents: number; codes: string[] };

export class ApiError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export function openStore(filename: string, now: () => number) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS coupons (
      code TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK(type IN ('percentage','fixed')),
      amount INTEGER NOT NULL CHECK(amount > 0 AND (type <> 'percentage' OR amount <= 100)),
      expiresAt TEXT NOT NULL,
      totalLimit INTEGER NOT NULL CHECK(totalLimit > 0),
      perUserLimit INTEGER NOT NULL CHECK(perUserLimit > 0),
      uses INTEGER NOT NULL DEFAULT 0 CHECK(uses BETWEEN 0 AND totalLimit)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS user_uses (
      code TEXT REFERENCES coupons(code),
      userId TEXT NOT NULL,
      uses INTEGER NOT NULL CHECK(uses > 0),
      PRIMARY KEY(code, userId)
    ) STRICT;
  `);
  const insert = db.prepare('INSERT INTO coupons(code,type,amount,expiresAt,totalLimit,perUserLimit) VALUES(?,?,?,?,?,?) ON CONFLICT(code) DO NOTHING');
  const lookup = db.prepare('SELECT * FROM coupons WHERE code = ?');
  const userUses = db.prepare('SELECT uses FROM user_uses WHERE code = ? AND userId = ?');
  const incrementTotal = db.prepare('UPDATE coupons SET uses = uses + 1 WHERE code = ?');
  const incrementUser = db.prepare(`INSERT INTO user_uses VALUES(?,?,1)
    ON CONFLICT(code,userId) DO UPDATE SET uses = uses + 1`);

  function get(code: string) {
    const coupon = lookup.get(code.toUpperCase()) as (Coupon & { uses: number }) | undefined;
    if (!coupon) throw new ApiError(404, 'Cupom inexistente.');
    return coupon;
  }

  function create(input: Coupon) {
    const code = input.code.toUpperCase();
    const expiry = Date.parse(input.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= now()) throw new ApiError(400, 'A validade deve ser futura.');
    if (input.type === 'percentage' && input.amount > 100) throw new ApiError(400, 'Percentual máximo de 100%.');
    const result = insert.run(code, input.type, input.amount, new Date(expiry).toISOString(), input.totalLimit, input.perUserLimit);
    if (!result.changes) throw new ApiError(409, 'Código já cadastrado.');
    return get(code);
  }

  function redeem({ codes, subtotalCents, userId }: Redemption) {
    const normalized = codes.map(code => code.toUpperCase());
    if (new Set(normalized).size !== codes.length) throw new ApiError(400, 'Código repetido.');
    // Reserve the write lock before reading limits, including across processes.
    db.exec('BEGIN IMMEDIATE');
    try {
      const timestamp = now();
      let percentage = 0;
      let fixed = 0n;
      for (const code of normalized) {
        const coupon = get(code);
        if (Date.parse(coupon.expiresAt) <= timestamp) throw new ApiError(409, 'Cupom vencido.');
        if (coupon.uses >= coupon.totalLimit) throw new ApiError(409, 'Limite total atingido.');
        const previous = userUses.get(code, userId);
        if (Number(previous?.uses ?? 0) >= coupon.perUserLimit) throw new ApiError(409, 'Limite por usuário atingido.');
        if (coupon.type === 'percentage') {
          if (percentage) throw new ApiError(409, 'Apenas um cupom percentual por resgate.');
          percentage = coupon.amount;
        } else {
          fixed += BigInt(coupon.amount);
        }
        incrementTotal.run(code);
        incrementUser.run(code, userId);
      }
      const subtotal = BigInt(subtotalCents);
      const discount = (subtotal * BigInt(percentage) + 50n) / 100n + fixed;
      const discountCents = Number(discount > subtotal ? subtotal : discount);
      db.exec('COMMIT');
      return { codes: normalized, subtotalCents, discountCents, totalCents: subtotalCents - discountCents };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return { create, get, redeem, close: () => db.close() };
}
