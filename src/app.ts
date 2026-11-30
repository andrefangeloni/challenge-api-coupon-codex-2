import Fastify from 'fastify';
import { openStore, type Coupon, type Redemption } from './store.js';

const code = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' };
const positive = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
function object(properties: Record<string, unknown>) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

export function buildApp(filename: string, now = Date.now) {
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  const store = openStore(filename, now);
  app.addHook('onClose', async () => store.close());
  app.setErrorHandler((error: Error & { statusCode?: number; errcode?: number }, _request, reply) => {
    if (error.errcode !== undefined && (error.errcode & 255) === 5) {
      return reply.code(503).header('Retry-After', '1').send({ error: 'Banco ocupado. Tente novamente.' });
    }
    const status = error.statusCode ?? 500;
    return reply.code(status).send({ error: status >= 500 ? 'Erro interno.' : error.message });
  });

  app.post<{ Body: Coupon }>('/coupons', { schema: { body: object({
    code, type: { enum: ['percentage', 'fixed'] }, amount: positive,
    expiresAt: { type: 'string', format: 'date-time', pattern: '(?:[zZ]|[+-][0-9]{2}:[0-9]{2})$' },
    totalLimit: positive, perUserLimit: positive
  }) } }, (req, reply) => {
    const coupon = store.create(req.body);
    return reply.code(201).header('Location', '/coupons/' + coupon.code).send(coupon);
  });

  app.get<{ Params: { code: string } }>('/coupons/:code', { schema: { params: object({ code }) } },
    async req => store.get(req.params.code));

  app.post<{ Body: Redemption }>('/redemptions', { schema: { body: object({
    userId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^\\S(?:[\\s\\S]*\\S)?$' },
    subtotalCents: { ...positive, minimum: 0 },
    codes: { type: 'array', minItems: 1, maxItems: 100, items: code }
  }) } }, async req => store.redeem(req.body));
  return app;
}
