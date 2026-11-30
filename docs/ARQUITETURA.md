# Mimo Shake — Arquitetura Técnica (Fase 1)

> PDV + ERP para sorveteria, Offline First, PWA, com sincronização online/offline.
> Status: **proposta para validação** — nenhuma implementação iniciada.
> Data: 30/11/2026

---

## 1. Diagnóstico do ambiente

| Item | Situação |
|---|---|
| `mimo-shake-frontend` (público) | Repositório vazio, sem commits |
| `mimo-shake-backend` (privado) | Repositório vazio, sem commits |
| Código existente | Nenhum — projeto inicia do zero |
| Ferramentas locais | Git disponível; GitHub CLI ausente; Node/Docker a verificar na Fase 2 |

Consequência: não há legado a preservar. As decisões abaixo definem a fundação.

> **Atenção de segurança:** o frontend é **público**. Nenhum segredo, URL interna,
> credencial ou regra sensível pode ir para esse repositório. Toda regra de
> negócio autoritativa fica no backend.

---

## 2. Stack recomendada

A stack sugerida no briefing é adequada. Ajustes e justificativas:

### Frontend (`mimo-shake-frontend`)
| Camada | Escolha | Motivo |
|---|---|---|
| Base | React 18 + TypeScript (strict) + Vite | Conforme sugerido |
| UI | Tailwind CSS + shadcn/ui | Componentes acessíveis e próprios (sem lock-in) |
| Estado de servidor | TanStack Query | Cache, retry, invalidação |
| Estado local de UI | Zustand | Carrinho e sessão do PDV, simples e persistível |
| Formulários | react-hook-form + Zod | Validação tipada, mesmo schema do contrato |
| Banco local | Dexie.js (IndexedDB) | Fonte de leitura offline + outbox |
| PWA | `vite-plugin-pwa` (Workbox) | Precache do app shell, manifest, atualização controlada |
| Decimal | `decimal.js` | Cálculos monetários e de peso sem float |
| Gráficos | Recharts | Dashboard |
| Testes | Vitest + Testing Library + Playwright | Unit, componente e E2E com modo offline |

### Backend (`mimo-shake-backend`)
| Camada | Escolha | Motivo |
|---|---|---|
| Framework | **NestJS** (em vez de Express puro) | Módulos, Guards (RBAC), Interceptors (auditoria), DI e testabilidade prontos — reduz código de infraestrutura num ERP com muitos módulos |
| ORM | Prisma + PostgreSQL 16 | Conforme sugerido; `Decimal` nativo; migrations |
| Validação | Zod (via `nestjs-zod`) | Mesmos schemas geram OpenAPI |
| Auth | JWT de acesso curto (15 min) + refresh token rotativo (cookie httpOnly) + **argon2id** | Padrão seguro; refresh revogável |
| Contrato | OpenAPI gerado → cliente tipado no frontend (`orval`) | Dois repositórios sem pacote compartilhado; o contrato é a fonte única |
| Rate limit | `@nestjs/throttler` | Login e sync |
| Logs | pino (JSON) | Estruturado, barato |
| Testes | Vitest/Jest + Supertest + **Testcontainers (Postgres real)** | Testes transacionais e de concorrência precisam de banco real |

### Infraestrutura (VPS Hostinger)
```
Internet ──HTTPS──▶ Nginx (TLS Let's Encrypt)
                     ├── /        → arquivos estáticos do PWA (build do frontend)
                     └── /api     → container NestJS
                                      └── PostgreSQL 16 (rede interna, sem porta pública)
                     backup: container cron → pg_dump diário + WAL/retain → cópia off-site (S3/B2)
```
Docker Compose com: `nginx`, `api`, `postgres`, `backup`. Migrations rodam no deploy (`prisma migrate deploy`).

---

## 3. Fluxo de dados

```mermaid
flowchart LR
  subgraph Dispositivo["Dispositivo (PWA)"]
    UI[UI React] -->|leitura| DX[(IndexedDB / Dexie)]
    UI -->|comando| CMD[Camada de comandos]
    CMD -->|1 transação local| DX
    CMD -->|grava operação| OB[(Outbox)]
    SE[Sync Engine<br/>Web Lock: 1 aba só] -->|lê pendentes| OB
    SE -->|aplica pull| DX
  end
  SE -->|POST /sync/push lote| API
  SE -->|GET /sync/pull?cursor| API
  SE -->|GET /health heartbeat| API
  subgraph Servidor
    API[NestJS] -->|transação| PG[(PostgreSQL)]
    API --> SO[(sync_operations<br/>idempotência)]
  end
```

