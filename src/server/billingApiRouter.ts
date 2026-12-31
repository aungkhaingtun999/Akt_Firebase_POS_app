import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  buildTenantBillingRecords,
  type BillingTier,
  type SettlementCycle,
} from '../lib/saasBilling.ts';
import {
  getPublishedVersion,
  previewPricingChangeImpact,
  seedDefaultPricingVersions,
  type PriceChangePolicy,
  type PricingPlanVersion,
} from '../lib/dynamicPricing.ts';
import {
  aggregateStoreSalesVolume,
  buildTenantBillingSummary,
  computePlatformRevenueDashboard,
  getPreviousUtcMonthKey,
  getUtcMonthKey,
  planBulkBillingRun,
  type CommissionSettlementRecord,
  type CommissionSettlementStatus,
  type TenantSalesVolumeSnapshot,
} from '../lib/platformRevenue.ts';
import { verifyTenantAccess } from '../lib/saas.ts';
import type { Sale, TenantLicense, TenantPayment } from '../types/erp.ts';

const PLATFORM_ADMIN_EMAIL = 'aungkhaingtun.999@gmail.com';
const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

const VALID_TIERS = new Set<BillingTier>(['free', 'basic', 'pro', 'enterprise']);
const VALID_POLICIES = new Set<PriceChangePolicy>([
  'NEW_CUSTOMERS_ONLY',
  'EXISTING_AT_RENEWAL',
  'GRANDFATHER',
  'SCHEDULED',
]);
const VALID_CYCLES = new Set<SettlementCycle>(['daily', 'monthly']);
const VALID_SETTLEMENT_STATUSES = new Set<CommissionSettlementStatus>([
  'pending',
  'invoiced',
  'paid',
  'past_due',
  'grace',
  'suspended',
]);

interface FirebaseConfig {
  projectId: string;
  firestoreDatabaseId: string;
}

interface VerifiedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  idToken: string;
}

interface AuthenticatedRequest extends Request {
  authUser?: VerifiedUser;
}

function loadFirebaseConfig(): FirebaseConfig {
  const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<FirebaseConfig>;
  const projectId = process.env.FIREBASE_PROJECT_ID || raw.projectId || '';
  const firestoreDatabaseId =
    process.env.FIRESTORE_DATABASE_ID || raw.firestoreDatabaseId || '(default)';
  if (!projectId) {
    throw new Error('Missing Firebase projectId in firebase-applet-config.json');
  }
  return { projectId, firestoreDatabaseId };
}

let cachedCerts: { certs: Record<string, string>; expiresAtMs: number } | null = null;

async function getGooglePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedCerts && cachedCerts.expiresAtMs > now) {
    return cachedCerts.certs;
  }
  const resp = await fetch(FIREBASE_CERTS_URL, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!resp.ok) {
    throw new Error(`Unable to fetch Firebase public keys (${resp.status})`);
  }
  const certs = (await resp.json()) as Record<string, string>;
  const cacheControl = resp.headers.get('cache-control') || '';
  const match = cacheControl.match(/max-age=(\d+)/i);
  const ttlSec = match ? Math.min(86_400, Math.max(60, Number(match[1]))) : 3_600;
  cachedCerts = { certs, expiresAtMs: now + ttlSec * 1_000 };
  return certs;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const buf = Buffer.from(segment, 'base64url');
  return JSON.parse(buf.toString('utf8')) as T;
}

