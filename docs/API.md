# Mimo Shake — Contrato da API (v1)

Fonte única de verdade entre `mimo-shake-backend` e `mimo-shake-frontend`.
Qualquer mudança aqui deve ser replicada nos dois repositórios.

## Convenções

- JSON, UTF-8. Base URL: `VITE_API_URL` no frontend (ex.: `https://mimo-shake-api.onrender.com`). Sem prefixo `/api`.
- **Dinheiro: inteiro em centavos** (`...Cents`). Nunca float.
- **Quantidades de estoque: inteiro na unidade base** — `UN` (unidade), `G` (grama), `ML` (mililitro).
  A UI exibe `G` como kg e `ML` como L quando conveniente.
- Peso vendido (produto `WEIGHT`): `quantity` = gramas (inteiro).
- IDs: UUID. Entidades criadas offline (vendas, pagamentos, movimentos, sessões de caixa, operações) têm o UUID gerado **no cliente**.
- Datas: ISO 8601 UTC. "Dia" de negócio = fuso `America/Sao_Paulo`.
- Erros: `{ "statusCode": 400, "message": "texto legível em pt-BR", "code": "CODIGO_OPCIONAL" }`.
- Auth: `Authorization: Bearer <accessToken>` (JWT, 15 min). Refresh token em cookie httpOnly `rt`
  (`SameSite=None; Secure` em produção, `Lax` sem `Secure` em dev), `path=/auth`. Frontend usa `credentials: 'include'`.

## Enums

```
Role               = ADMIN | MANAGER | CASHIER | STOCK
ProductKind        = SELLABLE | SUPPLY          // SUPPLY = insumo/embalagem, não aparece no PDV
SaleType           = UNIT | WEIGHT              // WEIGHT = preço por kg, quantity em gramas
Unit               = UN | G | ML
PaymentMethod      = CASH | PIX | DEBIT | CREDIT
PayableMethod      = PIX | CASH | TRANSFER | BOLETO
StockMovementType  = PURCHASE_IN | MANUAL_IN | SALE_OUT | LOSS | COUNT_ADJUST | REVERSAL
StockMovementStatus= APPLIED | PENDING_REVIEW
CashMovementType   = OPENING | SALE | SANGRIA | SUPRIMENTO | REFUND
CashSessionStatus  = OPEN | CLOSED
SaleStatus         = COMPLETED | CANCELLED
OpResultStatus     = ACCEPTED | REJECTED | CONFLICT     // reenvio devolve o resultado original + "duplicate": true
ConflictType       = NEGATIVE_STOCK | DISCOUNT_WITHOUT_APPROVAL | SALE_ON_CLOSED_SESSION | PRICE_DIVERGENCE
ConflictStatus     = OPEN | RESOLVED
NegativeStockPolicy= ALLOW | ALLOW_AND_FLAG | HOLD_FOR_REVIEW
```

## Permissões

```
sale.create  sale.discount  sale.discount.approve  sale.cancel
cash.open  cash.movement  cash.close  cash.approve
catalog.manage  stock.view  stock.manage  payables.manage
reports.view  users.manage  settings.manage  sync.resolve
```

| Role | Permissões |
|---|---|
| ADMIN | todas |
| MANAGER | todas exceto `settings.manage` |
| CASHIER | `sale.create sale.discount cash.open cash.movement cash.close stock.view` |
| STOCK | `stock.view stock.manage` |

Aprovações (PIN de gerente): desconto acima de `discountApprovalPercent` → `sale.discount.approve`;
cancelamento de venda → `sale.cancel`; sangria e fechamento com diferença → `cash.approve`.
O PIN é verificado no dispositivo (inclusive offline) com o verificador PBKDF2 enviado no `/sync/pull`;
a operação leva `approverId`. O servidor confere se o aprovador existe, está ativo e tem a permissão; grava auditoria.

## Health

`GET /health` (público) → `{ "ok": true, "time": "<iso>" }`

## Auth

