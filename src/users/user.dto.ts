import { User } from '@prisma/client';
import { permissionsOf } from '../common/permissions';

/** Representação pública do usuário (sem hashes). */
export function toUserDto(u: User) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    permissions: permissionsOf(u.role),
    active: u.active,
    hasPin: !!u.pinHash,
  };
}