async function verifyFirebaseIdToken(idToken: string, projectId: string): Promise<VerifiedUser> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported token algorithm');
  }

  const certs = await getGooglePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) {
    throw new Error('Unknown signing key id');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const sigBuf = Buffer.from(signatureB64, 'base64url');
  if (!verifier.verify(certPem, sigBuf)) {
    throw new Error('Invalid token signature');
  }

  const payload = decodeBase64UrlJson<{
    aud?: string;
    iss?: string;
    exp?: number;
    iat?: number;
    sub?: string;
    email?: string;
    email_verified?: boolean;
  }>(payloadB64);

  const nowSec = Math.floor(Date.now() / 1_000);
  if (payload.aud !== projectId) throw new Error('Invalid token audience');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Invalid token issuer');
  }
  if (!payload.exp || payload.exp <= nowSec) throw new Error('Token expired');
  if (!payload.iat || payload.iat > nowSec + 60) throw new Error('Token issued in future');
  if (!payload.sub || typeof payload.sub !== 'string') throw new Error('Missing token subject');
  if (!payload.email || typeof payload.email !== 'string') throw new Error('Missing token email');
  if (payload.email_verified !== true) throw new Error('Email is not verified');

  return {
    uid: payload.sub,
    email: payload.email.trim().toLowerCase(),
    emailVerified: true,
    idToken,
  };
}

// ============================================================================
// Minimal Firestore REST v1 decoder (forwards caller Bearer token -> Rules enforced)
// ============================================================================

type FsValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { nullValue: null }
  | { timestampValue: string }
  | { arrayValue: { values?: FsValue[] } }
  | { mapValue: { fields?: Record<string, FsValue> } };

interface FsDoc {
  name: string;
  fields?: Record<string, FsValue>;
}

function decodeFsValue(val: FsValue | undefined): unknown {
  if (!val) return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return val.booleanValue;
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return new Date(val.timestampValue).getTime();
  if ('arrayValue' in val) return (val.arrayValue.values ?? []).map(decodeFsValue);
  if ('mapValue' in val) return decodeFsFields(val.mapValue.fields);
  return undefined;
}

function decodeFsFields(fields?: Record<string, FsValue>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields) return out;
  for (const [k, v] of Object.entries(fields)) {
    out[k] = decodeFsValue(v);
  }
  return out;
}

function firestoreBaseUrl(cfg: FirebaseConfig): string {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents`;
}

async function fsListCollection(
  cfg: FirebaseConfig,
  idToken: string,
  collectionPath: string,
  pageSize = 200,
  maxPages = 20,
): Promise<Record<string, unknown>[]> {
  const safeSize = Math.min(300, Math.max(1, pageSize));
  const results: Record<string, unknown>[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const qs = new URLSearchParams({ pageSize: String(safeSize) });
    if (pageToken) qs.set('pageToken', pageToken);
    const url = `${firestoreBaseUrl(cfg)}/${collectionPath}?${qs.toString()}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.status === 404) break;
    if (!resp.ok) {
      throw new Error(`Firestore list failed (${resp.status}) on ${collectionPath}`);
    }
    const body = (await resp.json()) as { documents?: FsDoc[]; nextPageToken?: string };
    for (const d of body.documents ?? []) {
      const id = d.name.split('/').pop() || '';
      results.push({ id, ...decodeFsFields(d.fields) });
    }
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return results;
}

async function fsGetDoc(
  cfg: FirebaseConfig,
  idToken: string,
  docPath: string,
): Promise<Record<string, unknown> | null> {
  const url = `${firestoreBaseUrl(cfg)}/${docPath}`;
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(`Firestore get failed (${resp.status}) on ${docPath}`);
  }
  const body = (await resp.json()) as FsDoc;
  const id = body.name.split('/').pop() || '';
  return { id, ...decodeFsFields(body.fields) };
}

