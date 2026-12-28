import { useMemo, useState } from 'react';
import {
  Ban,
  Check,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  Search,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import { buildTenantPinScope, generateSaltHex, hashScopedSecret } from '../lib/crypto';
import { formatTimestamp } from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import {
  ALL_PERMISSION_KEYS,
  PERMISSION_LABELS,
  ROLE_DEFAULT_PERMISSIONS,
  ROLE_DESCRIPTIONS,
  ROLE_LABELS,
  emailToMemberKey,
  roleDefaultDiscountCap,
} from '../lib/rbac';
import {
  removeStoreMember,
  saveStoreMember,
  updateMemberPin,
  updateMemberStatus,
} from '../services/userControlService';
import type {
  AuditLog,
  EffectiveRole,
  MemberStatus,
  RolePermissions,
  StoreMember,
  StoreSettings,
  UserRole,
  Warehouse,
} from '../types/erp';

interface UsersViewProps {
  store: StoreSettings;
  ownerEmail?: string | null;
  currentRole: EffectiveRole;
  members: StoreMember[];
  warehouses: Warehouse[];
  auditLogs: AuditLog[];
}

const ASSIGNABLE_ROLES: UserRole[] = ['admin', 'manager', 'cashier', 'warehouse', 'viewer'];

export function UsersView({
  store,
  ownerEmail,
  currentRole,
  members,
  warehouses,
  auditLogs,
}: UsersViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<'all' | UserRole>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | MemberStatus>('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Form Drawer State
  const [formOpen, setFormOpen] = useState(false);
  const [editingMember, setEditingMember] = useState<StoreMember | null>(null);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState<UserRole>('cashier');
  const [status, setStatus] = useState<MemberStatus>('active');
  const [maxDiscountPct, setMaxDiscountPct] = useState('10');
  const [assignedWarehouseId, setAssignedWarehouseId] = useState('');
  const [pinInput, setPinInput] = useState('');
  const [note, setNote] = useState('');
  const [permissions, setPermissions] = useState<RolePermissions>({
    ...ROLE_DEFAULT_PERMISSIONS.cashier,
  });
  const [saving, setSaving] = useState(false);

  // PIN Reset Modal State
  const [pinTarget, setPinTarget] = useState<StoreMember | null>(null);
  const [newPin, setNewPin] = useState('');
  const [pinSaving, setPinSaving] = useState(false);

  const isOwner = currentRole === 'owner';
  const availableRoles = isOwner
    ? ASSIGNABLE_ROLES
    : ASSIGNABLE_ROLES.filter((r) => r !== 'admin');

  const filteredMembers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return members
      .filter((m) => (roleFilter === 'all' ? true : m.role === roleFilter))
      .filter((m) => (statusFilter === 'all' ? true : m.status === statusFilter))
      .filter(
        (m) =>
          !q ||
          m.displayName.toLowerCase().includes(q) ||
          m.email.toLowerCase().includes(q) ||
          (m.phone ?? '').toLowerCase().includes(q),
      )
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [members, search, roleFilter, statusFilter]);

  const userStats = useMemo(() => {
    const active = members.filter((m) => m.status === 'active').length;
    const suspended = members.filter((m) => m.status === 'suspended').length;
    const pinReady = members.filter((m) => Boolean(m.pinHash)).length;
    return { total: members.length, active, suspended, pinReady };
  }, [members]);

  const userAuditLogs = useMemo(
    () => auditLogs.filter((l) => l.entity === 'member').slice(0, 10),
    [auditLogs],
  );

  const warehouseName = (id?: string) => {
    if (!id) return 'All Branches';
    return warehouses.find((w) => w.id === id)?.name ?? 'All Branches';
  };

  const openCreateForm = () => {
    setEditingMember(null);
    setEmail('');
    setDisplayName('');
    setPhone('');
    setRole('cashier');
    setStatus('active');
    setMaxDiscountPct('10');
    setAssignedWarehouseId('');
    setPinInput('');
    setNote('');
    setPermissions({ ...ROLE_DEFAULT_PERMISSIONS.cashier });
    setErrorMsg('');
    setFeedback('');
    setFormOpen(true);
  };

  const openEditForm = (m: StoreMember) => {
    if (m.role === 'admin' && !isOwner) return;
    setEditingMember(m);
    setEmail(m.email);
    setDisplayName(m.displayName);
    setPhone(m.phone ?? '');
    setRole(m.role);
    setStatus(m.status);
    setMaxDiscountPct(String(m.maxDiscountPct ?? roleDefaultDiscountCap(m.role)));
    setAssignedWarehouseId(m.assignedWarehouseId ?? '');
    setPinInput('');
    setNote(m.note ?? '');
    setPermissions({ ...ROLE_DEFAULT_PERMISSIONS[m.role], ...m.permissions });
    setErrorMsg('');
    setFeedback('');
    setFormOpen(true);
  };

  const handleRoleChange = (nextRole: UserRole) => {
    setRole(nextRole);
    setPermissions({ ...ROLE_DEFAULT_PERMISSIONS[nextRole] });
    setMaxDiscountPct(String(roleDefaultDiscountCap(nextRole)));
  };

  const togglePermission = (key: keyof RolePermissions) => {
    setPermissions((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setErrorMsg('');
    setFeedback('');
    const cleanEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setErrorMsg('Please enter a valid Google email address.');
      return;
    }
    if (ownerEmail && cleanEmail === ownerEmail.toLowerCase()) {
      setErrorMsg('This email belongs to the Store Owner account (already has full access).');
      return;
    }
    if (pinInput.trim() && pinInput.trim().length < 4) {
      setErrorMsg('Quick-switch operator PIN must be at least 4 characters.');
      return;
    }

    if (editingMember && (editingMember.role !== role || role === 'admin' || editingMember.status !== status)) {
      const check = await confirmAction({
        severity: role === 'admin' || editingMember.role === 'admin' ? 'critical' : 'warning',
        title: `Update Staff Permissions: ${editingMember.displayName}`,
        description:
          role === 'admin'
            ? 'Granting Admin privileges gives broad control over staff, pricing, and store records.'
            : 'Changing staff role or access status takes effect immediately across all devices.',
        target: `${editingMember.displayName} (${cleanEmail})`,
        action: 'UPDATE_MEMBER_ACCESS',
        entity: 'member',
        storeId: store.id,
        beforeAfter: `role=${editingMember.role}→${role}, status=${editingMember.status}→${status}, maxDisc=${editingMember.maxDiscountPct}%→${maxDiscountPct}%`,
        confirmLabel: 'Confirm Access Update',
      });
      if (!check.confirmed) return;
    }

    setSaving(true);
    try {
      let pinHash: string | undefined;
      let pinSalt: string | undefined;
      if (pinInput.trim()) {
        pinSalt = generateSaltHex();
        const memberKey = emailToMemberKey(cleanEmail);
        pinHash = await hashScopedSecret(
          pinInput.trim(),
          pinSalt,
          buildTenantPinScope(store.id, memberKey),
        );
      }
      await saveStoreMember(store.id, {
        isEdit: Boolean(editingMember),
        email: cleanEmail,
        displayName,
        phone,
        role,
        status,
        permissions,
        maxDiscountPct: Number(maxDiscountPct) || 0,
        assignedWarehouseId,
        pinHash,
        pinSalt,
        note,
        storeName: store.name,
      });
      setFormOpen(false);
      setFeedback(
        editingMember
          ? `Updated access rules for ${displayName}.`
          : `Added ${displayName} (${cleanEmail}) as ${ROLE_LABELS[role]}.`,
      );
    } catch {
      setErrorMsg('Failed to save user account. Please check permissions and retry.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleStatus = async (m: StoreMember) => {
    if (readOnly || (m.role === 'admin' && !isOwner)) return;
    const next: MemberStatus = m.status === 'active' ? 'suspended' : 'active';
    const check = await confirmAction({
      severity: 'critical',
      title: next === 'suspended' ? `Suspend Staff: ${m.displayName}` : `Reactivate Staff: ${m.displayName}`,
      description:
        next === 'suspended'
          ? 'Immediately revokes this staff member’s access to the store workspace.'
          : 'Restores workspace access with their existing role and permissions.',
      target: `${m.displayName} (${m.email})`,
      action: next === 'suspended' ? 'SUSPEND_MEMBER' : 'ACTIVATE_MEMBER',
      entity: 'member',
      storeId: store.id,
      beforeAfter: `status=${m.status} → ${next}`,
      confirmLabel: next === 'suspended' ? 'Suspend User' : 'Reactivate User',
    });
    if (!check.confirmed) return;

    setErrorMsg('');
    try {
      await updateMemberStatus(store.id, store.name, m, next);
      setFeedback(
        next === 'suspended'
          ? `Suspended ${m.displayName}. Store access revoked immediately.`
          : `Reactivated ${m.displayName}.`,
      );
    } catch {
      setErrorMsg('Could not update user status.');
    }
  };

  const handleDelete = async (m: StoreMember) => {
    if (readOnly || (m.role === 'admin' && !isOwner)) return;
    const check = await confirmAction({
      severity: 'critical',
      title: `Remove Staff Account: ${m.displayName}`,
      description: 'Permanently removes this team member and deletes their invite link from this store.',
      target: `${m.displayName} (${m.email})`,
      action: 'REMOVE_MEMBER',
      entity: 'member',
      storeId: store.id,
      beforeAfter: `role=${m.role} → REMOVED`,
      requireKeyword: 'REMOVE',
      confirmLabel: 'Remove User',
    });
    if (!check.confirmed) return;

    setErrorMsg('');
    try {
      await removeStoreMember(store.id, m);
      setFeedback(`Removed ${m.displayName} from this store.`);
    } catch {
      setErrorMsg('Could not remove user.');
    }
  };

  const handleCopyInviteLink = async (id: string) => {
    const url = `${window.location.origin}${window.location.pathname}?store=${store.id}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      setFeedback(`Store link: ${url}`);
    }
  };

  const handleResetPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !pinTarget || newPin.trim().length < 4) return;
    setPinSaving(true);
    try {
      const salt = generateSaltHex();
      const hash = await hashScopedSecret(
        newPin.trim(),
        salt,
        buildTenantPinScope(store.id, pinTarget.id),
      );
      await updateMemberPin(store.id, pinTarget, hash, salt);
      setFeedback(`Updated quick-switch PIN for ${pinTarget.displayName}.`);
      setPinTarget(null);
      setNewPin('');
    } catch {
      setErrorMsg('Failed to update operator PIN.');
    } finally {
      setPinSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">Staff Accounts</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {userStats.total}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">+ 1 Store Owner</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">Active Users</div>
          <div className="text-2xl font-semibold text-teal-700 font-mono tabular-nums mt-1">
            {userStats.active}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">Authorized for live access</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">Suspended</div>
          <div className="text-2xl font-semibold text-red-600 font-mono tabular-nums mt-1">
            {userStats.suspended}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">Blocked by server rules</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">POS PIN Ready</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {userStats.pinReady}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">Quick-switch enabled</div>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg text-xs flex items-center justify-between">
          <span>{feedback}</span>
          <button onClick={() => setFeedback('')} className="text-emerald-700 cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-xs flex items-center justify-between">
          <span>{errorMsg}</span>
          <button onClick={() => setErrorMsg('')} className="text-red-600 cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Directory Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Authorized Store Users & Roles
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Invite staff by their Google email, assign RBAC roles, cap POS discounts, or suspend access instantly.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              onClick={() => void handleCopyInviteLink('store')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
            >
              {copiedId === 'store' ? <Check className="w-3.5 h-3.5 text-teal-700" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedId === 'store' ? 'Copied Link' : 'Copy Store Link'}</span>
            </button>
            {!readOnly && (
              <button
                onClick={openCreateForm}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add User</span>
              </button>
            )}
          </div>
        </div>

        {/* Filters */}
        <div className="px-5 py-3 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center gap-2.5 text-xs">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, email, phone..."
              className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-200 rounded-lg"
            />
          </div>
          <select
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as 'all' | UserRole)}
            className="px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg"
          >
            <option value="all">All Roles</option>
            {ASSIGNABLE_ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | MemberStatus)}
            className="px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg"
          >
            <option value="all">All Status</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">User</th>
                <th className="text-left px-4 py-2.5 font-medium">Role</th>
                <th className="text-left px-4 py-2.5 font-medium">Branch</th>
                <th className="text-right px-4 py-2.5 font-medium">Max Disc</th>
                <th className="text-left px-4 py-2.5 font-medium">Status</th>
                <th className="text-left px-4 py-2.5 font-medium">Operator PIN</th>
                <th className="text-right px-4 py-2.5 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {/* Store Owner Row */}
              <tr className="bg-slate-50/40">
                <td className="px-4 py-3">
                  <div className="font-medium text-slate-900">Store Owner</div>
                  <div className="text-[11px] text-slate-500 font-mono">
                    {ownerEmail || store.ownerId}
                  </div>
                </td>
                <td className="px-4 py-3 font-medium text-teal-800">Owner</td>
                <td className="px-4 py-3 text-slate-600">All Branches</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700">100%</td>
                <td className="px-4 py-3 text-teal-700 font-medium">Active</td>
                <td className="px-4 py-3 text-slate-500">Store Lock PIN</td>
                <td className="px-4 py-3 text-right text-[11px] text-slate-400">Protected</td>
              </tr>

              {filteredMembers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                    {members.length === 0
                      ? 'No staff members added yet. Click "Add User" to invite cashiers, managers, or warehouse staff.'
                      : 'No users match the current filter.'}
                  </td>
                </tr>
              ) : (
                filteredMembers.map((m) => {
                  const lockedByRole = m.role === 'admin' && !isOwner;
                  return (
                    <tr key={m.id} className="hover:bg-slate-50">
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-900">{m.displayName}</div>
                        <div className="text-[11px] text-slate-500 font-mono">{m.email}</div>
                        {m.phone && (
                          <div className="text-[11px] text-slate-400 font-mono">{m.phone}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-800">
                        {ROLE_LABELS[m.role]}
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {warehouseName(m.assignedWarehouseId)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700">
                        {m.maxDiscountPct}%
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={
                            m.status === 'active'
                              ? 'text-teal-700 font-medium'
                              : 'text-red-600 font-medium'
                          }
                        >
                          {m.status === 'active' ? 'Active' : 'Suspended'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-slate-500">
                        {m.pinHash ? 'Set' : 'Not set'}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {readOnly ? (
                          <span className="text-[11px] text-slate-400">View only</span>
                        ) : lockedByRole ? (
                          <span className="text-[11px] text-slate-400">Owner only</span>
                        ) : (
                          <div className="inline-flex items-center gap-1">
                            <button
                              onClick={() => openEditForm(m)}
                              title="Edit role & permissions"
                              className="p-1.5 text-slate-500 hover:text-teal-700 cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() => {
                                setPinTarget(m);
                                setNewPin('');
                              }}
                              title="Set or reset operator PIN"
                              className="p-1.5 text-slate-500 hover:text-slate-900 cursor-pointer"
                            >
                              <KeyRound className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() => void handleToggleStatus(m)}
                              title={m.status === 'active' ? 'Suspend user' : 'Reactivate user'}
                              className={`p-1.5 cursor-pointer ${
                                m.status === 'active'
                                  ? 'text-slate-500 hover:text-amber-700'
                                  : 'text-teal-700 hover:text-teal-800'
                              }`}
                            >
                              {m.status === 'active' ? (
                                <Ban className="w-3.5 h-3.5" />
                              ) : (
                                <UserCheck className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              onClick={() => void handleDelete(m)}
                              title="Remove user"
                              className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Role Permissions Matrix */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Role Access Matrix (Default Rules)</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[11px]">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
              <tr>
                <th className="text-left px-4 py-2 font-medium">Permission</th>
                {ASSIGNABLE_ROLES.map((r) => (
                  <th key={r} className="text-center px-3 py-2 font-medium">
                    {ROLE_LABELS[r]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {ALL_PERMISSION_KEYS.map((key) => (
                <tr key={key}>
                  <td className="px-4 py-2 text-slate-700 font-medium">{PERMISSION_LABELS[key]}</td>
                  {ASSIGNABLE_ROLES.map((r) => (
                    <td key={r} className="px-3 py-2 text-center font-mono">
                      {ROLE_DEFAULT_PERMISSIONS[r][key] ? (
                        <span className="text-teal-700">Allow</span>
                      ) : (
                        <span className="text-slate-300">—</span>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Recent User Control Audit Trail */}
      {userAuditLogs.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200">
            <h3 className="text-sm font-semibold text-slate-900">Recent User Control Activity</h3>
          </div>
          <div className="divide-y divide-slate-100 text-xs">
            {userAuditLogs.map((log) => (
              <div key={log.id} className="px-5 py-2.5 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <span className="font-mono text-[11px] text-slate-500 mr-2">{log.action}</span>
                  <span className="text-slate-800">{log.summary}</span>
                </div>
                <span className="text-[11px] text-slate-400 shrink-0">
                  {formatTimestamp(log.createdAt)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Add / Edit User Modal */}
      {formOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={handleSave}
            className="w-full max-w-2xl bg-white border border-slate-200 rounded-xl overflow-hidden my-8"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                {editingMember ? `Edit User: ${editingMember.displayName}` : 'Add Team Member'}
              </h3>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-5 text-xs max-h-[75vh] overflow-y-auto">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-slate-600 mb-1">Google Account Email *</label>
                  <input
                    required
                    type="email"
                    disabled={Boolean(editingMember)}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="staff@gmail.com"
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Display Name *</label>
                  <input
                    required
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="e.g. Ma Aye"
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Phone</label>
                  <input
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="09-..."
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Status</label>
                  <select
                    value={status}
                    onChange={(e) => setStatus(e.target.value as MemberStatus)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <option value="active">Active (Can sign in)</option>
                    <option value="suspended">Suspended (Blocked immediately)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Role *</label>
                  <select
                    value={role}
                    onChange={(e) => handleRoleChange(e.target.value as UserRole)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {availableRoles.map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABELS[r]}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-slate-400 mt-1">{ROLE_DESCRIPTIONS[role]}</p>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Max POS Manual Discount (%)</label>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={maxDiscountPct}
                    onChange={(e) => setMaxDiscountPct(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Assigned Branch / Warehouse</label>
                  <select
                    value={assignedWarehouseId}
                    onChange={(e) => setAssignedWarehouseId(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <option value="">All Branches</option>
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.code} — {w.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">
                    {editingMember ? 'New Quick-Switch PIN (optional)' : 'Quick-Switch Operator PIN (optional)'}
                  </label>
                  <input
                    type="password"
                    minLength={4}
                    value={pinInput}
                    onChange={(e) => setPinInput(e.target.value)}
                    placeholder="4+ digits for shared POS"
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-600 mb-1">Internal Note</label>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Shift schedule, counter assignment, etc."
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>

              <div className="pt-3 border-t border-slate-200 space-y-2.5">
                <div className="font-semibold text-slate-900">Granular Module Permissions</div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {ALL_PERMISSION_KEYS.map((key) => {
                    const disableAdminOnly = !isOwner && (key === 'users' || key === 'settings');
                    return (
                      <label
                        key={key}
                        className={`flex items-center gap-2 p-2 border border-slate-200 rounded-lg ${
                          disableAdminOnly ? 'bg-slate-50 opacity-60' : 'bg-white cursor-pointer hover:bg-slate-50'
                        }`}
                      >
                        <input
                          type="checkbox"
                          disabled={disableAdminOnly}
                          checked={Boolean(permissions[key])}
                          onChange={() => togglePermission(key)}
                          className="accent-teal-700"
                        />
                        <span className="text-slate-700">{PERMISSION_LABELS[key]}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                {saving ? 'Saving...' : editingMember ? 'Save Changes' : 'Create User'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Reset PIN Modal */}
      {pinTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleResetPin}
            className="w-full max-w-sm bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-xs"
          >
            <h3 className="text-sm font-semibold text-slate-900">
              Reset Operator PIN: {pinTarget.displayName}
            </h3>
            <p className="text-slate-500">
              Used for quick cashier/staff switching on a shared POS counter terminal.
            </p>
            <input
              required
              autoFocus
              type="password"
              minLength={4}
              value={newPin}
              onChange={(e) => setNewPin(e.target.value)}
              placeholder="New PIN (min 4 characters)"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono text-center tracking-widest"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPinTarget(null)}
                className="px-3 py-2 text-slate-600 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={pinSaving}
                className="px-4 py-2 font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                {pinSaving ? 'Updating...' : 'Save PIN'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
