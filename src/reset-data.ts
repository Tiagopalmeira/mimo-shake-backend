/*
 * Zera os dados do sistema, mantendo os usuários ADMIN e as configurações.
 * Uso: `npm run db:reset -- --confirm=APAGAR`
 * Apaga: catálogo, estoque, vendas, caixas, financeiro, contas a pagar, fornecedores, sincronização,
 * conflitos, aparelhos, sessões (refresh tokens), auditoria e usuários que não são ADMIN.
 * Não há como desfazer.
 */
import './load-env';
import { PrismaClient } from '@prisma/client';

export const RESET_TABLES = [
  'refresh_tokens', 'devices',
  'recipe_quantities', 'recipe_items', 'product_variants', 'product_flavors', 'product_sizes',
  'stock_movements', 'stock_balances',
  'sale_payments', 'sale_items', 'sales', 'sale_counters',
  'cash_movements', 'cash_sessions',
  'financial_transactions',
  'installment_payments', 'payable_installments', 'payables', 'suppliers',
  'sync_operations', 'conflicts', 'audit_logs',
  'products', 'categories',
] as const;

export async function resetData(prisma: PrismaClient): Promise<{ keptAdmins: string[]; removedUsers: number }> {
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { email: true } });
  if (admins.length === 0) throw new Error('Nenhum usuário ADMIN encontrado — reset cancelado para não perder o acesso.');
  return prisma.$transaction(async (tx) => {
    // users não referencia nenhuma das tabelas abaixo, então o CASCADE não o alcança.
    await tx.$executeRawUnsafe(`TRUNCATE TABLE ${RESET_TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`);
    const removed = await tx.user.deleteMany({ where: { role: { not: 'ADMIN' } } });
    return { keptAdmins: admins.map((a) => a.email), removedUsers: removed.count };
  });
}

function dbHost(url: string | undefined): string {
  try {
    const u = new URL(url ?? '');
    return `${u.hostname}${u.pathname}`;
  } catch {
    return '(DATABASE_URL inválida)';
  }
}

async function main(): Promise<void> {
  if (!process.argv.includes('--confirm=APAGAR')) {
    console.error('Isto apaga TODOS os dados (menos usuários ADMIN e configurações) e não pode ser desfeito.');
    console.error(`Banco: ${dbHost(process.env.DATABASE_URL)}`);
    console.error('Para confirmar: npm run db:reset -- --confirm=APAGAR');
    process.exit(2);
  }
  const prisma = new PrismaClient();
  try {
    console.log(`Zerando dados em ${dbHost(process.env.DATABASE_URL)}…`);
    const r = await resetData(prisma);
    console.log(`Pronto. Usuários mantidos: ${r.keptAdmins.join(', ')}. Outros usuários removidos: ${r.removedUsers}.`);
    console.log('O catálogo ficou vazio e não será recriado automaticamente.');
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