function parseVersionFromDoc(d: Record<string, unknown>): PricingPlanVersion | null {
  try {
    const tier = String(d.tier || '') as BillingTier;
    if (!VALID_TIERS.has(tier)) return null;
    return {
      versionId: String(d.versionId || d.id || ''),
      versionNumber: Number(d.versionNumber) || 1,
      tier,
      status: String(d.status || 'draft') as PricingPlanVersion['status'],
      label: String(d.label || ''),
      monthlyFees: JSON.parse(String(d.monthlyFeesJson || '{}')),
      annualFees: JSON.parse(String(d.annualFeesJson || '{}')),
      regionOverrides: JSON.parse(String(d.regionOverridesJson || '[]')),
      featureFlags: JSON.parse(String(d.featureFlagsJson || '{}')),
      commissionBps: Number(d.commissionBps) || 0,
      flatTxFeeMmk: Number(d.flatTxFeeMmk) || 0,
      durationDays: Number(d.durationDays) || 30,
      policy: String(d.policy || 'EXISTING_AT_RENEWAL') as PriceChangePolicy,
      effectiveAtMs: Number(d.effectiveAtMs) || Date.now(),
      scheduledPublishAtMs: typeof d.scheduledPublishAtMs === 'number' ? d.scheduledPublishAtMs : null,
      impactReviewedAtMs: typeof d.impactReviewedAtMs === 'number' ? d.impactReviewedAtMs : null,
      impactReviewedBy: typeof d.impactReviewedBy === 'string' ? d.impactReviewedBy : null,
      impactSummary:
        typeof d.impactSummaryJson === 'string' && d.impactSummaryJson
          ? JSON.parse(d.impactSummaryJson)
          : null,
      approvalRef: typeof d.approvalRef === 'string' ? d.approvalRef : null,
      approvedAtMs: typeof d.approvedAtMs === 'number' ? d.approvedAtMs : null,
      approvedBy: typeof d.approvedBy === 'string' ? d.approvedBy : null,
      changeSummary: String(d.changeSummary || ''),
      rollbackFromVersionId: typeof d.rollbackFromVersionId === 'string' ? d.rollbackFromVersionId : null,
      createdBy: String(d.createdBy || 'platform_admin'),
      createdAtMs: Number(d.createdAtMs) || Date.now(),
      publishedAtMs: typeof d.publishedAtMs === 'number' ? d.publishedAtMs : null,
      publishedBy: typeof d.publishedBy === 'string' ? d.publishedBy : null,
    };
  } catch {
    return null;
  }
}

function mergeWithBaselineVersions(remote: PricingPlanVersion[]): PricingPlanVersion[] {
  const seeds = seedDefaultPricingVersions();
  if (remote.length === 0) return seeds;
  const remoteIds = new Set(remote.map((r) => r.versionId));
  const coveredTiers = new Set(
    remote.filter((r) => r.status === 'published').map((r) => r.tier),
  );
  const fallbacks = seeds.filter(
    (s) => !remoteIds.has(s.versionId) && s.status === 'published' && !coveredTiers.has(s.tier),
  );
  return [...remote, ...fallbacks];
}

function isValidPeriodKey(val: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(val);
}

function isValidSafeId(val: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(val);
}