`POST /auth/login` `{ email, password, deviceName, deviceId? }`
→ `{ accessToken, user: User, device: Device }` + cookie `rt`.
Se `deviceId` existe e está `ACTIVE`, é reutilizado; se não existe, é criado `ACTIVE` com `code` sequencial (`T01`, `T02`…).
Dispositivo `REVOKED` → 403 `DEVICE_REVOKED`.

`POST /auth/refresh` (cookie) → `{ accessToken, user }` · `POST /auth/logout` → 204 · `GET /auth/me` → `User`

```
User   = { id, name, email, role, permissions: string[], active }
Device = { id, name, code, status: "ACTIVE"|"REVOKED", lastSeenAt }
```

## Usuários (`users.manage`)

`GET /users` → `User[]` · `POST /users` `{ name, email, password, role, pin? }` · `PATCH /users/:id` `{ name?, role?, active?, password?, pin? }`
PIN: 4–6 dígitos.

## Configurações

`GET /settings` (autenticado) · `PUT /settings` (`settings.manage`)
```
Settings = { storeName, negativeStockPolicy, discountApprovalPercent /*10*/, offlineSessionHours /*72*/ }
```

## Catálogo

`GET /categories` · `POST /categories` `{ id?, name, sort }` · `PATCH /categories/:id` (`catalog.manage`)

`GET /products?kind=SELLABLE|SUPPLY` → `Product[]` · `GET /products/:id`
`POST /products` `ProductInput` · `PUT /products/:id` `ProductInput & { version }` (`catalog.manage`)
`PUT` com `version` diferente da atual → 409 `VERSION_CONFLICT` (devolve o produto atual em `current`).

```
Product = {
  id, name, categoryId, kind, saleType, unit,
  priceCents,          // UNIT sem tamanhos: preço da unidade. WEIGHT: preço por kg. 0 para SUPPLY.
  costCents,           // SUPPLY: custo por UN, por kg (G) ou por L (ML).
  minStock,            // unidade base
  trackStock,          // SELLABLE UNIT sem receita (ex.: água): baixa o próprio produto
  weightSupplyId,      // WEIGHT: de qual insumo saem os gramas vendidos (pode ser null)
  askFlavor, active, sort, version, updatedAt,
  sizes:   [{ id, name, priceCents, sort, active }],
  flavors: [{ id, name, extraCents, baseSupplyId, sort, active }],   // baseSupplyId = sorvete base do sabor
  variants:[{ id, sizeId, flavorId, active, priceCents }],           // priceCents = size.priceCents + flavor.extraCents
  recipe:  [{ id, supplyId /* null = "sorvete do sabor" → flavor.baseSupplyId */, quantities: { [sizeId | "default"]: number } }]
           // a chave do tamanho vendido vale; sem ela, vale "default" (ex.: tampa e canudo iguais em todo tamanho)
}
ProductInput = Product sem { version, updatedAt, variants[].priceCents }. Variantes: o servidor gera todas as combinações
size×flavor (ou uma única com sizeId/flavorId null), preservando `id` e `active` das existentes pela chave (sizeId, flavorId);
o cliente pode mandar `variants: [{ sizeId, flavorId, active }]` para desligar combinações.
```

## Estoque

`GET /stock` (`stock.view`) → `[{ productId, name, unit, quantity, minStock, avgDailyUse, categoryName, usedIn: string[] }]`
`GET /stock/:productId/movements?limit=50` → `[{ id, type, quantity, status, reason, userName, createdAt, reference }]`
`POST /stock/movements` (`stock.manage`) `{ id, productId, type: "MANUAL_IN"|"LOSS"|"COUNT_ADJUST", quantity, reason?, unitCostCents? }`
— `COUNT_ADJUST.quantity` = quantidade contada (absoluta); o servidor grava a diferença. Também pode chegar como operação de sync.

## Sincronização

