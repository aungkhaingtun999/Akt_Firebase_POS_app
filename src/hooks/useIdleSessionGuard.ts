import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getActivityStorageKey,
  heartbeatUserSession,
  readSharedActivityTimestamp,
  writeSharedActivityTimestamp,
} from '../services/sessionService';
import type { SessionSecurityPolicy } from '../types/erp';

interface UseIdleSessionGuardOptions {
  enabled: boolean;
  uid: string;
  sessionId: string | null;
  storeId?: string | null;
  policy: SessionSecurityPolicy;
  isOwnerOrAdmin: boolean;
  onTimeout: () => void;
  onLockOnWarning?: () => void;
  onSessionRevoked?: () => void;
}

export interface IdleSessionGuardState {
  warningOpen: boolean;
  remainingSeconds: number;
  lastActivityAtMs: number;
  lastHeartbeatAtMs: number;
  resetActivity: () => void;
}

export function useIdleSessionGuard({
  enabled,
  uid,
  sessionId,
  storeId,
  policy,
  isOwnerOrAdmin,
  onTimeout,
  onLockOnWarning,
  onSessionRevoked,
}: UseIdleSessionGuardOptions): IdleSessionGuardState {
  const effectiveTimeoutMin =
    policy.idleTimeoutMinutes > 0 && (!isOwnerOrAdmin || policy.enforceForOwners)
      ? policy.idleTimeoutMinutes
      : 0;
  const timeoutMs = effectiveTimeoutMin * 60 * 1000;
  const warningMs =
    effectiveTimeoutMin > 0
      ? Math.min(timeoutMs - 10_000, policy.warningBeforeLogoutMinutes * 60 * 1000)
      : 0;
  const heartbeatIntervalMs = Math.max(60_000, policy.heartbeatIntervalMinutes * 60 * 1000);

  const lastActivityRef = useRef<number>(Date.now());
  const lastStorageWriteRef = useRef<number>(0);
  const lastHeartbeatRef = useRef<number>(Date.now());
  const lastReportedMinRef = useRef<number>(-1);
  const warningTriggeredRef = useRef(false);
  const timedOutRef = useRef(false);
  const heartbeatInFlightRef = useRef(false);

  const onTimeoutRef = useRef(onTimeout);
  const onLockRef = useRef(onLockOnWarning);
  const onRevokedRef = useRef(onSessionRevoked);
  onTimeoutRef.current = onTimeout;
  onLockRef.current = onLockOnWarning;
  onRevokedRef.current = onSessionRevoked;

  const [warningOpen, setWarningOpen] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(
    effectiveTimeoutMin > 0 ? effectiveTimeoutMin * 60 : 0,
  );
  const [lastActivityAtMs, setLastActivityAtMs] = useState<number>(Date.now());
  const [lastHeartbeatAtMs, setLastHeartbeatAtMs] = useState<number>(Date.now());

  const maybeSendHeartbeat = useCallback(
    async (nowMs: number, force = false) => {
      if (!uid || !sessionId || heartbeatInFlightRef.current) return;
      if (!force && nowMs - lastHeartbeatRef.current < heartbeatIntervalMs) return;
      heartbeatInFlightRef.current = true;
      try {
        const stillValid = await heartbeatUserSession({
          uid,
          sessionId,
          storeId,
          policy,
        });
        if (!stillValid) {
          onRevokedRef.current?.();
          return;
        }
        lastHeartbeatRef.current = nowMs;
        setLastHeartbeatAtMs(nowMs);
      } finally {
        heartbeatInFlightRef.current = false;
      }
    },
    [uid, sessionId, storeId, policy, heartbeatIntervalMs],
  );

  const resetActivity = useCallback(() => {
    const nowMs = Date.now();
    lastActivityRef.current = nowMs;
    warningTriggeredRef.current = false;
    timedOutRef.current = false;
    setWarningOpen(false);
    setLastActivityAtMs(nowMs);
    if (timeoutMs > 0) {
      const remSec = Math.ceil(timeoutMs / 1000);
      lastReportedMinRef.current = Math.ceil(remSec / 60);
      setRemainingSeconds(remSec);
    } else {
      lastReportedMinRef.current = 0;
      setRemainingSeconds(0);
    }
    if (uid) {
      writeSharedActivityTimestamp(uid, nowMs);
      lastStorageWriteRef.current = nowMs;
    }
    void maybeSendHeartbeat(nowMs, false);
  }, [uid, timeoutMs, maybeSendHeartbeat]);

  // Reset timers when session starts or timeout policy changes
  useEffect(() => {
    if (!enabled || !uid) return;
    const nowMs = Date.now();
    lastActivityRef.current = nowMs;
    lastHeartbeatRef.current = nowMs;
    warningTriggeredRef.current = false;
    timedOutRef.current = false;
    setWarningOpen(false);
    setLastActivityAtMs(nowMs);
    setLastHeartbeatAtMs(nowMs);
    const initialSec = timeoutMs > 0 ? Math.ceil(timeoutMs / 1000) : 0;
    lastReportedMinRef.current = initialSec > 0 ? Math.ceil(initialSec / 60) : 0;
    setRemainingSeconds(initialSec);
    writeSharedActivityTimestamp(uid, nowMs);
    lastStorageWriteRef.current = nowMs;
  }, [enabled, uid, sessionId, timeoutMs]);

  // Track real user operations (passive, zero React re-renders so inputs and dropdowns never lag)
  useEffect(() => {
    if (!enabled || !uid) return;
    let lastEventTs = 0;

    const handleActivity = () => {
      if (timedOutRef.current) return;
      const nowMs = Date.now();
      if (nowMs - lastEventTs < 1000) return;
      lastEventTs = nowMs;

      // Once warning modal is open, require explicit "Stay Signed In" click
      // (prevents accidental mouse bump from dismissing the warning on an unattended register).
      if (warningTriggeredRef.current) return;

      lastActivityRef.current = nowMs;

      if (nowMs - lastStorageWriteRef.current >= 10_000) {
        lastStorageWriteRef.current = nowMs;
        writeSharedActivityTimestamp(uid, nowMs);
      }

      if (nowMs - lastHeartbeatRef.current >= heartbeatIntervalMs) {
        void maybeSendHeartbeat(nowMs, false);
      }
    };

    const handleStorage = (e: StorageEvent) => {
      if (e.key !== getActivityStorageKey(uid) || !e.newValue) return;
      const otherTs = Number(e.newValue);
      if (Number.isFinite(otherTs) && otherTs > lastActivityRef.current) {
        lastActivityRef.current = otherTs;
        if (warningTriggeredRef.current && timeoutMs > 0 && Date.now() - otherTs < timeoutMs - warningMs) {
          warningTriggeredRef.current = false;
          setWarningOpen(false);
          const remSec = Math.max(0, Math.ceil((timeoutMs - (Date.now() - otherTs)) / 1000));
          lastReportedMinRef.current = Math.ceil(remSec / 60);
          setRemainingSeconds(remSec);
        }
      }
    };

    const events: (keyof WindowEventMap)[] = [
      'pointerdown',
      'keydown',
      'touchstart',
      'wheel',
      'scroll',
      'input',
    ];
    for (const evt of events) {
      window.addEventListener(evt, handleActivity, { passive: true });
    }
    window.addEventListener('storage', handleStorage);

    return () => {
      for (const evt of events) {
        window.removeEventListener(evt, handleActivity);
      }
      window.removeEventListener('storage', handleStorage);
    };
  }, [enabled, uid, timeoutMs, warningMs, heartbeatIntervalMs, maybeSendHeartbeat]);

  // 1s wall-clock ticker for exact timeout detection, but only re-renders React every second
  // when the warning modal is active (at most once per minute otherwise).
  useEffect(() => {
    if (!enabled || !uid) return;

    const evaluate = () => {
      if (timedOutRef.current) return;
      // Pick up fresher activity written by another tab of the same browser
      const sharedTs = readSharedActivityTimestamp(uid);
      if (sharedTs > lastActivityRef.current) {
        lastActivityRef.current = sharedTs;
      }

      if (timeoutMs <= 0) {
        if (lastReportedMinRef.current !== 0) {
          lastReportedMinRef.current = 0;
          setRemainingSeconds(0);
          setWarningOpen(false);
        }
        return;
      }

      const elapsed = Date.now() - lastActivityRef.current;
      const remMs = timeoutMs - elapsed;
      const remSec = Math.max(0, Math.ceil(remMs / 1000));

      if (remMs <= 0) {
        timedOutRef.current = true;
        setRemainingSeconds(0);
        setWarningOpen(false);
        onTimeoutRef.current();
        return;
      }

      if (warningMs > 0 && remMs <= warningMs) {
        if (!warningTriggeredRef.current) {
          warningTriggeredRef.current = true;
          setWarningOpen(true);
          if (policy.lockOnWarning) {
            onLockRef.current?.();
          }
        }
        setRemainingSeconds(remSec);
        return;
      }

      // Normal active usage: update React state at most once per minute to prevent global re-render lag
      const remMin = Math.ceil(remSec / 60);
      if (remMin !== lastReportedMinRef.current) {
        lastReportedMinRef.current = remMin;
        setRemainingSeconds(remMin * 60);
      }
    };

    const interval = window.setInterval(evaluate, 1000);
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        evaluate();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    evaluate();

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [enabled, uid, timeoutMs, warningMs, policy.lockOnWarning]);

  return {
    warningOpen,
    remainingSeconds,
    lastActivityAtMs,
    lastHeartbeatAtMs,
    resetActivity,
  };
}