Princípio central: **a UI nunca fala direto com a API para escrever.** Toda escrita
vira um *comando* que (1) atualiza o banco local otimisticamente e (2) grava uma
operação na outbox, na **mesma transação Dexie**. Isso vale online e offline — um
único caminho de código, sem "modo offline" separado.

Leituras de telas administrativas pesadas (relatórios históricos completos) podem
ir direto à API quando online; offline, mostram os dados locais com selo
"dados locais / não sincronizados".

---

## 4. Sincronização Offline First

### 4.1 Identidade
- Todo registro criado no cliente recebe **UUIDv7** gerado localmente (ordenável por tempo).
- Toda operação da outbox tem `operationId` (UUIDv7) próprio, `deviceId`, `userId`,
  `cashSessionId` (quando aplicável), `clientCreatedAt` e `type` (ex.: `sale.create`).
- Numeração de venda humana: offline não existe sequência global. Usa-se
  `T{terminal}-{seq local}` (ex.: `T02-000184`) no cupom; o servidor atribui o
  número global ao sincronizar. Os dois ficam guardados.

### 4.2 Outbox (cliente)
```
outbox: { operationId, type, payload, status: pending|sending|synced|failed|conflict,
          attempts, nextAttemptAt, lastError, createdAt }
```
- Persistida no IndexedDB → sobrevive a fechar o app/reiniciar o aparelho.
- `navigator.storage.persist()` solicitado na instalação para reduzir risco de remoção pelo navegador.
- Envio **em ordem** (FIFO por dispositivo), em lotes (ex.: 50). Uma operação
  dependente (pagamento de uma venda) nunca vai antes da sua venda.
- Backoff exponencial com jitter: 2s, 4s, 8s… até 5 min. Erros de validação
  (4xx de negócio) **não** são re-tentados: vão para `failed`/`conflict` e
  aparecem na tela "Pendências de sincronização".
- Só vira `synced` após resposta explícita do servidor com o `operationId`.
- Um **Web Lock** (`navigator.locks`) garante que só uma aba sincroniza.

### 4.3 Conectividade real
`navigator.onLine` é só uma dica. O estado "online" exige um `GET /api/health`
bem-sucedido (timeout 3s) — disparado no evento `online`, a cada 30s, e após
qualquer falha de rede. Estados exibidos:

| Indicador | Condição |
|---|---|
| 🟢 Online e sincronizado | heartbeat ok, outbox vazia |
| 🟡 Online com pendências | heartbeat ok, outbox com `pending` |
| 🔵 Sincronizando | lote em envio |
| ⚫ Offline | heartbeat falhou |
| 🔴 Falha de sincronização | operações em `failed` |
| 🟠 Conflito | operações em `conflict` (exige ação administrativa) |

### 4.4 Push (servidor)
`POST /sync/push` com lote de operações. Para **cada** operação:
1. Abre transação.
2. `INSERT INTO sync_operations (operation_id, …)` — chave única. Se já existe,
   **retorna o resultado gravado anteriormente** (idempotência total; reenvio nunca duplica).
3. Valida permissões do usuário **no momento da operação** e se o dispositivo
   está autorizado e não revogado.
4. Aplica as regras de negócio (venda → itens, pagamentos, entradas financeiras,
   movimentos de estoque, movimentos de caixa).
5. Grava auditoria e o resultado (`accepted | rejected | conflict`).
6. Commit. Resposta por operação, não "tudo ou nada" do lote.

### 4.5 Pull (servidor → cliente)
- Toda tabela de dados mestres (produtos, variantes, preços, adicionais, categorias,
  usuários do terminal, permissões, configurações, saldos de estoque) tem
  `version` e `change_seq` (bigint de uma sequência global do Postgres, atualizado
  em toda alteração).
- `GET /sync/pull?cursor=<último change_seq>` devolve tudo que mudou depois do cursor
  (incluindo exclusões lógicas). O cliente aplica e salva o novo cursor.
