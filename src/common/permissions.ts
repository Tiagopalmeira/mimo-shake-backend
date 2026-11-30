import { Role } from '@prisma/client';

export const PERMISSIONS = [
  'sale.create',
  'sale.discount',
  'sale.discount.approve',
  'sale.cancel',
  'cash.open',
  'cash.movement',
  'cash.close',
  'cash.approve',
  'catalog.manage',
  'stock.view',
  'stock.manage',
  'payables.manage',
  'reports.view',
  'users.manage',
  'settings.manage',
  'sync.resolve',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  ADMIN: PERMISSIONS,
  MANAGER: PERMISSIONS.filter((p) => p !== 'settings.manage'),
  CASHIER: ['sale.create', 'sale.discount', 'cash.open', 'cash.movement', 'cash.close', 'stock.view'],
  STOCK: ['stock.view', 'stock.manage'],
};

export function permissionsOf(role: Role): Permission[] {
  return [...ROLE_PERMISSIONS[role]];
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}
