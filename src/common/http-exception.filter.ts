import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ThrottlerException } from '@nestjs/throttler';
import type { Response } from 'express';
import { AppError } from './errors';

const DEFAULT_MESSAGES: Record<number, string> = {
  400: 'Requisição inválida.',
  401: 'Não autenticado.',
  403: 'Você não tem permissão para esta ação.',
  404: 'Recurso não encontrado.',
  409: 'Conflito.',
  413: 'Requisição muito grande.',
  429: 'Muitas requisições. Aguarde um momento e tente novamente.',
  500: 'Erro interno do servidor.',
};

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    let status = 500;
    let body: Record<string, unknown> = { statusCode: 500, message: DEFAULT_MESSAGES[500] };

    if (exception instanceof ThrottlerException) {
      status = 429;
      body = { statusCode: 429, message: DEFAULT_MESSAGES[429], code: 'RATE_LIMITED' };
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const r = exception.getResponse();
      if (exception instanceof AppError && typeof r === 'object' && r !== null) {
        body = r as Record<string, unknown>;
      } else {
        // Exceções padrão do Nest (ex.: rota inexistente, JSON malformado): mensagem em pt-BR.
        body = { statusCode: status, message: DEFAULT_MESSAGES[status] ?? 'Erro na requisição.' };
      }
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') {
        status = 409;
        body = { statusCode: 409, message: 'Registro duplicado.', code: 'DUPLICATE' };
      } else if (exception.code === 'P2025') {
        status = 404;
        body = { statusCode: 404, message: 'Registro não encontrado.', code: 'NOT_FOUND' };
      } else if (exception.code === 'P2003') {
        status = 400;
        body = { statusCode: 400, message: 'Referência inválida.', code: 'INVALID_REFERENCE' };
      } else {
        this.logger.error(exception);
      }
    } else {
      this.logger.error(exception instanceof Error ? exception.stack ?? exception.message : String(exception));
    }
    res.status(status).json(body);
  }
}
