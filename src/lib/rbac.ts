import type {
  AppRoute,
  EffectiveRole,
  RolePermissions,
  UserRole,
} from '../types/erp';

export function emailToMemberKey(email: string): string {
  return email
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .slice(0, 80);
}

export function buildInviteId(storeId: string, memberKey: string): string {
  return `${storeId.slice(0, 40)}_${memberKey.slice(0, 80)}`;
}

export const ROLE_LABELS: Record<EffectiveRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  manager: 'Manager',
  cashier: 'Cashier',
  warehouse: 'Warehouse',
  viewer: 'Viewer',
};

export const ROLE_DESCRIPTIONS: Record<UserRole, string> = {
  admin: 'Full store access and can manage staff accounts (except other admins).',
  manager: 'Daily operations, pricing, expenses, refunds, and financial reports.',
  cashier: 'POS checkout, cash shifts, customer lookup, and receipts.',
  warehouse: 'Products catalog, inventory FIFO adjustments, purchases, and suppliers.',
  viewer: 'Read-only visibility into dashboards, sales, catalog, and reports.',
};

export const ALL_PERMISSION_KEYS: (keyof RolePermissions)[] = [
  'pos',
  'sales',
  'refund',
  'products',
  'inventory',
  'pricing',
  'purchases',
  'expenses',
  'shifts',
  'customers',
  'suppliers',
  'reports',
  'importBackup',
  'audit',
  'settings',
  'users',
];

export const PERMISSION_LABELS: Record<keyof RolePermissions, string> = {
  pos: 'POS Checkout',
  sales: 'Sales History',
  refund: 'Process Refunds',
  products: 'Manage Products',
  inventory: 'Inventory & FIFO',
  pricing: 'Pricing Engine',
  purchases: 'Purchases (PO)',
  expenses: 'Operating Expenses',
  shifts: 'Cash Register Shifts',
  customers: 'Customers',
  suppliers: 'Suppliers',
  reports: 'Financial Reports',
  importBackup: 'Import & Backup',
  audit: 'Audit Trail',
  settings: 'Store Settings',
  users: 'User Control',
};

export const OWNER_PERMISSIONS: RolePermissions = {
  pos: true,
  sales: true,
  refund: true,
  products: true,
  inventory: true,
  pricing: true,
  purchases: true,
  expenses: true,
  shifts: true,
  customers: true,
  suppliers: true,
  reports: true,
  importBackup: true,
  audit: true,
  settings: true,
  users: true,
};

export const ROLE_DEFAULT_PERMISSIONS: Record<UserRole, RolePermissions> = {
  admin: { ...OWNER_PERMISSIONS },
  manager: {
    pos: true,
    sales: true,
    refund: true,
    products: true,
    inventory: true,
    pricing: true,
    purchases: true,
    expenses: true,
    shifts: true,
    customers: true,
    suppliers: true,
    reports: true,
    importBackup: false,
    audit: true,
    settings: false,
    users: false,
  },
  cashier: {
    pos: true,
    sales: true,
    refund: false,
    products: false,
    inventory: false,
    pricing: false,
    purchases: false,
    expenses: false,
    shifts: true,
    customers: true,
    suppliers: false,
    reports: false,
    importBackup: false,
    audit: false,
    settings: false,
    users: false,
  },
  warehouse: {
    pos: false,
    sales: false,
    refund: false,
    products: true,
    inventory: true,
    pricing: false,
    purchases: true,
    expenses: false,
    shifts: false,
    customers: false,
    suppliers: true,
    reports: false,
    importBackup: false,
    audit: false,
    settings: false,
    users: false,
  },
  viewer: {
    pos: false,
    sales: true,
    refund: false,
    products: true,
    inventory: true,
    pricing: false,
    purchases: false,
    expenses: false,
    shifts: false,
    customers: true,
    suppliers: true,
    reports: true,
    importBackup: false,
    audit: false,
    settings: false,
    users: false,
  },
};

export function roleDefaultDiscountCap(role: EffectiveRole): number {
  if (role === 'owner' || role === 'admin') return 100;
  if (role === 'manager') return 25;
  if (role === 'cashier') return 10;
  return 0;
}

export function canAccessRoute(
  route: AppRoute,
  role: EffectiveRole,
  perms: RolePermissions,
): boolean {
  if (role === 'owner') return true;
  switch (route) {
    case 'dashboard':
      return true;
    case 'pos':
      return perms.pos;
    case 'sales':
      return perms.sales;
    case 'products':
      return perms.products;
    case 'inventory':
    case 'stock_transfers':
      return perms.inventory;
    case 'barcodes':
      return perms.products || perms.inventory;
    case 'pricing':
      return perms.pricing;
    case 'purchases':
      return perms.purchases;
    case 'expenses':
      return perms.expenses;
    case 'shifts':
      return perms.shifts;
    case 'customers':
      return perms.customers;
    case 'suppliers':
      return perms.suppliers;
    case 'reports':
      return perms.reports;
    case 'approvals':
      return perms.pos || perms.sales || perms.refund || perms.inventory || isManagerUpRole(role);
    case 'import_backup':
      return perms.importBackup;
    case 'users':
      return perms.users || role === 'admin';
    case 'saas_admin':
      return false;
    case 'audit':
      return perms.audit || role === 'admin' || role === 'manager';
    case 'billing_portal':
    case 'settings':
      return perms.settings || role === 'admin';
    default:
      return false;
  }
}

export function getDefaultRoute(role: EffectiveRole, perms: RolePermissions): AppRoute {
  if (role === 'cashier' && perms.pos) return 'pos';
  if (role === 'warehouse' && perms.inventory) return 'inventory';
  return 'dashboard';
}

export function isManagerUpRole(role: EffectiveRole): boolean {
  return role === 'owner' || role === 'admin' || role === 'manager';
}

export function isOwnerOrAdminRole(role: EffectiveRole): boolean {
  return role === 'owner' || role === 'admin';
}
