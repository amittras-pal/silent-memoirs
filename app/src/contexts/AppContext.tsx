import { Button, Center, Group, Loader, Modal, Text } from '@mantine/core';
import { useDisclosure, useLocalStorage } from '@mantine/hooks';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

import { IDLE_EXPORT_STATE, type ExportJobState } from '../lib/export/exportTypes';

import { clearCachedGoogleToken } from '../components/AuthWall';
import { useSessionManager } from '../components/SessionManager';
import { APP_LOGOUT_EVENT, emitAppEvent, VAULT_LOCKED_EVENT } from '../lib/appEvents';
import {
  DEFAULT_UNLOCK_ROUTE_STORAGE_KEY,
  resolveDefaultUnlockRoute,
  type DefaultUnlockRoute,
} from '../lib/defaultUnlockRoute';
import { computePartitionId } from '../lib/devicePartition';
import {
  cacheGoogleUserProfile,
  fetchGoogleUserProfile,
  GOOGLE_PROFILE_UPDATED_EVENT,
  loadCachedGoogleUserProfile,
  type GoogleUserProfile,
} from '../lib/googleAuth';
import {
  clearMediaImageCache,
  clearMediaUploadPathCursor
} from '../lib/media';
import { ROUTES, buildViewerRoute } from '../lib/routes';
import {
  clearAllStagedMedia,
  deleteUploadedStagedMediaForEntry
} from '../lib/stagedMedia';
import { UnauthorizedError, type GoogleDriveStorage } from '../lib/storage';
import { SyncEngine } from '../lib/sync';
import { VaultManager, type SessionAuthMethod } from '../lib/vault';

interface AppContextType {
  storage: GoogleDriveStorage | null;
  setStorage: (s: GoogleDriveStorage | null) => void;
  userProfile: GoogleUserProfile | null;
  setUserProfile: (profile: GoogleUserProfile | null) => void;
  vaultManager: VaultManager | null;
  setVaultManager: (v: VaultManager | null) => void;
  devicePartitionId: string | null;
  syncEngine: SyncEngine | null;
  currentSessionAuthMethod: SessionAuthMethod | null;
  setSessionAuthContext: (method: SessionAuthMethod | null) => void;
  clearSessionAuthContext: () => void;

  isDirty: boolean;
  setIsDirty: (val: boolean) => void;
  isSaving: boolean;
  setIsSaving: (val: boolean) => void;

  activeEntryPath: string | null;
  setActiveEntryPath: (path: string | null) => void;
  activeEntryId: string | null;
  setActiveEntryId: (id: string | null) => void;

  editorTitle: string;
  setEditorTitle: (val: string) => void;
  editorContent: string;
  setEditorContent: (val: string) => void;
  editorDate: string;
  setEditorDate: (val: string) => void;
  initialEditorTitle: string;
  setInitialEditorTitle: (val: string) => void;
  initialEditorContent: string;
  setInitialEditorContent: (val: string) => void;
  initialEditorDate: string;
  setInitialEditorDate: (val: string) => void;

  isDraftMode: boolean;
  setIsDraftMode: (val: boolean) => void;
  sessionEditableEntryPath: string | null;
  setSessionEditableEntryPath: (val: string | null) => void;

  confirmDiscardChanges: (message: string) => boolean;
  discardStagedForEntry: (entryPath: string | null) => Promise<void>;

  handleAuthFailure: (err: unknown) => void;
  handleLogout: () => void;
  performVaultLock: () => void;
  getResumeRoute: () => string;
  defaultUnlockRoute: DefaultUnlockRoute;
  setDefaultUnlockRoute: (route: DefaultUnlockRoute) => void;
  triggerManifestRepair: () => Promise<void>;

  exportJobState: ExportJobState;
  setExportJobState: (state: ExportJobState) => void;
  isExportRunning: boolean;
}

