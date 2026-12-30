import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  archiveWarehouse,
  checkWarehouseReferences,
  restoreWarehouse,
  saveWarehouse,
  type WarehouseReferenceCheck,
} from '../../services/erpService';
import type { Warehouse } from '../../types/erp';

type StatusFilter = 'active' | 'archived' | 'all';

interface WarehousesManagerCardProps {
  storeId: string;
  warehouses: Warehouse[];
  canManage: boolean;
  actorEmail?: string;
}

const CODE_REGEX = /^[A-Z0-9_-]{2,32}$/;

function isWarehouseActive(w: Warehouse): boolean {
  return w.isActive !== false;
}

function formatDate(ms?: number): string {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleDateString('en-GB', {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
    });
  } catch {
    return '';
  }
}

export function WarehousesManagerCard({
  storeId,
  warehouses,
  canManage,
  actorEmail,
}: WarehousesManagerCardProps) {
  // Create form state
  const [whCode, setWhCode] = useState('');
  const [whName, setWhName] = useState('');
  const [whLoc, setWhLoc] = useState('');
  const [whDefault, setWhDefault] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState('');
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  // Filter / search state
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active');

  // Edit modal state
  const [editing, setEditing] = useState<Warehouse | null>(null);
  const [editName, setEditName] = useState('');
  const [editLoc, setEditLoc] = useState('');
  const [editDefault, setEditDefault] = useState(false);
  const [editActive, setEditActive] = useState(true);
  const [editArchiveReason, setEditArchiveReason] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [editErr, setEditErr] = useState('');

  // Delete / soft-delete modal state
  const [deleting, setDeleting] = useState<Warehouse | null>(null);
  const [refLoading, setRefLoading] = useState(false);
  const [refResult, setRefResult] = useState<WarehouseReferenceCheck | null>(null);
  const [refError, setRefError] = useState('');
  const [deleteReason, setDeleteReason] = useState('');
  const [deleteSaving, setDeleteSaving] = useState(false);
  const [deleteErr, setDeleteErr] = useState('');

  const [restoringId, setRestoringId] = useState<string | null>(null);

  const activeWarehouses = useMemo(() => warehouses.filter(isWarehouseActive), [warehouses]);
  const archivedWarehouses = useMemo(() => warehouses.filter((w) => !isWarehouseActive(w)), [warehouses]);
  const hasActiveDefault = useMemo(
    () => activeWarehouses.some((w) => w.isDefault),
    [activeWarehouses],
  );

  // Create-time warnings (case-insensitive across all warehouses including archived)
  const normalizedCode = whCode.trim().toUpperCase();
  const normalizedName = whName.trim().toLowerCase();
  const duplicateCodeMatch = useMemo(() => {
    if (!normalizedCode) return null;
    return warehouses.find((w) => w.code.trim().toUpperCase() === normalizedCode) ?? null;
  }, [warehouses, normalizedCode]);
  const duplicateNameMatch = useMemo(() => {
    if (!normalizedName) return null;
    return warehouses.find((w) => w.name.trim().toLowerCase() === normalizedName) ?? null;
  }, [warehouses, normalizedName]);
  const willBeOnlyDefaultOrActive = activeWarehouses.length === 0 || !hasActiveDefault;

  const filteredWarehouses = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...warehouses]
      .sort((a, b) => {
        if (isWarehouseActive(a) !== isWarehouseActive(b)) return isWarehouseActive(a) ? -1 : 1;
        if (Boolean(a.isDefault) !== Boolean(b.isDefault)) return a.isDefault ? -1 : 1;
        return a.code.localeCompare(b.code);
      })
      .filter((w) => {
        if (statusFilter === 'active' && !isWarehouseActive(w)) return false;
        if (statusFilter === 'archived' && isWarehouseActive(w)) return false;
        if (!q) return true;
        return (
          w.code.toLowerCase().includes(q) ||
          w.name.toLowerCase().includes(q) ||
          (w.location ?? '').toLowerCase().includes(q)
        );
      });
  }, [warehouses, search, statusFilter]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage) return;
    setCreateErr('');
    setFeedback(null);

    if (!CODE_REGEX.test(normalizedCode)) {
      setCreateErr('Code must be 2–32 characters using A–Z, 0–9, underscore, or hyphen.');
      return;
    }
    if (duplicateCodeMatch) {
      setCreateErr(
        `Code "${normalizedCode}" already exists (${duplicateCodeMatch.name}${isWarehouseActive(duplicateCodeMatch) ? '' : ' · Archived'}).`,
      );
      return;
    }
    if (whName.trim().length < 2) {
      setCreateErr('Warehouse / Branch Name must be at least 2 characters.');
      return;
    }
    if (whLoc.trim().length > 160) {
      setCreateErr('City / Address cannot exceed 160 characters.');
      return;
    }

    const effectiveDefault = willBeOnlyDefaultOrActive ? true : whDefault;
    setCreating(true);
    try {
      await saveWarehouse(storeId, {
        code: normalizedCode,
        name: whName.trim(),
        location: whLoc.trim(),
        isDefault: effectiveDefault,
        isActive: true,
        actorEmail,
        existingWarehouses: warehouses,
      });
      setWhCode('');
      setWhName('');
      setWhLoc('');
      setWhDefault(false);
      setFeedback({
        kind: 'success',
        text: `Added warehouse ${normalizedCode}${effectiveDefault ? ' as Default' : ''}.`,
      });
    } catch (err) {
      setCreateErr(err instanceof Error ? err.message : 'Failed to create warehouse.');
    } finally {
      setCreating(false);
    }
  };

  const openEdit = (w: Warehouse) => {
    if (!canManage) return;
    setEditing(w);
    setEditName(w.name);
    setEditLoc(w.location ?? '');
    setEditDefault(Boolean(w.isDefault));
    setEditActive(isWarehouseActive(w));
    setEditArchiveReason(w.archiveReason ?? '');
    setEditErr('');
  };

  const editDuplicateName = useMemo(() => {
    if (!editing) return null;
    const clean = editName.trim().toLowerCase();
    if (!clean) return null;
    return (
      warehouses.find((w) => w.id !== editing.id && w.name.trim().toLowerCase() === clean) ?? null
    );
  }, [editing, editName, warehouses]);

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage || !editing) return;
    setEditErr('');
    setFeedback(null);

    const cleanName = editName.trim();
    const cleanLoc = editLoc.trim();
    if (cleanName.length < 2 || cleanName.length > 100) {
      setEditErr('Warehouse / Branch Name must be between 2 and 100 characters.');
      return;
    }
    if (cleanLoc.length > 160) {
      setEditErr('City / Address cannot exceed 160 characters.');
      return;
    }

    const wasActive = isWarehouseActive(editing);
    const archivingNow = wasActive && !editActive;

    if (editing.isDefault && !editActive) {
      setEditErr('Cannot archive the Default warehouse. Assign another active warehouse as Default first.');
      return;
    }
    if (editing.isDefault && !editDefault && editActive) {
      setEditErr('To unset Default, edit another active warehouse and mark it as Default.');
      return;
    }
    if (archivingNow && activeWarehouses.length <= 1) {
      setEditErr('Cannot archive the last active warehouse.');
      return;
    }
    if (!editActive && editArchiveReason.trim().length < 5) {
      setEditErr('Archive reason is required (minimum 5 characters).');
      return;
    }

    setEditSaving(true);
    try {
      if (archivingNow) {
        const refCheck = await checkWarehouseReferences(storeId, editing.id);
        if (refCheck.blocked) {
          setEditErr(
            `Cannot archive ${editing.code}: linked to ${refCheck.reasons.join(', ')}.`,
          );
          return;
        }
      }
      await saveWarehouse(storeId, {
        id: editing.id,
        code: editing.code,
        name: cleanName,
        location: cleanLoc,
        isDefault: editActive ? editDefault : false,
        isActive: editActive,
        archiveReason: editActive ? undefined : editArchiveReason.trim(),
        actorEmail,
        existingWarehouses: warehouses,
      });
      setEditing(null);
      setFeedback({
        kind: 'success',
        text: archivingNow
          ? `Archived ${editing.code} (${cleanName}). View it under the Archived filter.`
          : `Updated ${editing.code} (${cleanName}).`,
      });
    } catch (err) {
      setEditErr(err instanceof Error ? err.message : 'Failed to update warehouse.');
    } finally {
      setEditSaving(false);
    }
  };

  const openDelete = async (w: Warehouse) => {
    if (!canManage) return;
    setDeleting(w);
    setDeleteReason('');
    setDeleteErr('');
    setRefResult(null);
    setRefError('');
    setRefLoading(true);
    try {
      const check = await checkWarehouseReferences(storeId, w.id);
      setRefResult(check);
    } catch (err) {
      setRefError(err instanceof Error ? err.message : 'Failed to check warehouse references.');
    } finally {
      setRefLoading(false);
    }
  };

  const deleteBlockReasons = useMemo(() => {
    if (!deleting) return [];
    const list: string[] = [];
    if (deleting.isDefault) {
      list.push('This is the current Default warehouse. Assign another active warehouse as Default first.');
    }
    if (activeWarehouses.length <= 1 && isWarehouseActive(deleting)) {
      list.push('This is the last active warehouse and cannot be deleted.');
    }
    if (refResult?.blocked) {
      list.push(`Linked to existing records: ${refResult.reasons.join(', ')}.`);
    }
    return list;
  }, [deleting, activeWarehouses.length, refResult]);

  const handleConfirmDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage || !deleting) return;
    setDeleteErr('');
    if (refLoading || refError || deleteBlockReasons.length > 0) return;
    if (deleteReason.trim().length < 5) {
      setDeleteErr('Please enter a reason (minimum 5 characters).');
      return;
    }

    setDeleteSaving(true);
    try {
      await archiveWarehouse({
        storeId,
        warehouse: deleting,
        allWarehouses: warehouses,
        reason: deleteReason.trim(),
        actorEmail,
      });
      const archivedCode = deleting.code;
      setDeleting(null);
      setFeedback({
        kind: 'success',
        text: `Soft-deleted (archived) warehouse ${archivedCode}. You can view or restore it under the Archived tab.`,
      });
    } catch (err) {
      setDeleteErr(err instanceof Error ? err.message : 'Failed to archive warehouse.');
    } finally {
      setDeleteSaving(false);
    }
  };

  const handleRestore = async (w: Warehouse) => {
    if (!canManage) return;
    setRestoringId(w.id);
    setFeedback(null);
    try {
      await restoreWarehouse({ storeId, warehouse: w });
      setFeedback({
        kind: 'success',
        text: `Restored warehouse ${w.code} (${w.name}) to Active.`,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to restore warehouse.',
      });
    } finally {
      setRestoringId(null);
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Warehouses & Branches</h3>
          <p className="text-xs text-slate-500">
            Storage locations linked to POS sales and purchase receipts (PO).
          </p>
        </div>
        {!canManage && (
          <span className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium bg-slate-100 text-slate-600 rounded-md">
            <Lock className="w-3 h-3" />
            Read-only (Owner/Admin only)
          </span>
        )}
      </div>

      {feedback && (
        <div
          className={`px-3 py-2 rounded-lg border flex items-center justify-between gap-2 ${
            feedback.kind === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-700'
          }`}
        >
          <span className="inline-flex items-center gap-1.5">
            {feedback.kind === 'success' ? (
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            )}
            {feedback.text}
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-current opacity-70 hover:opacity-100 cursor-pointer"
            aria-label="Dismiss message"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Search & Status Filter */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
          {([
            { id: 'active', label: `Active (${activeWarehouses.length})` },
            { id: 'archived', label: `Archived (${archivedWarehouses.length})` },
            { id: 'all', label: `All (${warehouses.length})` },
          ] as const).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                statusFilter === tab.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="relative w-full sm:w-56">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search code, name, city..."
            className="w-full pl-8 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs focus:outline-none focus:border-teal-700"
          />
        </div>
      </div>

      {/* Table */}
      <div className="overflow-x-auto border border-slate-200 rounded-lg">
        <table className="w-full text-left border-collapse">
          <thead className="bg-slate-50 text-[11px] font-medium text-slate-500 border-b border-slate-200">
            <tr>
              <th className="px-3 py-2">Code</th>
              <th className="px-3 py-2">Warehouse / Branch</th>
              <th className="px-3 py-2">City / Address</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Default</th>
              <th className="px-3 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {filteredWarehouses.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-slate-400">
                  {warehouses.length === 0
                    ? 'No warehouses configured yet. Add your first branch below.'
                    : 'No warehouses match the current filter.'}
                </td>
              </tr>
            ) : (
              filteredWarehouses.map((w) => {
                const active = isWarehouseActive(w);
                return (
                  <tr
                    key={w.id}
                    className={`${active ? 'hover:bg-slate-50/70' : 'bg-slate-50/60 text-slate-500'} transition-colors`}
                  >
                    <td className="px-3 py-2.5 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {w.code}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className={active ? 'font-medium text-slate-800' : 'font-medium text-slate-500'}>
                        {w.name}
                      </div>
                      {!active && (w.archiveReason || w.archivedAtMs) && (
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          Archived {formatDate(w.archivedAtMs)}
                          {w.archiveReason ? ` · ${w.archiveReason}` : ''}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-slate-600">
                      {w.location || <span className="text-slate-300">—</span>}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 text-[10px] font-medium rounded-full ${
                          active
                            ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                            : 'bg-slate-100 text-slate-600 border border-slate-200'
                        }`}
                      >
                        {active ? 'Active' : 'Archived'}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {w.isDefault ? (
                        <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-semibold rounded-full bg-teal-50 text-teal-700 border border-teal-200">
                          Default
                        </span>
                      ) : (
                        <span className="text-slate-300">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      {canManage ? (
                        <div className="inline-flex items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => openEdit(w)}
                            title="Edit warehouse"
                            aria-label={`Edit ${w.code}`}
                            className="p-1.5 text-slate-600 hover:text-teal-700 hover:bg-teal-50 rounded-md transition-colors cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          {active ? (
                            <button
                              type="button"
                              onClick={() => void openDelete(w)}
                              title="Delete / archive warehouse"
                              aria-label={`Delete ${w.code}`}
                              className="p-1.5 text-slate-600 hover:text-red-700 hover:bg-red-50 rounded-md transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={restoringId === w.id}
                              onClick={() => void handleRestore(w)}
                              title="Restore warehouse"
                              aria-label={`Restore ${w.code}`}
                              className="p-1.5 text-slate-600 hover:text-emerald-700 hover:bg-emerald-50 rounded-md transition-colors cursor-pointer disabled:opacity-50"
                            >
                              {restoringId === w.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <RotateCcw className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="text-[10px] text-slate-400">View only</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Create Form */}
      {canManage && (
        <form onSubmit={handleCreate} className="pt-2 border-t border-slate-100 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-end">
            <div>
              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                Code <span className="text-red-500">*</span>
              </label>
              <input
                required
                value={whCode}
                onChange={(e) => {
                  setWhCode(e.target.value.toUpperCase());
                  setCreateErr('');
                }}
                placeholder="e.g. MDY"
                maxLength={32}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono focus:outline-none focus:border-teal-700"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                Warehouse / Branch Name <span className="text-red-500">*</span>
              </label>
              <input
                required
                value={whName}
                onChange={(e) => {
                  setWhName(e.target.value);
                  setCreateErr('');
                }}
                placeholder="Mandalay Branch"
                maxLength={100}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                City / Address
              </label>
              <input
                value={whLoc}
                onChange={(e) => setWhLoc(e.target.value)}
                placeholder="City / Township"
                maxLength={160}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
              />
            </div>
            <button
              type="submit"
              disabled={creating || Boolean(duplicateCodeMatch)}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              {creating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              <span>Add Branch</span>
            </button>
          </div>

          <label className="inline-flex items-center gap-2 text-[11px] text-slate-600 cursor-pointer">
            <input
              type="checkbox"
              checked={willBeOnlyDefaultOrActive ? true : whDefault}
              disabled={willBeOnlyDefaultOrActive}
              onChange={(e) => setWhDefault(e.target.checked)}
              className="accent-teal-700"
            />
            <span>Set as Default warehouse</span>
          </label>

          {/* Live Create Warnings */}
          <div className="space-y-1.5">
            {duplicateCodeMatch && (
              <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-50 border border-red-200 text-red-700 text-[11px]">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Duplicate Code: <strong>{duplicateCodeMatch.code}</strong> already exists (
                  {duplicateCodeMatch.name}
                  {isWarehouseActive(duplicateCodeMatch) ? '' : ' · Archived'}).
                </span>
              </div>
            )}
            {duplicateNameMatch && (
              <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px]">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Warning: Name <strong>"{duplicateNameMatch.name}"</strong> already exists under code{' '}
                  <strong className="font-mono">{duplicateNameMatch.code}</strong>
                  {isWarehouseActive(duplicateNameMatch) ? '' : ' (Archived)'}.
                </span>
              </div>
            )}
            {willBeOnlyDefaultOrActive && (
              <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px]">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  This will be your <strong>only active / default</strong> warehouse and will be automatically marked as Default.
                </span>
              </div>
            )}
            {createErr && (
              <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-50 border border-red-200 text-red-700 text-[11px]">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>{createErr}</span>
              </div>
            )}
          </div>
        </form>
      )}

      {/* Edit Modal */}
      {editing && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveEdit}
            className="bg-white border border-slate-200 rounded-xl shadow-xl w-full max-w-md p-5 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-slate-900">Edit Warehouse / Branch</h4>
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                aria-label="Close edit modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                Code (read-only)
              </label>
              <div className="relative">
                <input
                  value={editing.code}
                  disabled
                  readOnly
                  className="w-full px-3 py-2 bg-slate-100 border border-slate-200 rounded-lg font-mono text-slate-500 cursor-not-allowed pr-8"
                />
                <Lock className="w-3.5 h-3.5 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2" />
              </div>
              <p className="text-[10px] text-slate-400 mt-1">
                Code cannot be changed after creation to preserve transaction references.
              </p>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                Warehouse / Branch Name <span className="text-red-500">*</span>
              </label>
              <input
                required
                value={editName}
                onChange={(e) => {
                  setEditName(e.target.value);
                  setEditErr('');
                }}
                maxLength={100}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
              />
              {editDuplicateName && (
                <p className="mt-1 text-[11px] text-amber-700 flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3 shrink-0" />
                  Another branch ({editDuplicateName.code}) already uses this name.
                </p>
              )}
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                City / Address
              </label>
              <input
                value={editLoc}
                onChange={(e) => setEditLoc(e.target.value)}
                maxLength={160}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Status</label>
                <select
                  value={editActive ? 'active' : 'archived'}
                  onChange={(e) => {
                    const next = e.target.value === 'active';
                    setEditActive(next);
                    if (!next) setEditDefault(false);
                    setEditErr('');
                  }}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
                >
                  <option value="active">Active</option>
                  <option value="archived">Archived</option>
                </select>
              </div>
              <div className="flex items-end pb-2">
                <label
                  className={`inline-flex items-center gap-2 text-xs ${
                    !editActive ? 'text-slate-400 cursor-not-allowed' : 'text-slate-700 cursor-pointer'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={editActive && editDefault}
                    disabled={!editActive}
                    onChange={(e) => {
                      setEditDefault(e.target.checked);
                      setEditErr('');
                    }}
                    className="accent-teal-700"
                  />
                  <span>Default warehouse</span>
                </label>
              </div>
            </div>

            {!editActive && (
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">
                  Archive Reason <span className="text-red-500">*</span>
                </label>
                <textarea
                  rows={2}
                  value={editArchiveReason}
                  onChange={(e) => {
                    setEditArchiveReason(e.target.value);
                    setEditErr('');
                  }}
                  placeholder="Why is this branch being archived? (min 5 chars)"
                  maxLength={300}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
                />
              </div>
            )}

            {editErr && (
              <div className="px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-red-700 text-[11px] flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{editErr}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={editSaving}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {editSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Save Changes</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Soft Delete Confirmation Modal */}
      {deleting && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmDelete}
            className="bg-white border border-slate-200 rounded-xl shadow-xl w-full max-w-md p-5 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-red-700">
                <Archive className="w-4 h-4" />
                <h4 className="text-sm font-semibold text-slate-900">
                  Delete (Archive) Warehouse
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setDeleting(null)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                aria-label="Close delete modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
              <div className="font-mono font-semibold text-slate-900">{deleting.code}</div>
              <div className="text-slate-700">{deleting.name}</div>
              {deleting.location && <div className="text-slate-500 text-[11px]">{deleting.location}</div>}
            </div>

            {refLoading ? (
              <div className="flex items-center gap-2 text-slate-600 py-2">
                <Loader2 className="w-4 h-4 animate-spin text-teal-700" />
                <span>Checking linked sales, POs, stock movements, and FIFO lots...</span>
              </div>
            ) : refError ? (
              <div className="px-3 py-2.5 rounded-lg bg-red-50 border border-red-200 text-red-700 text-[11px]">
                {refError}
              </div>
            ) : deleteBlockReasons.length > 0 ? (
              <div className="px-3 py-2.5 rounded-lg bg-red-50 border border-red-200 text-red-700 space-y-1.5 text-[11px]">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Delete blocked</span>
                </div>
                <ul className="list-disc pl-5 space-y-0.5">
                  {deleteBlockReasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <>
                <div className="px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    No linked sales, POs, movements, or active FIFO stock lots found. Soft-deleting will archive this branch (data stays preserved).
                  </span>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">
                    Reason for Deleting / Archiving <span className="text-red-500">*</span>
                  </label>
                  <textarea
                    required
                    rows={3}
                    value={deleteReason}
                    onChange={(e) => {
                      setDeleteReason(e.target.value);
                      setDeleteErr('');
                    }}
                    placeholder="Enter reason (minimum 5 characters)..."
                    maxLength={300}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
                  />
                </div>
              </>
            )}

            {deleteErr && (
              <div className="px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-red-700 text-[11px]">
                {deleteErr}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setDeleting(null)}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  deleteSaving ||
                  refLoading ||
                  Boolean(refError) ||
                  deleteBlockReasons.length > 0 ||
                  deleteReason.trim().length < 5
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-red-700 hover:bg-red-800 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {deleteSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Archive Warehouse</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
