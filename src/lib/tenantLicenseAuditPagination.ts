import {
  collection,
  getDocsFromServer,
  limit,
  orderBy,
  query,
  startAfter,
  type DocumentData,
  type QueryDocumentSnapshot,
  type Firestore,
} from 'firebase/firestore';
import type { TenantLicense } from '../types/erp';

export interface TenantLicenseAuditPage {
  licenses: TenantLicense[];
  pagesRead: number;
  documentsRead: number;
  complete: boolean;
  lastDocumentId: string | null;
}

/**
 * Explicit, read-only server scan. Each page is bounded and advances by the
 * last document snapshot. A failure rejects the scan; partial data is never
 * reported as a complete audit.
 */
export async function readAllTenantLicensesForAudit(
  db: Firestore,
  pageSize = 100,
  onPage?: (progress: { pagesRead: number; documentsRead: number }) => void,
): Promise<TenantLicenseAuditPage> {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 250) {
    throw new Error('Audit page size must be an integer between 1 and 250.');
  }

  const licenses: TenantLicense[] = [];
  let cursor: QueryDocumentSnapshot<DocumentData> | undefined;
  let pagesRead = 0;
  let documentsRead = 0;

  while (true) {
    const base = query(
      collection(db, 'tenantLicenses'),
      orderBy('__name__'),
      limit(pageSize),
    );
    const pageQuery = cursor
      ? query(base, startAfter(cursor))
      : base;
    const snapshot = await getDocsFromServer(pageQuery);
    pagesRead += 1;
    documentsRead += snapshot.size;
    for (const item of snapshot.docs) {
      licenses.push({
        id: item.id,
        ...(item.data() as Omit<TenantLicense, 'id'>),
      });
    }
    onPage?.({ pagesRead, documentsRead });
    if (snapshot.size < pageSize) {
      return {
        licenses,
        pagesRead,
        documentsRead,
        complete: true,
        lastDocumentId: snapshot.docs.at(-1)?.id ?? null,
      };
    }
    cursor = snapshot.docs.at(-1);
    if (!cursor) {
      throw new Error('Audit pagination did not advance; refusing incomplete result.');
    }
  }
}