function parseBoundedInt(raw: unknown, fallback: number, min: number, max: number): number | null {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function createBillingApiRouter(): express.Router {
  const router = express.Router();
  const cfg = loadFirebaseConfig();

  // Disable caching on financial endpoints & never send wildcard CORS
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  router.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'billing-api-v1' });
  });

  // Strict server-side Firebase ID token verification for all data routes
  const requireAuth = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const header = req.headers.authorization || '';
      if (!header.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Missing Bearer Authorization header.' });
        return;
      }
      const token = header.slice(7).trim();
      if (!token) {
        res.status(401).json({ error: 'Empty Bearer token.' });
        return;
      }
      req.authUser = await verifyFirebaseIdToken(token, cfg.projectId);
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
    }
  };

  const requirePlatformAdmin = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.authUser || req.authUser.email !== PLATFORM_ADMIN_EMAIL) {
      res.status(403).json({ error: 'Platform administrator access required.' });
      return;
    }
    next();
  };

  // Helper: fetch sales volume for stores within periodKey using caller's Bearer token
  // Bounded worker pool avoids unbounded socket bursts as tenant count grows.
  async function loadStoreVolumes(
    idToken: string,
    storeIds: string[],
    periodKey: string,
  ): Promise<Record<string, TenantSalesVolumeSnapshot>> {
    const map: Record<string, TenantSalesVolumeSnapshot> = {};
    const unique = Array.from(new Set(storeIds.filter((sid) => isValidSafeId(sid))));
    const CONCURRENCY = 6;
    let cursor = 0;

    const workers = Array.from({ length: Math.min(CONCURRENCY, unique.length) }, async () => {
      while (cursor < unique.length) {
        const sid = unique[cursor];
        cursor += 1;
        try {
          const docs = await fsListCollection(cfg, idToken, `stores/${sid}/sales`, 300, 20);
          map[sid] = aggregateStoreSalesVolume(sid, docs as unknown as Sale[], periodKey);
        } catch {
          // Leave absent if store has no sales or caller lacks read scope
        }
      }
    });
    await Promise.all(workers);
    return map;
  }

  // --------------------------------------------------------------------------
  // 1. GET /api/v1/pricing/preview
  //    Calculates MRR + Commission Revenue impact (current vs projected)
  // --------------------------------------------------------------------------
  router.get('/pricing/preview', requireAuth, requirePlatformAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const tier = String(req.query.tier || 'pro') as BillingTier;
      if (!VALID_TIERS.has(tier)) {
        res.status(400).json({ error: 'Invalid tier. Must be free, basic, pro, or enterprise.' });
        return;
      }

      const policy = String(req.query.policy || 'EXISTING_AT_RENEWAL') as PriceChangePolicy;
      if (!VALID_POLICIES.has(policy)) {
        res.status(400).json({ error: 'Invalid policy.' });
        return;
      }

      const periodKey = req.query.period_key ? String(req.query.period_key) : getUtcMonthKey();
      if (!isValidPeriodKey(periodKey)) {
        res.status(400).json({ error: 'Invalid period_key. Expected YYYY-MM.' });
        return;
      }

      const idToken = req.authUser!.idToken;
      const [licenseDocs, paymentDocs, versionDocs] = await Promise.all([
        fsListCollection(cfg, idToken, 'tenantLicenses', 200),
        fsListCollection(cfg, idToken, 'tenantPayments', 500),
        fsListCollection(cfg, idToken, 'pricingVersions', 100),
      ]);

      const versions = mergeWithBaselineVersions(
        versionDocs.map(parseVersionFromDoc).filter((v): v is PricingPlanVersion => Boolean(v)),
      );
      const currentPub = getPublishedVersion(versions, tier);
      if (!currentPub) {
        res.status(404).json({ error: `No published version found for tier ${tier}.` });
        return;
      }

      const commissionBps = parseBoundedInt(req.query.commission_bps, currentPub.commissionBps, 0, 2_500);
      const flatTxFeeMmk = parseBoundedInt(req.query.flat_fee_mmk, currentPub.flatTxFeeMmk, 0, 1_000_000);
      const monthlyFeeMmk = parseBoundedInt(req.query.monthly_fee_mmk, currentPub.monthlyFees.MMK, 0, 100_000_000);
      const hasVolumeParam = req.query.volume_mmk !== undefined && req.query.volume_mmk !== '';
      const hasTxParam = req.query.tx_count !== undefined && req.query.tx_count !== '';
      const overrideVolume = hasVolumeParam ? parseBoundedInt(req.query.volume_mmk, 0, 0, 100_000_000_000) : null;
      const overrideTxCount = hasTxParam ? parseBoundedInt(req.query.tx_count, 0, 0, 10_000_000) : null;

      if (
        commissionBps === null ||
        flatTxFeeMmk === null ||
        monthlyFeeMmk === null ||
        (hasVolumeParam && overrideVolume === null) ||
        (hasTxParam && overrideTxCount === null)
      ) {
        res.status(400).json({ error: 'Invalid numeric parameter.' });
        return;
      }

      const licenses = licenseDocs as unknown as TenantLicense[];
      const payments = paymentDocs as unknown as TenantPayment[];
      const records = buildTenantBillingRecords(licenses, payments);
      const tierStoreIds = records.filter((r) => r.tier === tier).map((r) => r.tenant_id);
      const volumeSnapshots = await loadStoreVolumes(idToken, tierStoreIds, periodKey);

      const volumeByTenantId: Record<string, { volumeMmk: number; txCount: number }> = {};
      for (const r of records) {
        if (r.tier !== tier) continue;
        const snap = volumeSnapshots[r.tenant_id];
        if (snap) {
          volumeByTenantId[r.tenant_id] = {
            volumeMmk: snap.monthlySalesVolumeMmk,
            txCount: snap.monthlyTxCount,
          };
        }
      }

      // If caller supplies synthetic volume_mmk without tenant data, preview against a single bucket
      if (overrideVolume !== null && tierStoreIds.length > 0) {
        const shareVol = Math.round(overrideVolume / tierStoreIds.length);
        const shareTx = Math.round((overrideTxCount ?? 0) / tierStoreIds.length);
        for (const sid of tierStoreIds) {
          volumeByTenantId[sid] = { volumeMmk: shareVol, txCount: shareTx };
        }
      }

      const candidate: PricingPlanVersion = {
        ...currentPub,
        versionId: 'api_preview',
        status: 'draft',
        policy,
        commissionBps,
        flatTxFeeMmk,
        monthlyFees: { ...currentPub.monthlyFees, MMK: monthlyFeeMmk },
        annualFees: { ...currentPub.annualFees, MMK: monthlyFeeMmk * 10 },
      };

      const impact = previewPricingChangeImpact({
        candidate,
        tenants: records,
        currentPublishedVersion: currentPub,
        volumeByTenantId,
      });

      res.json({
        tier,
        policy,
        period_key: periodKey,
        affected_tenants_count: impact.affectedTenantsCount,
        grandfathered_tenants_count: impact.grandfatheredTenantsCount,
        total_tier_tenants: impact.totalTierTenants,
        current_mrr: impact.currentMonthlyRevenueMmk,
        projected_mrr: impact.projectedMonthlyRevenueMmk,
        mrr_delta: impact.monthlyDeltaMmk,
        mrr_delta_pct: impact.monthlyDeltaPct,
        total_tier_volume_mmk: impact.totalTierVolumeMmk,
        total_tier_tx_count: impact.totalTierTxCount,
        current_commission_bps: impact.currentCommissionBps,
        projected_commission_bps: impact.projectedCommissionBps,
        current_flat_fee_mmk: impact.currentFlatFeeMmk,
        projected_flat_fee_mmk: impact.projectedFlatFeeMmk,
        current_commission_revenue: impact.currentCommissionRevenueMmk,
        projected_commission_revenue: impact.projectedCommissionRevenueMmk,
        commission_delta: impact.commissionDeltaMmk,
        current_total_revenue: impact.currentTotalRevenueMmk,
        projected_total_revenue: impact.projectedTotalRevenueMmk,
        total_revenue_delta: impact.totalDeltaMmk,
      });
    } catch {
      res.status(500).json({ error: 'Unable to compute pricing impact preview.' });
    }
  });

  // --------------------------------------------------------------------------
  // 2. GET /api/v1/dashboard/revenue
  //    Subscription MRR + Commission Earned + Unsettled + Total + Top Tenants
  // --------------------------------------------------------------------------
  router.get('/dashboard/revenue', requireAuth, requirePlatformAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const periodKey = req.query.period_key ? String(req.query.period_key) : getUtcMonthKey();
      if (!isValidPeriodKey(periodKey)) {
        res.status(400).json({ error: 'Invalid period_key. Expected YYYY-MM.' });
        return;
      }

      const idToken = req.authUser!.idToken;
      const [licenseDocs, paymentDocs, versionDocs, settlementDocs] = await Promise.all([
        fsListCollection(cfg, idToken, 'tenantLicenses', 200),
        fsListCollection(cfg, idToken, 'tenantPayments', 500),
        fsListCollection(cfg, idToken, 'pricingVersions', 100),
        fsListCollection(cfg, idToken, 'commissionSettlements', 200),
      ]);

      const licenses = licenseDocs as unknown as TenantLicense[];
      const payments = paymentDocs as unknown as TenantPayment[];
      const versions = mergeWithBaselineVersions(
        versionDocs.map(parseVersionFromDoc).filter((v): v is PricingPlanVersion => Boolean(v)),
      );
      const settlements = settlementDocs as unknown as CommissionSettlementRecord[];
      const records = buildTenantBillingRecords(licenses, payments);
      const volumeByStoreId = await loadStoreVolumes(
        idToken,
        records.map((r) => r.tenant_id),
        periodKey,
      );

      const dashboard = computePlatformRevenueDashboard({
        records,
        versions,
        volumeByStoreId,
        settlements,
        periodKey,
      });

      res.json(dashboard);
    } catch {
      res.status(500).json({ error: 'Unable to load platform revenue dashboard.' });
    }
  });

  // --------------------------------------------------------------------------
  // 2b. GET /api/v1/tenants/:id/access-check
  //     Server-side authorization check for deleted, expired, suspended, or missing tenants
  // --------------------------------------------------------------------------
  router.get('/tenants/:id/access-check', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const tenantId = String(req.params.id || '');
      if (!isValidSafeId(tenantId)) {
        res.status(400).json({ error: 'Invalid tenant ID format.' });
        return;
      }

      const user = req.authUser!;
      const isAdmin = user.email === PLATFORM_ADMIN_EMAIL;
      const licDoc = await fsGetDoc(cfg, user.idToken, `tenantLicenses/${tenantId}`);
      if (!licDoc) {
        res.status(403).json({
          allowed: false,
          code: 'missing',
          forceSignOut: !isAdmin,
          error: 'This store account no longer exists or has been removed by the platform administrator.',
        });
        return;
      }

      const license = licDoc as unknown as TenantLicense;
      const storedId = String(license.storeId || licDoc.id || '').trim();
      const ownerEmail = String(license.ownerEmail || '').trim().toLowerCase();
      if (storedId !== tenantId) {
        res.status(403).json({
          allowed: false,
          code: 'inconsistent_store_id',
          forceSignOut: !isAdmin,
          error: 'Tenant identity verification failed.',
        });
        return;
      }

      if (!isAdmin && user.uid !== tenantId && ownerEmail !== user.email) {
        res.status(403).json({
          allowed: false,
          code: 'forbidden',
          forceSignOut: false,
          error: 'Forbidden: caller does not own this tenant store.',
        });
        return;
      }

      const access = verifyTenantAccess(license, {
        userEmail: user.email,
        requireSyncEnabled: true,
        allowTrial: true,
      });
      if (!access.allowed) {
        res.status(403).json({
          allowed: false,
          code: access.reasonCode || 'access_denied',
          forceSignOut: access.reasonCode === 'deleted' || access.reasonCode === 'missing',
          error: access.message || 'Tenant access revoked or inactive.',
        });
        return;
      }

      res.json({
        allowed: true,
        storeId: tenantId,
        status: license.status,
        syncEnabled: license.syncEnabled === true,
      });
    } catch {
      res.status(500).json({ error: 'Unable to verify tenant authorization.' });
    }
  });

  // --------------------------------------------------------------------------
  // 3. GET /api/v1/tenants/:id/billing-summary
  //    Platform Admin OR verified tenant owner (own store only)
  // --------------------------------------------------------------------------
  router.get('/tenants/:id/billing-summary', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const tenantId = String(req.params.id || '');
      if (!isValidSafeId(tenantId)) {
        res.status(400).json({ error: 'Invalid tenant ID format.' });
        return;
      }

      const periodKey = req.query.period_key ? String(req.query.period_key) : getUtcMonthKey();
      if (!isValidPeriodKey(periodKey)) {
        res.status(400).json({ error: 'Invalid period_key. Expected YYYY-MM.' });
        return;
      }

      const user = req.authUser!;
      const isAdmin = user.email === PLATFORM_ADMIN_EMAIL;
      const licDoc = await fsGetDoc(cfg, user.idToken, `tenantLicenses/${tenantId}`);
      if (!licDoc) {
        res.status(404).json({ error: 'Tenant license not found.' });
        return;
      }

      const license = licDoc as unknown as TenantLicense;
      const storedId = String(license.storeId || licDoc.id || '').trim();
      const ownerEmail = String(license.ownerEmail || '').trim().toLowerCase();
      if (storedId !== tenantId) {
        res.status(403).json({
          error: 'Tenant identity verification failed.',
          code: 'inconsistent_store_id',
          forceSignOut: !isAdmin,
        });
        return;
      }
      if (!isAdmin && user.uid !== tenantId && ownerEmail !== user.email) {
        res.status(403).json({ error: 'Forbidden: cannot inspect another tenant billing summary.' });
        return;
      }

      if (!isAdmin) {
        const access = verifyTenantAccess(license, {
          userEmail: user.email,
          requireSyncEnabled: true,
          allowTrial: true,
        });
        if (!access.allowed) {
          res.status(403).json({
            error: access.message || 'Tenant access revoked or inactive.',
            code: access.reasonCode || 'access_denied',
            forceSignOut: access.reasonCode === 'deleted' || access.reasonCode === 'missing',
          });
          return;
        }
      }

      const [paymentDocs, versionDocs, settlementDocs, saleDocs] = await Promise.all([
        fsListCollection(cfg, user.idToken, 'tenantPayments', 200).catch(() => []),
        fsListCollection(cfg, user.idToken, 'pricingVersions', 100).catch(() => []),
        isAdmin ? fsListCollection(cfg, user.idToken, 'commissionSettlements', 200).catch(() => []) : Promise.resolve([]),
        fsListCollection(cfg, user.idToken, `stores/${tenantId}/sales`, 500).catch(() => []),
      ]);

      const scopedPayments = (paymentDocs as unknown as TenantPayment[]).filter((p) => p.storeId === tenantId);
      const versions = mergeWithBaselineVersions(
        versionDocs.map(parseVersionFromDoc).filter((v): v is PricingPlanVersion => Boolean(v)),
      );
      const settlements = (settlementDocs as unknown as CommissionSettlementRecord[]).filter(
        (s) => s.tenantId === tenantId,
      );
      const records = buildTenantBillingRecords([license], scopedPayments);
      const volumeSnapshot = aggregateStoreSalesVolume(tenantId, saleDocs as unknown as Sale[], periodKey);

      const summary = buildTenantBillingSummary({
        record: records[0],
        versions,
        volumeSnapshot,
        settlements,
        periodKey,
      });

      res.json(summary);
    } catch {
      res.status(500).json({ error: 'Unable to load tenant billing summary.' });
    }
  });

  // --------------------------------------------------------------------------
  // 4. GET /api/v1/commissions/settlements
  //    Filterable by tenant_id, cycle, status, period_key
  // --------------------------------------------------------------------------
  router.get('/commissions/settlements', requireAuth, requirePlatformAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const tenantId = req.query.tenant_id ? String(req.query.tenant_id) : null;
      const cycle = req.query.cycle ? (String(req.query.cycle) as SettlementCycle) : null;
      const status = req.query.status ? (String(req.query.status) as CommissionSettlementStatus) : null;
      const periodKey = req.query.period_key ? String(req.query.period_key) : null;

      if (tenantId && !isValidSafeId(tenantId)) {
        res.status(400).json({ error: 'Invalid tenant_id filter.' });
        return;
      }
      if (cycle && !VALID_CYCLES.has(cycle)) {
        res.status(400).json({ error: 'Invalid cycle filter. Expected daily or monthly.' });
        return;
      }
      if (status && !VALID_SETTLEMENT_STATUSES.has(status)) {
        res.status(400).json({ error: 'Invalid status filter.' });
        return;
      }
      if (periodKey && !isValidPeriodKey(periodKey)) {
        res.status(400).json({ error: 'Invalid period_key filter. Expected YYYY-MM.' });
        return;
      }

      const docs = await fsListCollection(cfg, req.authUser!.idToken, 'commissionSettlements', 200);
      let items = docs as unknown as CommissionSettlementRecord[];
      if (tenantId) items = items.filter((s) => s.tenantId === tenantId);
      if (cycle) items = items.filter((s) => s.cycle === cycle);
      if (status) items = items.filter((s) => s.status === status);
      if (periodKey) items = items.filter((s) => s.periodKey === periodKey || s.periodKey.startsWith(`${periodKey}-`));
      items.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));

      const totalCommissionMmk = items.reduce((s, r) => s + (Number(r.totalCommissionMmk) || 0), 0);
      const totalPaidMmk = items.reduce((s, r) => s + (Number(r.paidAmountMmk) || 0), 0);
      const totalOutstandingMmk = items.reduce((s, r) => s + (Number(r.outstandingAmountMmk) || 0), 0);

      res.json({
        count: items.length,
        totals: {
          total_commission_mmk: totalCommissionMmk,
          total_paid_mmk: totalPaidMmk,
          total_outstanding_mmk: totalOutstandingMmk,
        },
        items,
      });
    } catch {
      res.status(500).json({ error: 'Unable to list commission settlements.' });
    }
  });

  // --------------------------------------------------------------------------
  // 5. GET /api/v1/commissions/bulk-plan
  //    Previews an idempotent bulk billing run for a custom period_key (or previous month)
  // --------------------------------------------------------------------------
  router.get('/commissions/bulk-plan', requireAuth, requirePlatformAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const idToken = req.authUser!.idToken;
      const periodKey = req.query.period_key ? String(req.query.period_key) : getPreviousUtcMonthKey();
      if (!isValidPeriodKey(periodKey)) {
        res.status(400).json({ error: 'Invalid period_key format. Expected YYYY-MM.' });
        return;
      }
      const skipZeroCommission = req.query.skip_zero !== 'false';
      const skipAlreadyIssued = req.query.skip_existing !== 'false';

      const [licenseDocs, paymentDocs, versionDocs, settlementDocs] = await Promise.all([
        fsListCollection(cfg, idToken, 'tenantLicenses', 300),
        fsListCollection(cfg, idToken, 'tenantPayments', 200),
        fsListCollection(cfg, idToken, 'pricingVersions', 120).catch(() => []),
        fsListCollection(cfg, idToken, 'commissionSettlements', 200),
      ]);

      const licenses = licenseDocs as unknown as TenantLicense[];
      const payments = paymentDocs as unknown as TenantPayment[];
      const remoteVersions = versionDocs
        .map(parseVersionFromDoc)
        .filter((v): v is PricingPlanVersion => Boolean(v));
      const versions = mergeWithBaselineVersions(remoteVersions);
      const settlements = settlementDocs as unknown as CommissionSettlementRecord[];
      const records = buildTenantBillingRecords(licenses, payments);
      const volumeByStoreId = await loadStoreVolumes(
        idToken,
        records.map((r) => r.tenant_id),
        periodKey,
      );

      const plan = planBulkBillingRun({
        records,
        versions,
        volumeByStoreId,
        settlements,
        periodKey,
        skipZeroCommission,
        skipAlreadyIssued,
      });

      res.json({
        period_key: plan.periodKey,
        default_auto_period: getPreviousUtcMonthKey(),
        total_commission_mmk: plan.totalCommissionMmk,
        eligible_count: plan.toIssue.length,
        to_issue: plan.toIssue.map((item) => ({
          tenant_id: item.tenantId,
          business_name: item.businessName,
          owner_email: item.ownerEmail,
          volume_mmk: item.volumeMmk,
          tx_count: item.txCount,
          commission_mmk: item.commissionMmk,
          invoice_no: item.invoiceNo,
          existing_status: item.existingStatus,
        })),
        skipped_paid: plan.skippedPaid,
        skipped_existing: plan.skippedExisting,
        skipped_zero: plan.skippedZero,
      });
    } catch {
      res.status(500).json({ error: 'Unable to compute bulk billing plan.' });
    }
  });

  return router;
}
