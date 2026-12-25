import {
  collection,
  doc,
  getDoc,
  getDocFromCache,
  getDocs,
  limit,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  OperationType,
  auth,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { syncManager } from '../lib/syncManager';
import { buildInviteId, emailToMemberKey } from '../lib/rbac';
import { assertTenantScope } from '../lib/resilience';
import type {
  MemberStatus,
  RolePermissions,
  StoreInvite,
  StoreMember,
  UserRole,
} from '../types/erp';

function memberDocRef(storeId: string, memberId: string) {
  return doc(db, 'stores', assertTenantScope(storeId), 'members', memberId);
}

function inviteDocRef(storeId: string, memberId: string) {
  return doc(db, 'storeInvites', buildInviteId(assertTenantScope(storeId), memberId));
}

function makeAudit(storeId: string, action: string, summary: string, entityRef?: string) {
  const safeStoreId = assertTenantScope(storeId);
  const payload: Record<string, unknown> = {
    ownerId: safeStoreId,
    action: action.slice(0, 64),
    entity: 'member',
    summary: summary.slice(0, 300),
    createdAt: serverTimestamp(),
  };
  if (entityRef) payload.entityRef = entityRef.slice(0, 80);
  if (auth.currentUser?.email) payload.actorEmail = auth.currentUser.email.slice(0, 120);
  return payload;
}

export interface SaveMemberInput {
  isEdit?: boolean;
  email: string;
  displayName: string;
  phone?: string;
  role: UserRole;
  status: MemberStatus;
  permissions: RolePermissions;
  maxDiscountPct: number;
  assignedWarehouseId?: string;
  pinHash?: string;
  pinSalt?: string;
  note?: string;
  storeName: string;
}

export async function saveStoreMember(storeId: string, input: SaveMemberInput): Promise<void> {
  const cleanEmail = input.email.trim().toLowerCase().slice(0, 120);
  const memberId = emailToMemberKey(cleanEmail);
  const mRef = memberDocRef(storeId, memberId);
  const iRef = inviteDocRef(storeId, memberId);
  const safeMaxDisc = Math.max(0, Math.min(100, Math.round(Number(input.maxDiscountPct) || 0)));

  try {
    const batch = writeBatch(db);
    if (input.isEdit) {
      const upd: Record<string, unknown> = {
        displayName: input.displayName.trim().slice(0, 100),
        role: input.role,
        status: input.status,
        permissions: input.permissions,
        maxDiscountPct: safeMaxDisc,
        updatedAt: serverTimestamp(),
      };
      if (input.phone !== undefined) upd.phone = input.phone.trim().slice(0, 40);
      if (input.assignedWarehouseId !== undefined && input.assignedWarehouseId) {
        upd.assignedWarehouseId = input.assignedWarehouseId;
      }
      if (input.pinHash && input.pinSalt) {
        upd.pinHash = input.pinHash;
        upd.pinSalt = input.pinSalt;
      }
      if (input.note !== undefined) upd.note = input.note.trim().slice(0, 240);

      batch.update(mRef, upd);
      batch.update(iRef, {
        storeName: input.storeName.trim().slice(0, 120) || 'Akt_A_SS Store',
        role: input.role,
        status: input.status,
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(collection(db, 'stores', storeId, 'auditLogs')),
        makeAudit(
          storeId,
          'UPDATE_USER',
          `Updated ${input.displayName} (${cleanEmail}) · role=${input.role}, status=${input.status}`,
          cleanEmail,
        ),
      );
    } else {
      const payload: Record<string, unknown> = {
        ownerId: storeId,
        email: cleanEmail,
        displayName: input.displayName.trim().slice(0, 100),
        role: input.role,
        status: input.status,
        permissions: input.permissions,
        maxDiscountPct: safeMaxDisc,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (input.phone?.trim()) payload.phone = input.phone.trim().slice(0, 40);
      if (input.assignedWarehouseId) payload.assignedWarehouseId = input.assignedWarehouseId;
      if (input.pinHash && input.pinSalt) {
        payload.pinHash = input.pinHash;
        payload.pinSalt = input.pinSalt;
      }
      if (input.note?.trim()) payload.note = input.note.trim().slice(0, 240);

      batch.set(mRef, payload);
      batch.set(iRef, {
        ownerId: storeId,
        storeId,
        storeName: input.storeName.trim().slice(0, 120) || 'Akt_A_SS Store',
        email: cleanEmail,
        memberId,
        role: input.role,
        status: input.status,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(collection(db, 'stores', storeId, 'auditLogs')),
        makeAudit(
          storeId,
          'ADD_USER',
          `Added user ${input.displayName} (${cleanEmail}) as ${input.role}`,
          cleanEmail,
        ),
      );
    }
    await commitOfflineSafe(batch.commit(), `${input.isEdit ? 'Update' : 'Add'} user: ${input.displayName}`);
  } catch (error) {
    handleFirestoreError(
      error,
      input.isEdit ? OperationType.UPDATE : OperationType.CREATE,
      `stores/${storeId}/members/${memberId}`,
    );
  }
}

export async function updateMemberStatus(
  storeId: string,
  storeName: string,
  member: StoreMember,
  nextStatus: MemberStatus,
): Promise<void> {
  try {
    const batch = writeBatch(db);
    batch.update(memberDocRef(storeId, member.id), {
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
    batch.update(inviteDocRef(storeId, member.id), {
      storeName: storeName.trim().slice(0, 120) || 'Akt_A_SS Store',
      role: member.role,
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
    batch.set(
      doc(collection(db, 'stores', storeId, 'auditLogs')),
      makeAudit(
        storeId,
        nextStatus === 'suspended' ? 'SUSPEND_USER' : 'ACTIVATE_USER',
        `${nextStatus === 'suspended' ? 'Suspended' : 'Activated'} ${member.displayName} (${member.email})`,
        member.email,
      ),
    );
    await commitOfflineSafe(batch.commit(), `User status: ${member.displayName} → ${nextStatus}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}/members/${member.id}`);
  }
}

export async function removeStoreMember(storeId: string, member: StoreMember): Promise<void> {
  try {
    const batch = writeBatch(db);
    batch.delete(memberDocRef(storeId, member.id));
    batch.delete(inviteDocRef(storeId, member.id));
    batch.set(
      doc(collection(db, 'stores', storeId, 'auditLogs')),
      makeAudit(
        storeId,
        'REMOVE_USER',
        `Removed user ${member.displayName} (${member.email})`,
        member.email,
      ),
    );
    await commitOfflineSafe(batch.commit(), `Remove user: ${member.displayName}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `stores/${storeId}/members/${member.id}`);
  }
}

export async function updateMemberPin(
  storeId: string,
  member: StoreMember,
  pinHash: string,
  pinSalt: string,
): Promise<void> {
  try {
    const batch = writeBatch(db);
    batch.update(memberDocRef(storeId, member.id), {
      pinHash,
      pinSalt,
      updatedAt: serverTimestamp(),
    });
    batch.set(
      doc(collection(db, 'stores', storeId, 'auditLogs')),
      makeAudit(
        storeId,
        'UPDATE_USER_PIN',
        `Reset operator quick-switch PIN for ${member.displayName}`,
        member.email,
      ),
    );
    await commitOfflineSafe(batch.commit(), `Update PIN: ${member.displayName}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}/members/${member.id}`);
  }
}

export async function fetchMyStoreInvitesStrict(userEmail: string): Promise<StoreInvite[]> {
  const cleanEmail = userEmail.trim().toLowerCase();
  if (!cleanEmail) return [];
  const q = query(
    collection(db, 'storeInvites'),
    where('email', '==', cleanEmail),
    limit(15),
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<StoreInvite, 'id'>) }));
}

export async function fetchMyStoreInvites(userEmail: string): Promise<StoreInvite[]> {
  try {
    return await fetchMyStoreInvitesStrict(userEmail);
  } catch (error) {
    console.warn('Could not load store invites:', error);
    return [];
  }
}

export async function fetchMyMemberRecord(
  storeId: string,
  userEmail: string,
): Promise<StoreMember | null> {
  const memberId = emailToMemberKey(userEmail);
  try {
    let snap;
    if (!syncManager.isEffectivelyOnline()) {
      snap = await getDocFromCache(memberDocRef(storeId, memberId));
    } else {
      try {
        snap = await getDoc(memberDocRef(storeId, memberId));
      } catch (err) {
        try {
          snap = await getDocFromCache(memberDocRef(storeId, memberId));
        } catch {
          throw err;
        }
      }
    }
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<StoreMember, 'id'>) };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `stores/${storeId}/members/${memberId}`);
  }
}