- O pull **nunca apaga** registros locais que ainda têm operação pendente na outbox.

### 4.6 Política de conflitos

| Cenário | Tratamento |
|---|---|
| Mesma venda enviada 2x | `operationId` único → 2º envio devolve o resultado original |
| Dois operadores vendendo ao mesmo tempo | Sem conflito: vendas são eventos independentes; estoque é soma de movimentos |
| Preço alterado enquanto terminal estava offline | Venda é aceita **pelo preço cobrado** (o dinheiro já foi recebido). Item guarda `priceVersion` usado; divergência gera alerta de auditoria, não rejeição |
| Produto editado em 2 dispositivos | Controle otimista: edição envia `baseVersion`. Se o servidor está em versão maior → `conflict`, a edição fica na fila de resolução (comparação lado a lado). Nunca sobrescreve silenciosamente |
| Estoque concorrente | Nunca se grava "quantidade = X". Só movimentos (`+/-`). Saldo = projeção atualizada na mesma transação |
| Venda offline que deixaria estoque negativo | Depende da configuração `negativeStockPolicy` (abaixo) |
| Usuário/dispositivo revogado enquanto offline | Operações após o horário de revogação → `conflict` para análise do administrador |
| Caixa fechado no servidor recebe venda atrasada | `conflict` — administrador decide reabrir/realocar |

`negativeStockPolicy` (configuração administrativa):
- `ALLOW` — aceita e registra saldo negativo.
- `ALLOW_AND_FLAG` — aceita, registra e gera alerta.
- `HOLD_FOR_REVIEW` *(padrão proposto)* — a venda e os pagamentos são aceitos
  (fato consumado: o cliente pagou), mas o **movimento de estoque** fica em estado
  de conflito até um gerente aprovar ou registrar ajuste/entrada.

Online, o PDV também valida estoque antes de finalizar, conforme a mesma política.

---

## 5. Autenticação offline e segurança local

1. **Registro de dispositivo:** um terminal novo é autorizado por um admin
   (online). Recebe `deviceId` e um segredo de dispositivo. Admin pode revogar.
2. **Login online:** senha → argon2id no servidor → tokens. No mesmo momento o
   cliente deriva um **verificador offline** `PBKDF2-SHA256(senha, salt, 600k)` via
   WebCrypto e guarda só o hash (nunca a senha).
3. **Login offline:** só para usuários que já logaram online **naquele dispositivo**;
   valida pelo verificador. Validade máxima configurável (proposta: 72h desde o
   último login online). Depois disso, exige conexão.
   **Sessão local:** quem entrou (online ou offline) e não tocou em "Sair" reabre o
   app sem internet direto na tela em que estava, sem digitar a senha, enquanto
   valer `offlineSessionHours` desde o último login/refresh online. Sem rede, com
   timeout ou 5xx o app **nunca** pede senha: as operações ficam na fila. Ao voltar
   a conexão o refresh é silencioso; só se o servidor recusar o refresh (401) aparece
   um aviso não bloqueante ("Entrar de novo") — o PDV segue vendendo e carrinho,
   fila e caixa ficam intactos. O servidor tolera reapresentar o refresh anterior
   por 3 min quando a resposta da rotação se perdeu na rede.
4. **Troca de operador no caixa:** PIN curto por usuário (verificador local
   separado), com bloqueio após 5 tentativas.
5. Permissões ficam em cache local para a UI, mas **toda operação é revalidada no
   servidor** no push.
6. Tokens de acesso não ficam em `localStorage`; refresh em cookie httpOnly +
   SameSite=Strict + verificação de origem (CSRF).
7. Limitação honesta: dados em IndexedDB são legíveis por quem tem acesso físico
   ao aparelho desbloqueado. Mitigação: não guardar dados além do necessário
   (ex.: sem dados financeiros históricos completos), limpeza no logout do
   dispositivo e bloqueio por revogação.

---

## 6. Regras de cálculo

- Dinheiro: `NUMERIC(14,2)` no banco; `decimal.js` no cliente; **nunca float**.
- Quantidades/peso: `NUMERIC(14,3)` (kg com 3 casas = grama).
- Arredondamento: **meio para cima (ROUND_HALF_UP)** por item.
  `0,750 kg × R$ 29,90 = 22,425 → R$ 22,43` (o arredondamento bancário daria 22,42 —
  confirmar que half-up é o desejado).
