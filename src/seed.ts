/* Executa a mesma inicialização do startup: `npm run seed`. */
import './load-env';
import { PrismaClient } from '@prisma/client';
import { bootstrapDatabase } from './bootstrap/seed-data';

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    await bootstrapDatabase(prisma, process.env, { log: (m) => console.log(m), warn: (m) => console.warn(m) }, { forceCatalog: true });
    console.log('Seed concluído.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
