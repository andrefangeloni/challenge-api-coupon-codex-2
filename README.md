# API de cupons

API REST em Fastify e TypeScript com persistência em SQLite. Requer Node.js 24.2 ou superior e npm.

## Executar

Na pasta do projeto, rode:

```sh
npm ci
npm run build
npm start
```

O servidor escuta em `http://127.0.0.1:3000` e cria `coupons.sqlite` na pasta de execução. Use `PORT` e `DB_PATH` para alterar esses valores. Para compilar e executar os testes com bancos temporários, rode `npm test`.

## Exemplo

Cadastre um cupom de 15%, válido até o instante indicado, com 100 usos no total e dois por usuário:

```sh
curl -i http://127.0.0.1:3000/coupons -H 'Content-Type: application/json' \
  -d '{"code":"BEMVINDO","type":"percentage","amount":15,"expiresAt":"2099-01-01T00:00:00Z","totalLimit":100,"perUserLimit":2}'

curl http://127.0.0.1:3000/redemptions -H 'Content-Type: application/json' \
  -d '{"userId":"ana","subtotalCents":5000,"codes":["BEMVINDO"]}'

curl http://127.0.0.1:3000/coupons/BEMVINDO
```

O resgate retorna `{"codes":["BEMVINDO"],"subtotalCents":5000,"discountCents":750,"totalCents":4250}`. A consulta mostra o cadastro e o contador `uses`.

## Regras

- `amount` representa um percentual inteiro de 1 a 100 em `percentage`, ou centavos inteiros positivos em `fixed`. Os códigos ignoram maiúsculas e minúsculas.
- Cada resgate aceita até um percentual e vários cupons fixos distintos. O percentual incide sobre o subtotal original, com meio centavo arredondado para cima. Depois são somados os descontos fixos, limitando o desconto ao subtotal.
- Cada sucesso consome um uso de cada cupom para o `userId` informado. A validade exige fuso horário e termina no instante de `expiresAt`.
- Uma transação SQLite com `BEGIN IMMEDIATE` reserva a escrita antes de consultar os limites. Se qualquer cupom falhar, todos os contadores do resgate voltam ao estado anterior.
- O cadastro retorna `201`. Consulta e resgate retornam `200`. Dados inválidos retornam `400`, cupom inexistente retorna `404` e conflitos de cadastro ou de resgate retornam `409`. Se o banco continuar ocupado após cinco segundos, a API retorna `503` com `Retry-After`.
