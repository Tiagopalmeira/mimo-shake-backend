import { PipeTransform } from '@nestjs/common';
import { z, ZodError, ZodIssue, ZodTypeAny } from 'zod';
import { AppError } from './errors';

function describeIssue(issue: ZodIssue): string {
  const field = issue.path.length ? issue.path.join('.') : 'corpo';
  switch (issue.code) {
    case 'invalid_type':
      return issue.received === 'undefined' ? `${field}: obrigatório` : `${field}: tipo inválido`;
    case 'too_small':
      return issue.type === 'string' ? `${field}: muito curto` : issue.type === 'array' ? `${field}: itens insuficientes` : `${field}: valor muito baixo`;
    case 'too_big':
      return issue.type === 'string' ? `${field}: muito longo` : issue.type === 'array' ? `${field}: itens demais` : `${field}: valor muito alto`;
    case 'invalid_enum_value':
      return `${field}: valor inválido (aceitos: ${issue.options.join(', ')})`;
    case 'invalid_string':
      return `${field}: formato inválido`;
    case 'unrecognized_keys':
      return `${field}: campos não permitidos (${issue.keys.join(', ')})`;
    case 'custom':
      return `${field}: ${issue.message}`;
    default:
      return `${field}: valor inválido`;
  }
}

export function zodToError(err: ZodError): AppError {
  const issues = err.issues.slice(0, 10).map(describeIssue);
  return new AppError(400, `Dados inválidos — ${issues.join('; ')}`, 'VALIDATION_ERROR', { issues });
}

export function parseOrThrow<T extends ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw zodToError(r.error);
  return r.data;
}

export class ZodPipe<T extends ZodTypeAny> implements PipeTransform {
  constructor(private readonly schema: T) {}
  transform(value: unknown): z.infer<T> {
    return parseOrThrow(this.schema, value);
  }
}

// ----- blocos reutilizáveis
export const zUuid = z.string().uuid();
export const zCents = z.number().int().min(0).max(1_000_000_000);
export const zQty = z.number().int().min(0).max(1_000_000_000);
export const zName = z.string().trim().min(1).max(120);
export const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data deve ser YYYY-MM-DD');
export const zLimit = (def: number, max: number) => z.coerce.number().int().min(1).max(max).default(def);

/** Pipe de parâmetro UUID com mensagem em pt-BR. */
export class UuidPipe implements PipeTransform {
  transform(value: unknown): string {
    const r = zUuid.safeParse(value);
    if (!r.success) throw new AppError(400, 'Identificador inválido.', 'INVALID_ID');
    return r.data;
  }
}