- Desconto no pedido, em % ou R$, sempre digitado (sem valores prontos), com motivo
  obrigatório; acima do limite configurável (padrão 10%) exige PIN de gerente.
  Distribuído proporcionalmente entre itens; o centavo residual vai ao último item.
- Valor pago é sempre digitado pelo operador (sem atalhos de valor); troco/falta
  calculados na hora.
- Ficha técnica por variação: insumos × quantidade por tamanho; insumo "sorvete do
  sabor" resolve para o sorvete base do sabor vendido. Cada venda gera os
  `stock_movements` dos insumos (copo, tampa, canudo, leite, sorvete…).
- O servidor **recalcula** totais na sincronização; divergência de cálculo →
  `rejected` (indica bug ou adulteração).

---

## 7. Modelagem inicial do banco

Convenções: PK `uuid` (v7), `created_at`, `updated_at`, `version int`,
`change_seq bigint` em dados mestres, `deleted_at` (exclusão lógica). Vendas,
pagamentos e movimentos financeiros/estoque são **imutáveis**: correções só por
cancelamento/estorno.

Ajustes de normalização em relação à lista do briefing:
- `FinancialEntries` + `FinancialExits` → **uma** tabela `financial_transactions`
  com `direction IN|OUT` (relatórios e saldo mais simples; mesmos campos).
- `UnitsOfMeasurement` → enum (`UN, KG, G, L, ML`) + fator de conversão; tabela só
  se surgir unidade customizada.
- `Products` vende-se sempre via `ProductVariants` (todo produto tem ao menos uma
  variante "padrão"); milkshake 300 ml/500 ml = variantes com preço próprio.
- Variações: produto → grupos de opção (ex.: **Tamanho** define preço base, **Sabor** pode ter acréscimo) → combinações geradas em `product_variants`, cada uma podendo ser desativada.
- **Acompanhamentos não são cobrados à parte** (decidido em 30/11): vão na balança junto com o sorvete. Não há `addons` pagos na venda; o consumo deles no estoque é por saída diária/inventário.
- `StockBalances` = projeção mantida transacionalmente a partir de `stock_movements`.

```mermaid
erDiagram
  users ||--o{ user_roles : ""
  roles ||--o{ user_roles : ""
  roles ||--o{ role_permissions : ""
  permissions ||--o{ role_permissions : ""
  users ||--o{ user_permissions : "override individual"

  categories ||--o{ products : ""
  products ||--o{ product_variants : ""
  product_variants ||--o| product_recipes : "ficha técnica"
  product_recipes ||--o{ recipe_ingredients : ""
  products ||--o{ recipe_ingredients : "ingrediente"
  addon_groups ||--o{ addons : ""
  products }o--o{ addon_groups : "product_addon_groups"

  cash_registers ||--o{ cash_sessions : ""
  devices ||--o{ cash_sessions : ""
  cash_sessions ||--o{ cash_movements : ""
  cash_sessions ||--o{ sales : ""
  customers ||--o{ sales : ""
  sales ||--o{ sale_items : ""
  sale_items ||--o{ sale_item_addons : ""
  sales ||--o{ sale_payments : ""
  payment_methods ||--o{ sale_payments : ""
  sale_payments ||--o| financial_transactions : "gera"

  suppliers ||--o{ purchases : ""
  purchases ||--o{ purchase_items : ""
  purchases ||--o| accounts_payable : "gera"
  accounts_payable ||--o{ payable_installments : ""
  payable_installments ||--o{ installment_payments : ""
  customers ||--o{ accounts_receivable : ""
  accounts_receivable ||--o{ receivable_installments : ""

  products ||--o{ stock_movements : ""
  products ||--|| stock_balances : ""

  devices ||--o{ sync_operations : ""
  users ||--o{ audit_logs : ""
```

### Tabelas principais (campos-chave)

**Acesso**
- `users` (name, email, password_hash argon2id, pin_hash, active, last_login_at)
- `roles` (name, is_system) · `permissions` (code ex.: `sale.discount`, `cash.close`)
- `user_roles`, `role_permissions`, `user_permissions` (grant/deny individual)
- `devices` (name, terminal_code, status `pending|active|revoked`, revoked_at, last_seen_at)

