import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Role } from '@prisma/client';
import type { Request } from 'express';
import type { Permission } from '../common/permissions';

export const IS_PUBLIC = 'isPublic';
export const PERMISSIONS_ALL = 'permissionsAll';
export const PERMISSIONS_ANY = 'permissionsAny';

/** Rota sem autenticação. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Exige todas as permissões listadas. */
export const RequirePermissions = (...p: Permission[]) => SetMetadata(PERMISSIONS_ALL, p);
/** Exige ao menos uma das permissões listadas. */
export const RequireAnyPermission = (...p: Permission[]) => SetMetadata(PERMISSIONS_ANY, p);

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  permissions: Permission[];
  active: boolean;
  deviceId: string | null;
  deviceCode: string | null;
  ip: string | null;
}

export type AuthedRequest = Request & { user?: AuthUser };

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  return req.user as AuthUser;
});
