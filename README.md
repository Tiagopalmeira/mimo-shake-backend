# Mimo Shake — Backend

API do PDV + ERP da Mimo Shake (sorvete por kg e milkshakes), pensada para funcionar **offline-first**:
os terminais vendem sem internet e sincronizam depois por `POST /sync/push` (idempotente por `opId`).

- Contrato da API (fonte única de verdade com o frontend): [`docs/API.md`](docs/API.md)
- Arquitetura e decisões: [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md)

**Stack:** Node 22 · NestJS 10 · TypeScript strict · Prisma 5 + PostgreSQL · zod · JWT (acesso 15 min + refresh rotativo em cookie httpOnly) · argon2id · helmet · rate limit em login/sync.

Regras importantes: dinheiro sempre em **centavos inteiros**; estoque em **inteiros na unidade base** (UN, G, ML);
vendas, pagamentos e movimentos financeiros/estoque são imutáveis (correção só por estorno); dia de negócio no fuso `America/Sao_Paulo`.

## Rodando localmente

Pré-requisitos: Node 22 e um PostgreSQL acessível (local, Docker ou o próprio banco do Render com URL externa).

```bash
npm install
cp .env.example .env        # preencha DATABASE_URL, segredos e ADMIN_*
npx prisma migrate deploy   # cria as tabelas
npm run build
npm start                   # ou: npm run start:dev (recarrega ao salvar)
```

Na primeira inicialização, se não houver usuários, o administrador é criado com `ADMIN_*` e — se o catálogo
estiver vazio — o catálogo inicial (sorvete no peso, milkshakes 200/300/500/700 ml com 5 sabores e ficha técnica,
água, casquinha, refrigerante e insumos) e as configurações padrão. `npm run seed` faz o mesmo manualmente
(é idempotente: não duplica nada).

## Variáveis de ambiente

| Variável | Obrigatória | Descrição |
|---|---|---|
| `DATABASE_URL` | sim | URL do PostgreSQL |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | sim em produção | Segredos longos e aleatórios |
| `CORS_ORIGIN` | sim (navegador) | Origens do frontend, separadas por vírgula (ex.: `https://mimo-shake.vercel.app`) |
| `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_PIN` | na 1ª subida | Administrador inicial (PIN de 4–6 dígitos) |
| `NODE_ENV` | — | `production` ativa cookie `SameSite=None; Secure` |
| `PORT` | — | Padrão `3000` (o Render define sozinho) |
| `LOGIN_RATE_LIMIT`, `SYNC_RATE_LIMIT` | — | Requisições por minuto por IP (padrão 10 e 120) |

Nunca comite o `.env`.

## Deploy no Render

1. Suba este repositório no GitHub.
2. No Render: **New → Blueprint** e selecione o repositório; o `render.yaml` cria o serviço web
   `mimo-shake-api` (build `npm ci && npx prisma generate && npm run build`; start
   `npx prisma migrate deploy && node dist/main.js`; health check em `/health`).
   Os segredos JWT são gerados automaticamente.
3. Preencha as variáveis marcadas como manuais:
   - `DATABASE_URL`: no painel do banco PostgreSQL já criado, copie a **Internal Database URL**
     (use a interna quando o serviço web está **na mesma região** do banco). A **External Database URL**
     só é necessária fora do Render ou em outra região e precisa de `?sslmode=require` no final.
   - `CORS_ORIGIN`: URL pública do frontend (sem barra no final).
   - `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_PIN`: o administrador criado na primeira subida.
     Depois do primeiro deploy, troque a senha pela tela de usuários; as variáveis não são mais usadas
     enquanto houver usuários.
4. Faça o deploy. As migrations rodam a cada start; confira `https://<serviço>.onrender.com/health`.
5. No frontend, configure `VITE_API_URL` com a URL do serviço.

Observação: no plano gratuito o serviço "dorme" após inatividade e a primeira requisição demora alguns
segundos — o PDV continua funcionando offline e sincroniza quando a API responder.

## Testes

```bash
npm test
```

Os testes de integração sobem um **PostgreSQL real descartável** com o pacote `embedded-postgres`
(baixa os binários do Postgres; funciona no Windows, Linux e macOS, sem Docker), aplicam as migrations
e exercitam a API com supertest: login/refresh, venda completa com baixa pela ficha técnica, idempotência
por `opId`, arredondamento por peso (750 g × R$ 29,90 = R$ 22,43), divergência rejeitada, estoque negativo
com resolução, desconto sem aprovação, cancelamento com estornos, fechamento de caixa, contas a pagar e relatórios.
Para usar um banco existente em vez do embutido: `TEST_DATABASE_URL=postgresql://... npm test`
(**o banco é apagado** a cada arquivo de teste).

Verificação de tipos: `npm run typecheck`.

## Estrutura

```
prisma/            schema.prisma + migrations
src/
  auth/            login, refresh rotativo, guard JWT + permissões
  users/ settings/ catalog/ stock/ cash/ sales/ sync/ conflicts/ payables/ reports/ audit/ health/
  bootstrap/       admin + catálogo inicial (startup e npm run seed)
  common/          dinheiro, datas (America/Sao_Paulo), PIN PBKDF2, validação zod, erros
test/              testes de integração (embedded-postgres) e unitários
```