`GET /sync/pull` (autenticado) → snapshot completo (o catálogo é pequeno; sem cursor incremental na v1):
```
{
  serverTime,
  settings: Settings,
  categories: Category[],
  products: Product[],                 // SELLABLE e SUPPLY, só ativos + os inativos referenciados
  approvers: [{ userId, name, permissions, pin: { salt, hash, iterations } | null }],  // PBKDF2-SHA256, base64
  openSession: CashSession | null      // sessão aberta deste dispositivo
}
```

`POST /sync/push` `{ deviceId, operations: Operation[] }` → `{ results: [{ opId, status, duplicate?, error?, data? }] }`
Processamento em ordem; cada operação em transação própria; `opId` único global (idempotência).

```
Operation = { opId, type, createdAt, userId, payload }

type "cash.open"     payload { sessionId, registerName, openingCents }
type "cash.movement" payload { movementId, sessionId, type: "SANGRIA"|"SUPRIMENTO", amountCents, reason, approverId? }
type "cash.close"    payload { sessionId, countedCashCents, checks: { pix, debit, credit }, justification?, approverId? }
                     // checks = centavos de PIX/débito/crédito conferidos pelo operador (inteiros, não booleanos)
type "sale.create"   payload {
  saleId, sessionId, localNumber,          // ex.: "T02-000184"
  items: [{ itemId, productId, variantId, quantity, unitPriceCents, totalCents, description }],
  subtotalCents, discountCents, totalCents,
  discount: { type: "PERCENT"|"AMOUNT", value, reason, approverId? } | null,
  payments: [{ paymentId, method, amountCents, receivedCents?, changeCents? }]
}
type "sale.cancel"   payload { saleId, reason, approverId }
type "stock.movement" payload { movementId, productId, type, quantity, reason? }
```

Regras do servidor em `sale.create`:
1. Recalcula itens (WEIGHT: `round_half_up(gramas × preçoKg / 1000)`), subtotal, desconto, total; soma de pagamentos = total.
   Divergência de cálculo → `REJECTED`.
2. Preço unitário diferente do atual (venda offline com preço antigo) → `ACCEPTED` + conflito informativo `PRICE_DIVERGENCE`.
3. Gera: `Sale`, `SaleItem`, `SalePayment`, `FinancialTransaction` (IN, por pagamento), `CashMovement` SALE (só CASH, líquido do troco),
   e `StockMovement` SALE_OUT pela receita (ou `weightSupplyId`, ou o próprio produto se `trackStock`).
4. Estoque ficaria negativo → conforme `negativeStockPolicy`; padrão `HOLD_FOR_REVIEW`: movimento `PENDING_REVIEW` + conflito `NEGATIVE_STOCK`.
   A venda e os pagamentos **sempre** são aceitos.
5. Desconto acima do limite sem `approverId` válido → aceita + conflito `DISCOUNT_WITHOUT_APPROVAL`.
6. Sessão de caixa já fechada → aceita + conflito `SALE_ON_CLOSED_SESSION`.
7. Número global `YYYY-NNNNNN` atribuído pelo servidor, devolvido em `data.number`.
   Resultado: `status: "ACCEPTED"`, `data: { saleId, number, conflicts: ConflictType[] }`. Com `conflicts` não vazio a venda
   foi aceita com pendência (regras 2, 4, 5, 6): o aparelho a mostra como "aceita · precisa de decisão".

`GET /sync/devices` (`sync.resolve`) → `[{ id, name, code, status, lastSeenAt, lastPushAt }]`
`PATCH /sync/devices/:id` `{ status }` (revogar/reativar)

## Conflitos (`sync.resolve`)

`GET /conflicts?status=OPEN` → `[{ id, type, status, title, description, data, deviceCode, userName, createdAt, options: [{ key, label, hint }] }]`
`POST /conflicts/:id/resolve` `{ option, quantity? , note? }`

| Tipo | Opções |
|---|---|
| NEGATIVE_STOCK | `ADD_ENTRY` (com `quantity`: lança MANUAL_IN e aplica o movimento) · `ACCEPT` (aplica negativo) |
| DISCOUNT_WITHOUT_APPROVAL | `APPROVE` · `REJECT` (marca como indevido; aparece no relatório) |
| SALE_ON_CLOSED_SESSION | `ACK` |
| PRICE_DIVERGENCE | `ACK` |

