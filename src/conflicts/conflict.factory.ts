import { ConflictType, Prisma } from '@prisma/client';
import { Tx } from '../prisma/prisma.service';

export interface NewConflict {
  type: ConflictType;
  title: string;
  description: string;
  data: Record<string, unknown>;
  saleId?: string | null;
  movementId?: string | null;
  deviceId?: string | null;
  userId?: string | null;
}

export async function createConflict(tx: Tx, c: NewConflict) {
  return tx.conflict.create({
    data: {
      type: c.type,
      title: c.title,
      description: c.description,
      data: JSON.parse(JSON.stringify(c.data)) as Prisma.InputJsonValue,
      saleId: c.saleId ?? null,
      movementId: c.movementId ?? null,
      deviceId: c.deviceId ?? null,
      userId: c.userId ?? null,
    },
  });
}

export const CONFLICT_OPTIONS: Record<ConflictType, { key: string; label: string; hint: string }[]> = {
  NEGATIVE_STOCK: [
    { key: 'ADD_ENTRY', label: 'Lançar entrada', hint: 'Registra a entrada da quantidade informada e aplica a baixa da venda.' },
    { key: 'ACCEPT', label: 'Aceitar saldo negativo', hint: 'Aplica a baixa mesmo que o estoque fique negativo.' },
  ],
  DISCOUNT_WITHOUT_APPROVAL: [
    { key: 'APPROVE', label: 'Aprovar desconto', hint: 'Considera o desconto como autorizado.' },
    { key: 'REJECT', label: 'Reprovar desconto', hint: 'Marca o desconto como indevido; aparece no relatório.' },
  ],
  SALE_ON_CLOSED_SESSION: [{ key: 'ACK', label: 'Ciente', hint: 'A venda foi registrada na sessão já fechada.' }],
  PRICE_DIVERGENCE: [{ key: 'ACK', label: 'Ciente', hint: 'A venda foi aceita pelo preço cobrado no dispositivo.' }],
};
