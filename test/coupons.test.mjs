import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../dist/app.js';

const coupon = { code: 'A', type: 'fixed', amount: 200, expiresAt: '2099-01-02T00:00:00Z', totalLimit: 10, perUserLimit: 2 };
const order = { userId: 'ana', subtotalCents: 1000, codes: ['A'] };

function fixture(t) {
  let timestamp = Date.UTC(2099, 0, 1);
  const app = buildApp(':memory:', () => timestamp);
  t.after(() => app.close());
  const post = (url, payload) => app.inject({ method: 'POST', url, payload });
  return {
    create: changes => post('/coupons', { ...coupon, ...changes }),
    redeem: changes => post('/redemptions', { ...order, ...changes }),
    uses: async code => (await app.inject('/coupons/' + code)).json().uses,
    setTime: time => { timestamp = time; }
  };
}

test('valida códigos, valores, limites e data de validade', async t => {
  const f = fixture(t);
  for (const bad of [{ code: '' }, { type: 'other' }, { amount: -1 }, { amount: 1.2 },
    { type: 'percentage', amount: 101 }, { perUserLimit: 0 }, { totalLimit: '2' },
    { expiresAt: 'ontem' }, { expiresAt: '2099-01-01T00:00:00Z' }, { expiresAt: '2099-01-02T00:00:00' }]) {
    assert.equal((await f.create(bad)).statusCode, 400);
  }
  assert.equal((await f.create({ code: 'a' })).headers.location, '/coupons/A');
  assert.equal((await f.create({})).statusCode, 409);
  for (const bad of [{ codes: [] }, { codes: ['a', 'A'] }, { userId: ' ' },
    { subtotalCents: -1 }, { subtotalCents: 1.5 }, { subtotalCents: 2 ** 53 }]) {
    assert.equal((await f.redeem(bad)).statusCode, 400);
  }
  assert.equal(await f.uses('a'), 0);
});

test('validade é exclusiva e falha em lote desfaz os usos anteriores', async t => {
  const f = fixture(t);
  await f.create({ expiresAt: '2099-03-01T00:00:00Z' });
  await f.create({ code: 'B' });
  f.setTime(Date.parse(coupon.expiresAt) - 1);
  assert.equal((await f.redeem({ codes: ['B'] })).statusCode, 200);
  f.setTime(Date.parse(coupon.expiresAt));
  assert.equal((await f.redeem({ codes: ['A', 'B'] })).statusCode, 409);
  assert.equal((await f.redeem({ codes: ['A', 'X'] })).statusCode, 404);
  assert.equal(await f.uses('A'), 0);
  assert.equal(await f.uses('B'), 1);
});

test('percentual sobre o subtotal, arredondamento e combinação independente da ordem', async t => {
  const f = fixture(t);
  await f.create({ code: 'P', type: 'percentage', amount: 50 });
  await f.create({ code: 'Q', type: 'percentage', amount: 10 });
  await f.create({});
  assert.equal((await f.redeem({ codes: ['P', 'Q'] })).statusCode, 409);
  assert.equal(await f.uses('P'), 0);
  for (const codes of [['A', 'P'], ['P', 'A']]) {
    assert.deepEqual((await f.redeem({ codes, subtotalCents: 1001 })).json(),
      { codes, subtotalCents: 1001, discountCents: 701, totalCents: 300 });
  }
});

test('soma descontos fixos e limita desconto ao subtotal em centavos', async t => {
  const f = fixture(t);
  await f.create({});
  await f.create({ code: 'B', amount: 900 });
  assert.equal((await f.redeem({ codes: ['A', 'B'] })).json().discountCents, 1000);
  assert.equal((await f.redeem({ subtotalCents: 0 })).json().totalCents, 0);
  await f.create({ code: 'P', type: 'percentage', amount: 100 });
  assert.equal((await f.redeem({ codes: ['P'], subtotalCents: Number.MAX_SAFE_INTEGER })).json().totalCents, 0);
});

test('limites individual e global contam somente resgates confirmados', async t => {
  const f = fixture(t);
  await f.create({ totalLimit: 2, perUserLimit: 1 });
  assert.equal((await f.redeem({})).statusCode, 200);
  assert.equal((await f.redeem({})).statusCode, 409);
  assert.equal((await f.redeem({ userId: 'bia' })).statusCode, 200);
  assert.equal((await f.redeem({ userId: 'rui' })).statusCode, 409);
  assert.equal(await f.uses('A'), 2);
});

async function launch(t, filename) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/server.js', import.meta.url))], {
    env: { ...process.env, PORT: '0', DB_PATH: filename }, stdio: ['ignore', 'pipe', 'inherit']
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  const lines = createInterface({ input: child.stdout });
  const [address] = await Promise.race([once(lines, 'line'), exited.then(() => { throw Error('Servidor encerrou antes de iniciar'); })]);
  return address;
}

test('duas instâncias disputando o último uso confirmam um único resgate', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cupons-'));
  try {
    const path = join(dir, 'banco.sqlite');
    await t.test('disputa HTTP entre processos', async sub => {
      const a = await launch(sub, path);
      const b = await launch(sub, path);
      const post = (url, data) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      assert.equal((await post(a + '/coupons', { ...coupon, totalLimit: 1 })).status, 201);
      // Queue both writers behind a third connection before releasing the last use.
      const lock = new DatabaseSync(path);
      let pending;
      try {
        lock.exec('BEGIN IMMEDIATE');
        pending = Promise.all([post(a + '/redemptions', order), post(b + '/redemptions', { ...order, userId: 'bia' })]);
        await delay(150);
      } finally {
        lock.close();
      }
      assert.deepEqual((await pending).map(r => r.status).sort(), [200, 409]);
    });
    const reopened = buildApp(path);
    try { assert.equal((await reopened.inject('/coupons/A')).json().uses, 1); }
    finally { await reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