## Caixa

`GET /cash/sessions?status=OPEN|CLOSED&limit=20` (`cash.open` ou `reports.view`) → `CashSession[]`
`GET /cash/sessions/:id/summary` → 
```
{ session: CashSession, salesCount, salesByMethod: { CASH, PIX, DEBIT, CREDIT }, discountsCents, discountsCount,
  movements: [{ id, type, amountCents, reason, userName, createdAt }],
  expectedCashCents | null  // null para CASHIER enquanto OPEN (contagem às cegas)
}
CashSession = { id, registerName, deviceId, deviceCode, openedById, openedByName, openedAt, openingCents, status,
                closedAt, countedCashCents, expectedCashCents, differenceCents, justification }
```

## Contas a pagar (`payables.manage`)

`GET /suppliers` · `POST /suppliers` `{ id?, name, document?, phone? }`
`GET /payables?filter=late|week|open|paid` → `Installment[]`
`POST /payables` `{ id, supplierId?, supplierName?, description, totalCents, firstDueDate: "YYYY-MM-DD", installments }`
— divide em parcelas mensais; o centavo residual vai na última. **Não** gera saída financeira.
`POST /payables/installments/:id/payments` `{ paymentId, amountCents, feesCents, method: PayableMethod, paidAt? }`
— `feesCents` (juros/multa) soma ao devido; gera `FinancialTransaction` OUT; `amountCents` ≤ aberto + fees.
```
Installment = { id, payableId, supplierName, description, number, count, dueDate, amountCents, feesCents,
                paidCents, openCents, status: "OPEN"|"PARTIAL"|"PAID", daysToDue, payments: [{ id, amountCents, method, paidAt, userName }] }
```
`GET /payables/summary` → `{ late: { count, cents }, week: { count, cents }, open: { count, cents }, paid: { count } }`

## Relatórios (`reports.view`)

`GET /reports/dashboard?period=today|week|month` →
```
{ period, label,
  kpis: { revenueCents, salesCount, avgTicketCents, receivedCents, expensesPaidCents, cashDiffCents, revenueChangePct },
  chart: { title, unit: "count"|"cents", points: [{ label, value }] },
  paymentMix: [{ method, cents, pct }],
  topProducts: [{ name, qtyLabel, cents }],
  result: { revenueCents, cogsCents, expensesPaidCents, grossProfitCents, netCents },
  attention: { latePayables: { count, cents }, lowStockCount, openConflicts, insightsYesterday } }
```

`GET /reports/daily?date=YYYY-MM-DD` →
```
{ date, closedAt,
  summary: { revenueCents, salesCount, avgTicketCents, grossProfitCents, grossMarginPct, cashDiffCents,
             vsLastWeek: { revenuePct, salesDelta, avgTicketDeltaCents } },
  insights: [{ severity: "URGENT"|"HIGH"|"MEDIUM", title, evidence, action, metric? }],
  positives: string[],
  byHour: [{ hour, count, cents }],
  byProduct: [{ name, qtyLabel, cents, costCents, marginPct }],
  byOperator: [{ name, salesCount, cents, cancellations, discountsCents }],
  payments: [{ method, cents, pct }],
  toBuy: [{ productId, name, quantityLabel, daysLeft }] }
```
Regras de insights (determinísticas, sem IA): estoque zerado no dia com vendas perdidas estimadas pela média das 4 semanas;
concentração no pico (≥35% das vendas em 2h); queda do peso médio do self-service vs 4 semanas; variação com poucas vendas em 7 dias;
diferenças de caixa no mês; cancelamentos por operador; descontos acima da média; descontos reprovados.

## Auditoria

`GET /audit?limit=100&entity=` (`users.manage`) → `[{ id, userName, deviceCode, action, entity, entityId, before, after, createdAt }]`