const AppContext = createContext<AppContextType | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const { triggerRefresh } = useSessionManager();

  const [storage, _setStorage] = useState<GoogleDriveStorage | null>(null);
  const [userProfile, setUserProfile] = useState<GoogleUserProfile | null>(() => loadCachedGoogleUserProfile());
  
  const setStorage = useCallback((s: GoogleDriveStorage | null) => {
    if (s) {
      s.onTokenRefresh = () => triggerRefresh(true);
    }
    _setStorage(s);
  }, [triggerRefresh]);

  const [vaultManager, setVaultManager] = useState<VaultManager | null>(null);
  const [partitionState, setPartitionState] = useState<{ key: string; id: string } | null>(null);
  const [syncEngine, setSyncEngine] = useState<SyncEngine | null>(null);
  const [currentSessionAuthMethod, setCurrentSessionAuthMethod] = useState<SessionAuthMethod | null>(null);

  const vaultPublicKey = vaultManager?.identity?.publicKey ?? null;
  const userSub = userProfile?.sub ?? null;
  const partitionKey = vaultPublicKey && userSub ? `${userSub}|${vaultPublicKey}` : null;
  const devicePartitionId = partitionKey && partitionState?.key === partitionKey ? partitionState.id : null;
  const profileBackfillAttemptedRef = useRef(false);

  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [activeEntryPath, setActiveEntryPath] = useState<string | null>(null);
  const [activeEntryId, setActiveEntryId] = useState<string | null>(null);

  const [editorTitle, setEditorTitle] = useState('');
  const [editorContent, setEditorContent] = useState('');
  const [editorDate, setEditorDate] = useState('');
  const [initialEditorTitle, setInitialEditorTitle] = useState('');
  const [initialEditorContent, setInitialEditorContent] = useState('');
  const [initialEditorDate, setInitialEditorDate] = useState('');
  const [isDraftMode, setIsDraftMode] = useState(false);
  const [sessionEditableEntryPath, setSessionEditableEntryPath] = useState<string | null>(null);

  const lastActiveRef = useRef<number>(Date.now());
  const handleAuthFailureRef = useRef<(err: unknown) => void>(() => {});
  const syncEngineIdentityRef = useRef<string | null>(null);
  const [inactivityModalOpened, { open: openInactivityModal, close: closeInactivityModal }] = useDisclosure(false);
  const [countdown, setCountdown] = useState(30);

  const [repairStatus, setRepairStatus] = useState<string | null>(null);
  const [exportJobState, setExportJobState] = useState<ExportJobState>(IDLE_EXPORT_STATE);
  const isExportRunning = exportJobState.status === 'running';

  const [defaultUnlockRoute, _setDefaultUnlockRoute] = useLocalStorage<DefaultUnlockRoute>({
    key: DEFAULT_UNLOCK_ROUTE_STORAGE_KEY,
    defaultValue: ROUTES.editor,
    getInitialValueInEffect: false,
    serialize: (value) => value,
    deserialize: (value) => resolveDefaultUnlockRoute(value),
  });

  const setDefaultUnlockRoute = useCallback((route: DefaultUnlockRoute) => {
    _setDefaultUnlockRoute(resolveDefaultUnlockRoute(route));
  }, [_setDefaultUnlockRoute]);

  const setSessionAuthContext = useCallback((method: SessionAuthMethod | null) => {
    setCurrentSessionAuthMethod(method);
  }, []);

  const clearSessionAuthContext = useCallback(() => {
    setCurrentSessionAuthMethod(null);
  }, []);

  const confirmDiscardChanges = useCallback((message: string): boolean => {
    if (!isDirty) return true;
    return window.confirm(message);
  }, [isDirty]);

  const discardStagedForEntry = useCallback(async (entryPath: string | null) => {
    if (!entryPath || !storage) return;
    try {
      await deleteUploadedStagedMediaForEntry(entryPath, storage);
    } catch (error) {
      console.error('Failed to discard staged media for entry', entryPath, error);
    }
  }, [storage]);

  const resetAppState = useCallback(() => {
    _setStorage(null);
    setUserProfile(null);
    setVaultManager(null);
    setPartitionState(null);
    setSyncEngine(null);
    syncEngineIdentityRef.current = null;
    setIsDirty(false);
    setIsSaving(false);
    setActiveEntryPath(null);
    setActiveEntryId(null);
    setEditorTitle('');
    setEditorContent('');
    setEditorDate('');
    setInitialEditorTitle('');
    setInitialEditorContent('');
    setInitialEditorDate('');
    setIsDraftMode(false);
    setSessionEditableEntryPath(null);
    clearSessionAuthContext();
    closeInactivityModal();
  }, [clearSessionAuthContext, closeInactivityModal]);

  const handleLogout = useCallback(() => {
    emitAppEvent(APP_LOGOUT_EVENT);
    clearMediaImageCache();
    clearMediaUploadPathCursor();
    void clearAllStagedMedia().catch((error) => console.error('Failed to clear staged media on logout', error));
    clearCachedGoogleToken();
    resetAppState();
    navigate(ROUTES.login, { replace: true });
  }, [navigate, resetAppState]);

  const handleAuthFailure = useCallback((err: unknown) => {
    console.error(err);
    if (err instanceof UnauthorizedError) {
      handleLogout();
    }
  }, [handleLogout]);

  useEffect(() => {
    const handleProfileUpdate = (e: Event) => {
      const customEvent = e as CustomEvent<GoogleUserProfile | null>;
      setUserProfile(customEvent.detail ?? null);
    };

    window.addEventListener(GOOGLE_PROFILE_UPDATED_EVENT, handleProfileUpdate as EventListener);
    return () => {
      window.removeEventListener(GOOGLE_PROFILE_UPDATED_EVENT, handleProfileUpdate as EventListener);
    };
  }, []);

  const performVaultLock = useCallback(() => {
    emitAppEvent(VAULT_LOCKED_EVENT);
    clearMediaImageCache();
    clearMediaUploadPathCursor();
    void clearAllStagedMedia().catch((error) => console.error('Failed to clear staged media on vault lock', error));
    setVaultManager(null);
    setPartitionState(null);
    setSyncEngine(null);
    syncEngineIdentityRef.current = null;
    clearSessionAuthContext();
    closeInactivityModal();
    navigate(ROUTES.unlock, { replace: true });
  }, [clearSessionAuthContext, closeInactivityModal, navigate]);

  // Backfill Google profile once after unlock when cached profile is missing `sub`
  useEffect(() => {
    if (!vaultPublicKey) {
      profileBackfillAttemptedRef.current = false;
      return;
    }
    if (userSub || profileBackfillAttemptedRef.current) return;

    const token = localStorage.getItem('google_access_token');
    if (!token) return;

    profileBackfillAttemptedRef.current = true;
    let cancelled = false;
    let settled = false;

    fetchGoogleUserProfile(token)
      .then((profile) => {
        settled = true;
        if (!cancelled && profile) {
          cacheGoogleUserProfile(profile);
        }
      })
      .catch((error) => {
        settled = true;
        if (!cancelled) {
          console.warn('Unable to backfill Google user profile after unlock.', error);
        }
      });

    return () => {
      cancelled = true;
      if (!settled) {
        profileBackfillAttemptedRef.current = false;
      }
    };
  }, [vaultPublicKey, userSub]);

  // Compute per-account, per-vault device partition ID
  useEffect(() => {
    if (!vaultPublicKey || !userSub || !partitionKey) return;

    let cancelled = false;
    computePartitionId(userSub, vaultPublicKey)
      .then((id) => {
        if (!cancelled) {
          setPartitionState({ key: partitionKey, id });
        }
      })
      .catch((error) => {
        console.error('Failed to compute device partition ID', error);
        if (!cancelled) {
          setPartitionState(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [partitionKey, userSub, vaultPublicKey]);

  useEffect(() => {
    handleAuthFailureRef.current = handleAuthFailure;
  }, [handleAuthFailure]);

  // SyncEngine initialization
  useEffect(() => {
    if (!vaultManager || !storage) {
      syncEngineIdentityRef.current = null;
      return;
    }

    const identity = vaultManager.identity;
    if (!identity) return;

    if (syncEngine && syncEngineIdentityRef.current === identity.publicKey) {
      return;
    }

    let cancelled = false;
    const loadSync = async () => {
      const engine = new SyncEngine(storage, identity);
      if (cancelled) return;

      syncEngineIdentityRef.current = identity.publicKey;
      setSyncEngine(engine);
      engine.ensureInstructionsFile().catch((e) => console.error('Failed to backfill instructions file:', e));
    };

    loadSync().catch((error) => handleAuthFailureRef.current(error));
    return () => {
      cancelled = true;
    };
  }, [storage, syncEngine, vaultManager]);

  useEffect(() => {
    const dirty = activeEntryPath !== null && (
      editorTitle !== initialEditorTitle ||
      editorContent !== initialEditorContent ||
      editorDate !== initialEditorDate
    );
    setIsDirty(dirty);
  }, [activeEntryPath, editorTitle, initialEditorTitle, editorContent, initialEditorContent, editorDate, initialEditorDate]);

  // Before unload block
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isDirty || isExportRunning) {
        e.preventDefault();
        e.returnValue = isDirty
          ? 'You have unsaved changes. Are you sure you want to leave?'
          : 'A PDF export is in progress. Leaving will cancel it.';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty, isExportRunning]);

  // Inactivity tracking
  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const throttledUpdate = () => {
      if (!timeout) {
        lastActiveRef.current = Date.now();
        timeout = setTimeout(() => { timeout = null; }, 1000);
      }
    };
    const listeners = ['mousemove', 'keydown', 'touchstart', 'scroll'];
    listeners.forEach(event => window.addEventListener(event, throttledUpdate, { passive: true }));
    return () => {
      listeners.forEach(event => window.removeEventListener(event, throttledUpdate));
      if (timeout) clearTimeout(timeout);
    };
  }, []);

  useEffect(() => {
    if (!vaultManager) return;
    const interval = setInterval(() => {
      const idleTime = Date.now() - lastActiveRef.current;
      if (idleTime >= 9.5 * 60 * 1000 && idleTime < 10 * 60 * 1000) {
        setCountdown(Math.ceil((10 * 60 * 1000 - idleTime) / 1000));
        if (!inactivityModalOpened) openInactivityModal();
      } else if (idleTime >= 10 * 60 * 1000) {
        performVaultLock();
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [inactivityModalOpened, openInactivityModal, performVaultLock, vaultManager]);

  useEffect(() => {
    const refreshManifestIfNeeded = () => {
      if (!syncEngine || !vaultManager) return;

      syncEngine.refreshManifestIfStale().catch((error) => {
        console.error('Failed to refresh manifest after focus', error);
      });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;

      const idleTime = Date.now() - lastActiveRef.current;
      if (idleTime >= 10 * 60 * 1000 && vaultManager) {
        performVaultLock();
        return;
      }

      refreshManifestIfNeeded();
    };

    const handleWindowFocus = () => {
      if (document.visibilityState !== 'visible') return;
      refreshManifestIfNeeded();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleWindowFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWindowFocus);
    };
  }, [performVaultLock, syncEngine, vaultManager]);

  const getResumeRoute = useCallback(() => {
    if (activeEntryPath && !isDraftMode) {
      return buildViewerRoute(activeEntryPath);
    }
    if (isDirty) {
      return ROUTES.editor;
    }
    return resolveDefaultUnlockRoute(defaultUnlockRoute);
  }, [activeEntryPath, isDraftMode, isDirty, defaultUnlockRoute]);

  const isRepairingRef = useRef(false);

  const triggerManifestRepair = useCallback(async () => {
    if (!syncEngine || isRepairingRef.current) return;
    isRepairingRef.current = true;
    setRepairStatus('Preparing to rebuild manifest...');
    try {
      await syncEngine.rebuildManifest((status) => setRepairStatus(status));
    } catch (e) {
      console.error('Failed to rebuild manifest', e);
    } finally {
      setRepairStatus(null);
      isRepairingRef.current = false;
    }
  }, [syncEngine]);

  const value = {
    storage, setStorage,
    userProfile, setUserProfile,
    vaultManager, setVaultManager,
    devicePartitionId,
    syncEngine,
    currentSessionAuthMethod,
    setSessionAuthContext,
    clearSessionAuthContext,
    isDirty, setIsDirty,
    isSaving, setIsSaving,
    activeEntryPath, setActiveEntryPath,
    activeEntryId, setActiveEntryId,
    editorTitle, setEditorTitle,
    editorContent, setEditorContent,
    editorDate, setEditorDate,
    initialEditorTitle, setInitialEditorTitle,
    initialEditorContent, setInitialEditorContent,
    initialEditorDate, setInitialEditorDate,
    isDraftMode, setIsDraftMode,
    sessionEditableEntryPath, setSessionEditableEntryPath,
    confirmDiscardChanges,
    discardStagedForEntry,
    handleAuthFailure,
    handleLogout,
    performVaultLock,
    getResumeRoute,
    defaultUnlockRoute,
    setDefaultUnlockRoute,
    triggerManifestRepair,
    exportJobState,
    setExportJobState,
    isExportRunning,
  };

  return (
    <AppContext.Provider value={value}>
      {children}
      <Modal
        opened={inactivityModalOpened}
        onClose={() => {}}
        title="Inactivity Warning"
        centered
        closeOnClickOutside={false}
        closeOnEscape={false}
        withCloseButton={false}
      >
        <Text mb="md">
          Your vault will lock automatically in <b>{countdown} seconds</b> due to inactivity.
        </Text>
        <Text size="sm" c="dimmed" mb="lg">
          Unsaved changes will be preserved in memory and restored when you unlock.
        </Text>
        <Group justify="flex-end">
          <Button color="gray" variant="light" onClick={performVaultLock}>Lock Now</Button>
          <Button onClick={() => { lastActiveRef.current = Date.now(); closeInactivityModal(); }}>Continue Session</Button>
        </Group>
      </Modal>

      <Modal
        opened={!!repairStatus}
        onClose={() => {}}
        title="Repairing Vault Manifest"
        centered
        closeOnClickOutside={false}
        closeOnEscape={false}
        withCloseButton={false}
        overlayProps={{ blur: 3 }}
      >
        <Center style={{ flexDirection: 'column' }} mt="md" mb="xl">
          <Loader size="lg" mb="md" />
          <Text fw={500}>{repairStatus}</Text>
          <Text size="sm" c="dimmed" mt="xs">Please remain on this screen while we're rebuilding your vault manifest. <br/> While we can repair the manifest agains missing files, we're not able to repair broken files. If any file is corrupted/modified outside the applicaiton, that data is lost.</Text>
        </Center>
      </Modal>
    </AppContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAppContext() {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return context;
}
