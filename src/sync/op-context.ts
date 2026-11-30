import { User } from '@prisma/client';
import { Permission, hasPermission } from '../common/permissions';
import { Tx } from '../prisma/prisma.service';

/** Contexto de uma operação de sincronização sendo processada. */
export interface OpContext {
  opId: string;
  type: string;
  /** Horário em que a operação ocorreu no dispositivo (limitado ao horário do servidor). */
  occurredAt: Date;
  user: User;
  deviceId: string;
  deviceCode: string;
}

export interface OpOutcome {
  status: 'ACCEPTED' | 'REJECTED' | 'CONFLICT';
  error?: string;
  code?: string;
  data?: Record<string, unknown>;
}

/**
 * Confere se a ação foi aprovada: o próprio usuário tem a permissão, ou o aprovador informado
 * existe, está ativo e tem a permissão. Retorna o id de quem aprovou, ou null.
 */
export async function resolveApprover(
  tx: Tx,
  ctx: OpContext,
  approverId: string | null | undefined,
  permission: Permission,
): Promise<string | null> {
  if (approverId) {
    const approver = await tx.user.findUnique({ where: { id: approverId } });
    if (approver && approver.active && hasPermission(approver.role, permission)) return approver.id;
  }
  if (hasPermission(ctx.user.role, permission)) return ctx.user.id;
  return null;
}
