import { buildApp } from './app.js';

const app = buildApp(process.env.DB_PATH ?? 'coupons.sqlite');
const address = await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT ?? 3000) });
console.log(address);
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => { void app.close(); });
}