**Catálogo**
- `categories` (name, sort, active)
- `products` (name, description, category_id, internal_code UQ, barcode UQ null,
  sale_unit, stock_unit, is_sellable, is_stockable, stock_control `NONE|ITEM|RECIPE`,
  min_stock, cost, photo_url, active)
- `product_variants` (product_id, name ex. "500 ml", price NUMERIC, price_version, active)
- `addon_groups` (name, min, max) · `addons` (group_id, name, price, product_id opcional para baixa de estoque)
- `product_recipes` (variant_id) · `recipe_ingredients` (recipe_id, ingredient_product_id, quantity, unit)

**Vendas e caixa**
- `cash_registers` (name) · `cash_sessions` (register_id, device_id, opened_by,
  opened_at, opening_amount, closed_by, closed_at, expected_*, counted_*, status)
- `cash_movements` (session_id, type `SALE|SUPPLY|WITHDRAWAL(sangria)|ENTRY|EXIT|REFUND`, method_id, amount, reference)
- `sales` (local_number, global_number, device_id, session_id, operator_id,
  customer_id, subtotal, discount, total, status `COMPLETED|CANCELLED`,
  client_created_at, server_received_at, operation_id UQ)
- `sale_items` (sale_id, variant_id, quantity NUMERIC(14,3), unit_price, price_version,
  discount, total, snapshot de nome)
- `sale_item_addons` (sale_item_id, addon_id, quantity, unit_price, total)
- `sale_payments` (sale_id, method_id, amount, change_amount, status, external_ref)
- `payment_methods` (name, type `CASH|PIX|DEBIT|CREDIT|OTHER`, active)
- `sale_cancellations` (sale_id, reason, user_id, authorized_by) → gera estornos

**Financeiro**
- `financial_transactions` (direction, amount, category_id, method_id, occurred_at,
  responsible_id, origin `SALE|PAYABLE|RECEIVABLE|MANUAL|REVERSAL`, origin_id, notes,
  reversed_by_id)
- `financial_categories` (name, direction)
- `accounts_payable` (supplier_id, purchase_id, description, total, status)
- `payable_installments` (payable_id, number, due_date, amount, interest, fine, discount, paid_amount, status)
- `installment_payments` (installment_id, amount, paid_at, method_id, user_id, financial_transaction_id)
- `accounts_receivable` / `receivable_installments` / `receivable_payments` (simétrico)

**Compras e estoque**
- `suppliers` (name, document CNPJ/CPF, contacts, active)
- `purchases` (supplier_id, status `DRAFT|ORDERED|RECEIVED|PARTIAL|CANCELLED`, payment_terms, total)
- `purchase_items` (purchase_id, product_id, quantity, unit_cost, received_quantity)
- `stock_movements` (product_id, type `PURCHASE_IN|SALE_OUT|RECIPE_OUT|ADJUST|LOSS|EXPIRED|INVENTORY|REVERSAL`,
  quantity (+/-), unit_cost, reference_type, reference_id, status `APPLIED|PENDING_REVIEW`, user_id)
- `stock_balances` (product_id PK, quantity, avg_cost, updated_at)
- `inventories` / `inventory_counts` (contagem e ajuste gerado)

**Sistema**
- `audit_logs` (user_id, device_id, action, entity, entity_id, before jsonb, after jsonb, ip, at) — só INSERT
- `sync_operations` (operation_id PK, device_id, user_id, type, status, result jsonb,
  error, client_created_at, processed_at)
- `system_settings` (key, value jsonb, version) — ex.: `negativeStockPolicy`, `offlineSessionHours`

Garantias no banco: `CHECK (amount > 0)`, FKs restritivas, índices em
`(session_id)`, `(client_created_at)`, `(product_id, created_at)` de movimentos,
`(due_date, status)` de parcelas; usuário da aplicação **sem permissão de DELETE**
nas tabelas imutáveis.

---

## 8. Plano de execução (prioridades e dependências)

Ajuste importante em relação ao briefing: o **núcleo de sincronização (outbox +
idempotência) vai para a Fase 2**, não a Fase 8. Se os módulos forem escritos
primeiro com chamadas diretas à API, todos teriam de ser reescritos depois.

