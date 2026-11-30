import { HttpException } from '@nestjs/common';

/** Erro HTTP no formato do contrato: { statusCode, message, code? } (+ campos extras opcionais). */
export class AppError extends HttpException {
  constructor(status: number, message: string, code?: string, extra?: Record<string, unknown>) {
    super({ statusCode: status, message, ...(code ? { code } : {}), ...(extra ?? {}) }, status);
  }
}

export const badRequest = (message: string, code?: string) => new AppError(400, message, code);
export const unauthorized = (message = 'Não autenticado.', code?: string) => new AppError(401, message, code);
export const forbidden = (message = 'Você não tem permissão para esta ação.', code = 'FORBIDDEN') =>
  new AppError(403, message, code);
export const notFound = (message = 'Registro não encontrado.', code = 'NOT_FOUND') => new AppError(404, message, code);
export const conflict = (message: string, code?: string, extra?: Record<string, unknown>) =>
  new AppError(409, message, code, extra);

/** Rejeição de negócio de uma operação de sync (vira status REJECTED, não HTTP). */
export class OpRejection extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly status: 'REJECTED' | 'CONFLICT' = 'REJECTED',
  ) {
    super(message);
  }
}
