import type { SessionLogoutReason, SessionSecurityPolicy } from '../types/erp';

export const DEFAULT_SESSION_POLICY: SessionSecurityPolicy = {
  singleSessionEnabled: true,
  blockMultipleTabs: false,
  allowForceTakeover: false,
  idleTimeoutMinutes: 45,
  warningBeforeLogoutMinutes: 2,
  staleReleaseMinutes: 45,
  heartbeatIntervalMinutes: 5,
  lockOnWarning: false,
  showActiveDeviceDetails: true,
  enforceForOwners: true,
};

function clampNum(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function resolveSessionPolicy(
  raw?: Partial<SessionSecurityPolicy> | null,
): SessionSecurityPolicy {
  const idleRaw = Number(raw?.idleTimeoutMinutes);
  const idleTimeoutMinutes = Number.isFinite(idleRaw)
    ? idleRaw <= 0
      ? 0
      : clampNum(idleRaw, 5, 480, DEFAULT_SESSION_POLICY.idleTimeoutMinutes)
    : DEFAULT_SESSION_POLICY.idleTimeoutMinutes;

  const warningMax = idleTimeoutMinutes > 0 ? Math.max(1, Math.min(10, idleTimeoutMinutes - 1)) : 10;
  const warningBeforeLogoutMinutes = clampNum(
    raw?.warningBeforeLogoutMinutes,
    1,
    warningMax,
    Math.min(DEFAULT_SESSION_POLICY.warningBeforeLogoutMinutes, warningMax),
  );

  return {
    singleSessionEnabled:
      typeof raw?.singleSessionEnabled === 'boolean'
        ? raw.singleSessionEnabled
        : DEFAULT_SESSION_POLICY.singleSessionEnabled,
    blockMultipleTabs:
      typeof raw?.blockMultipleTabs === 'boolean'
        ? raw.blockMultipleTabs
        : DEFAULT_SESSION_POLICY.blockMultipleTabs,
    allowForceTakeover:
      typeof raw?.allowForceTakeover === 'boolean'
        ? raw.allowForceTakeover
        : DEFAULT_SESSION_POLICY.allowForceTakeover,
    idleTimeoutMinutes,
    warningBeforeLogoutMinutes,
    staleReleaseMinutes: clampNum(
      raw?.staleReleaseMinutes,
      10,
      480,
      DEFAULT_SESSION_POLICY.staleReleaseMinutes,
    ),
    heartbeatIntervalMinutes: clampNum(
      raw?.heartbeatIntervalMinutes,
      1,
      15,
      DEFAULT_SESSION_POLICY.heartbeatIntervalMinutes,
    ),
    lockOnWarning:
      typeof raw?.lockOnWarning === 'boolean'
        ? raw.lockOnWarning
        : DEFAULT_SESSION_POLICY.lockOnWarning,
    showActiveDeviceDetails:
      typeof raw?.showActiveDeviceDetails === 'boolean'
        ? raw.showActiveDeviceDetails
        : DEFAULT_SESSION_POLICY.showActiveDeviceDetails,
    enforceForOwners:
      typeof raw?.enforceForOwners === 'boolean'
        ? raw.enforceForOwners
        : DEFAULT_SESSION_POLICY.enforceForOwners,
  };
}

export interface DetectedDeviceInfo {
  deviceLabel: string;
  browser: string;
  os: string;
  deviceType: 'desktop' | 'tablet' | 'mobile';
}

export function getCurrentDeviceInfo(): DetectedDeviceInfo {
  if (typeof navigator === 'undefined') {
    return { deviceLabel: 'Unknown Device', browser: 'Unknown', os: 'Unknown', deviceType: 'desktop' };
  }
  const ua = navigator.userAgent || '';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser/i.test(ua)) browser = 'Samsung Browser';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  let os = 'Unknown OS';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let deviceType: 'desktop' | 'tablet' | 'mobile' = 'desktop';
  if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) {
    deviceType = 'tablet';
  } else if (/iPhone|Mobile|Android/i.test(ua)) {
    deviceType = 'mobile';
  }

  return {
    deviceLabel: `${browser} · ${os}`.slice(0, 120),
    browser: browser.slice(0, 40),
    os: os.slice(0, 40),
    deviceType,
  };
}

export function formatCountdownMmSs(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatSessionTimestamp(ms: number | undefined | null): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  try {
    return new Date(ms).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

export function formatRelativeAge(ms: number | undefined | null): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  return `${diffHr}h ${diffMin % 60}m ago`;
}

const LOGOUT_NOTICE_KEY = 'akt_ass_logout_notice_v1';

export interface SessionLogoutNotice {
  reason: SessionLogoutReason;
  detail?: string;
  atMs: number;
}

export function setLogoutNotice(reason: SessionLogoutReason, detail?: string): void {
  try {
    const payload: SessionLogoutNotice = { reason, detail, atMs: Date.now() };
    sessionStorage.setItem(LOGOUT_NOTICE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage errors
  }
}

export function getLogoutNotice(): SessionLogoutNotice | null {
  try {
    const raw = sessionStorage.getItem(LOGOUT_NOTICE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SessionLogoutNotice;
    if (!parsed || typeof parsed !== 'object' || !parsed.reason) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearLogoutNotice(): void {
  try {
    sessionStorage.removeItem(LOGOUT_NOTICE_KEY);
  } catch {
    // ignore storage errors
  }
}