| Fase | Entregas | Depende de |
|---|---|---|
| **2 — Fundação** | Repos configurados (lint, TS strict, CI), Docker Compose, Prisma + migrations, auth (argon2id, JWT, refresh), RBAC, registro de dispositivo, PWA shell, Dexie, **outbox + `/sync/push` + `/sync/pull` + heartbeat + indicador**, auditoria base | 1 |
| **3 — Cadastros** | Categorias, produtos, variantes, adicionais, fornecedores, clientes, usuários/perfis, formas de pagamento, configurações | 2 |
| **5 — PDV** *(antecipada)* | Abertura de caixa, carrinho, venda por kg e unidade, adicionais, desconto com permissão, pagamentos combinados, cancelamento — **offline completo** | 3 |
| **7 — Caixa** | Sangria, suprimento, fechamento com conferência por forma, histórico | 5 |
| **4 — Estoque** | Movimentos, baixa automática, ficha técnica, compras, recebimento, inventário, política de negativo | 3 (baixa: 5) |
| **6 — Financeiro** | Entradas/saídas, contas a pagar/receber, parcelas, pagamento parcial, juros/multa | 3, 4 (compras) |
| **8 — Sync avançado** | Tela de conflitos e resolução, monitoramento, testes de caos de rede | 2–7 |
| **9 — Relatórios/Dashboard** | KPIs, gráficos, 16 relatórios, export PDF/Excel | 5–7 |
| **10 — Homologação** | E2E, testes offline reais em dispositivos, segurança, backup/restore testado, deploy | todas |

Sugestão de ordem: 2 → 3 → 5 → 7 → 4 → 6 → 8 → 9 → 10. Assim o PDV vendável
(o que gera valor no dia a dia) existe cedo.

---

## 9. Riscos técnicos

| Risco | Impacto | Mitigação |
|---|---|---|
| **Obrigação fiscal (NFC-e / SAT)** — o briefing não menciona emissão fiscal, que é obrigatória para varejo no Brasil | **Alto** (legal) | Decidir já: integrar emissor (ex.: Focus NFe, NFE.io, PlugNotas) ou declarar fora do escopo. NFC-e tem **contingência offline** própria com prazos — afeta o design da venda |
| Remoção de dados do IndexedDB pelo navegador (especialmente iOS/Safari) | Alto | `storage.persist()`, alerta se pendências > X horas, recomendar Chrome/Edge em Android/Windows para terminais |
| Background Sync não existe no Safari | Médio | Sync no primeiro plano (intervalo + eventos); não depender de SW em background |
| Integração com balança (**opcional**, decidido em 30/11) | Baixo | Peso digitado manualmente é o fluxo padrão. Interface `ScaleProvider` preparada; se ativada no futuro: Web Serial API (só Chromium desktop) ou agente local |
| Pagamento por cartão/PIX sem integração (TEF/PIX API) | Médio | Primeira versão: confirmação manual do operador, registrada como tal. Integração futura via `PaymentProvider` |
| Múltiplas abas/janelas do PDV | Médio | Web Locks para sync; aviso de aba duplicada |
| Relógio do dispositivo errado | Médio | Guardar `client_created_at` e `server_received_at`; detectar desvio no heartbeat e alertar |
| Atualização do PWA durante uma venda | Médio | Atualização só por prompt e fora de venda em andamento; migrations do Dexie versionadas |
| VPS única = ponto único de falha | Médio | Backup off-site diário testado; PDV continua vendendo offline se a VPS cair |

---

## 10. Decisões pendentes (preciso de resposta)

1. **Fiscal:** emitir NFC-e agora, depois, ou nunca neste sistema?
2. **Lojas:** uma única loja ou previsão de múltiplas unidades (multi-tenant/multi-loja)?
3. **Política de estoque negativo padrão:** `HOLD_FOR_REVIEW` está ok?
4. **Arredondamento:** meio para cima (22,425 → 22,43) confirmado?
5. **Validade do login offline:** 72h está ok?
6. ~~Balança~~ — **decidido:** opcional; peso digitado é o padrão.
7. **Dispositivos:** quais terminais (PC Windows, tablet Android, iPad)?
8. **Domínio** para HTTPS na VPS.
