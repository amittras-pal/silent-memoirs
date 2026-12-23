import {
  ActionIcon,
  Alert,
  Anchor,
  AppShell,
  Avatar,
  Box,
  Burger,
  Button,
  Center,
  Divider,
  Group,
  Indicator,
  Loader,
  Menu,
  Modal,
  NavLink,
  Stack,
  Text,
  Tooltip,
  UnstyledButton,
  useMantineColorScheme,
} from "@mantine/core";
import { useDisclosure, useHotkeys } from "@mantine/hooks";
import {
  IconEdit,
  IconEmpathize,
  IconLock,
  IconLogout,
  IconMoon,
  IconNotebook,
  IconPlus,
  IconSettings,
  IconSun,
  IconUser,
} from "@tabler/icons-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, Outlet, useLocation, useNavigate } from "react-router-dom";

import logoDark from "../assets/logo-dark.svg";
import logoLight from "../assets/logo-light.svg";

import { useAppContext } from "../contexts/AppContext";
import { IDLE_EXPORT_STATE } from "../lib/export/exportTypes";
import { cancelExport } from "../lib/export/pdfExport";
import { ROUTES } from "../lib/routes";
import { RemoveLocalStoreModal } from "../modules/emotionbook/components/RemoveLocalStoreModal";
import { removeLocalStoreNow, syncEmotionBookNow } from "../modules/emotionbook/local/syncEntry";
import { EmotionBookSyncIndicator } from "../modules/emotionbook/sync/EmotionBookSyncIndicator";
import {
  formatSinceDate,
  getSafeSyncErrorMessage,
  isLockedByOtherTabError,
} from "../modules/emotionbook/sync/format";
import { readPrefs } from "../modules/emotionbook/sync/prefs";
import { readStatusBeacon } from "../modules/emotionbook/sync/statusBeacon";
import { useEmotionBookSyncStatus } from "../modules/emotionbook/sync/useEmotionBookSyncStatus";
import { ExportProgressIndicator } from "./ExportProgressIndicator";
import { SESSION_REFRESH_TARGET_MS, useSessionManager } from "./SessionManager";
import { SessionTimerWidget } from "./SessionTimerWidget";

const SYNC_ON_OPEN_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function ProtectedLayout() {
  const {
    storage,
    vaultManager,
    syncEngine,
    isDirty,
    isSaving,
    activeEntryPath,
    handleLogout,
    performVaultLock,
    confirmDiscardChanges,
    discardStagedForEntry,
    userProfile,
    devicePartitionId,
    exportJobState,
    setExportJobState,
    isExportRunning,
  } = useAppContext();
  const { triggerRefresh } = useSessionManager();
  const ebStatus = useEmotionBookSyncStatus(devicePartitionId);

  const [opened, { toggle, close }] = useDisclosure();
  const [
    logoutModalOpened,
    { open: openLogoutModal, close: closeLogoutModal },
  ] = useDisclosure(false);
  const [logoutSyncing, setLogoutSyncing] = useState(false);
  const [logoutSyncError, setLogoutSyncError] = useState<string | null>(null);
  const [removeModalOpen, setRemoveModalOpen] = useState(false);
  const [removingStore, setRemovingStore] = useState(false);
  const [removeStoreError, setRemoveStoreError] = useState<string | null>(null);
  const syncOnOpenAttemptedRef = useRef<string | null>(null);
  const { colorScheme, toggleColorScheme } = useMantineColorScheme();
  const location = useLocation();
  const navigate = useNavigate();

  const ensureFreshToken = useCallback(async () => {
    if (!storage) return;
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem("token_issued_at")
        : null;
    const issuedAt = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (
      !Number.isFinite(issuedAt) ||
      Date.now() - issuedAt >= SESSION_REFRESH_TARGET_MS
    ) {
      const token = await triggerRefresh(true);
      storage.updateToken(token);
    }
  }, [storage, triggerRefresh]);

  // Optional sync on app open (off by default; runs once per unlock when last sync >= 24 h ago).
  useEffect(() => {
    const identity = vaultManager?.identity;
    const userSub = userProfile?.sub;
    if (!storage || !identity || !userSub || !devicePartitionId) {
      if (!devicePartitionId) {
        syncOnOpenAttemptedRef.current = null;
      }
      return;
    }
    if (syncOnOpenAttemptedRef.current === devicePartitionId) {
      return;
    }
    syncOnOpenAttemptedRef.current = devicePartitionId;

    const beacon = readStatusBeacon(devicePartitionId);
    const prefs = readPrefs(devicePartitionId);
    if (!beacon?.enrolled || !prefs.syncOnOpen) {
      return;
    }
    const isDue =
      beacon.lastSyncAt === null ||
      Date.now() - beacon.lastSyncAt >= SYNC_ON_OPEN_INTERVAL_MS;
    if (!isDue) {
      return;
    }

    void syncEmotionBookNow({
      storage,
      identity,
      pid: devicePartitionId,
      userSub,
      ensureFreshToken,
      reason: "app-open",
    }).catch((err: unknown) => {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String(err.code)
          : "SYNC_ERROR";
      console.warn(`EmotionBook sync-on-open skipped (${code}).`);
    });
  }, [storage, vaultManager, userProfile?.sub, devicePartitionId, ensureFreshToken]);

  const handleCloseLogoutModal = () => {
    if (logoutSyncing) return;
    setLogoutSyncError(null);
    closeLogoutModal();
  };

  const handleSyncAndLogout = async () => {
    if (
      !storage ||
      !vaultManager?.identity ||
      !userProfile?.sub ||
      !devicePartitionId
    ) {
      return;
    }
    setLogoutSyncing(true);
    setLogoutSyncError(null);
    try {
      await syncEmotionBookNow({
        storage,
        identity: vaultManager.identity,
        pid: devicePartitionId,
        userSub: userProfile.sub,
        ensureFreshToken,
        reason: "logout",
      });
      setLogoutSyncing(false);
      closeLogoutModal();
      handleLogout();
    } catch (err) {
      setLogoutSyncing(false);
      setLogoutSyncError(
        isLockedByOtherTabError(err)
          ? "EmotionBook is open in another tab. It can only be used in one tab at a time."
          : getSafeSyncErrorMessage(err, "EmotionBook sync failed."),
      );
    }
  };

  const handleRemoveAndLogout = async () => {
    if (!devicePartitionId) return;
    setRemovingStore(true);
    setRemoveStoreError(null);
    try {
      await removeLocalStoreNow(devicePartitionId);
      setRemoveModalOpen(false);
      closeLogoutModal();
      handleLogout();
    } catch (err) {
      setRemoveStoreError(
        isLockedByOtherTabError(err)
          ? "EmotionBook is open in another tab. Close it or take over before removing local data."
          : getSafeSyncErrorMessage(
              err,
              "Failed to remove local EmotionBook data.",
            ),
      );
    } finally {
      setRemovingStore(false);
    }
  };

  useHotkeys([["mod+shift+L", performVaultLock]]);

  const userInitials = useMemo(() => {
    const name = userProfile?.name?.trim();
    if (!name) return null;

    const parts = name.split(/\s+/).filter(Boolean);
    if (!parts.length) return null;

    const initials = parts
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? "")
      .join("");
    return initials || null;
  }, [userProfile?.name]);

  const activeSegment = useMemo(() => {
    if (location.pathname.startsWith(ROUTES.editor)) return "editor";
    if (location.pathname.startsWith(ROUTES.entries)) return "entries";
    if (location.pathname.startsWith(ROUTES.viewer)) return "viewer";
    if (location.pathname.startsWith(ROUTES.settings)) return "settings";
    if (location.pathname.startsWith(ROUTES.emotionbook)) return "emotionbook";
    return null;
  }, [location.pathname]);

  const handleNewEntry = () => {
    // We navigate to /editor without path so Editor module auto-starts draft.
    // Note: discard changes confirm should be handled by the module unmount,
    // BUT it's safer to confirm here just in case.
    // We'll pass state={forceNew: true} to let Editor know we want a new draft regardless.
    if (
      !confirmDiscardChanges(
        "You have unsaved changes. Are you sure you want to start a new entry?",
      )
    )
      return;

    void discardStagedForEntry(activeEntryPath);
    navigate(ROUTES.editor, { state: { forceNew: true } });
    close();
  };

  useEffect(() => {
    close();
  }, [location.pathname, close]);

  if (!storage) {
    return <Navigate to={ROUTES.login} replace />;
  }

  if (!vaultManager) {
    return <Navigate to={ROUTES.unlock} replace />;
  }

  if (!syncEngine) {
    return (
      <Center style={{ height: "100vh" }}>
        <Loader size="xl" variant="dots" />
      </Center>
    );
  }

  return (
    <AppShell
      header={{ height: 70 }}
      navbar={{
        width: { base: 260, sm: 56 },
        breakpoint: "sm",
        collapsed: { mobile: !opened },
      }}
      padding="0"
    >
      <AppShell.Header
        style={{
          borderBottom: "1px solid var(--mantine-color-default-border)",
        }}
      >
        <Group h="100%" px={"sm"} justify="space-between">
          <Group>
            <Burger
              opened={opened}
              onClick={toggle}
              hiddenFrom="sm"
              size="sm"
            />
            <img
              src={colorScheme === "dark" ? logoDark : logoLight}
              alt="Silent Memoirs"
              style={{ height: 50, width: "auto", display: "block" }}
            />
          </Group>
          <Group>
            {/* <DebugManifestButton /> */}
            <EmotionBookSyncIndicator />
            <SessionTimerWidget />
            <Menu shadow="md" width={240} position="bottom-end" withArrow>
              <Menu.Target>
                <Tooltip label={userProfile?.name ?? "Account menu"}>
                  <UnstyledButton>
                    <Avatar
                      src={userProfile?.picture ?? null}
                      alt={userProfile?.name ?? "Google user avatar"}
                      radius="xl"
                      size="md"
                    >
                      {userInitials ?? <IconUser size={16} stroke={1.7} />}
                    </Avatar>
                  </UnstyledButton>
                </Tooltip>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Label>{userProfile?.name ?? "Google User"}</Menu.Label>
                <Menu.Item
                  leftSection={<IconLock size={16} stroke={1.7} />}
                  onClick={performVaultLock}
                >
                  Lock Vault
                </Menu.Item>
                <Menu.Item
                  leftSection={
                    colorScheme === "dark" ? (
                      <IconSun size={16} stroke={1.7} />
                    ) : (
                      <IconMoon size={16} stroke={1.7} />
                    )
                  }
                  onClick={toggleColorScheme}
                >
                  {colorScheme === "dark"
                    ? "Switch to light theme"
                    : "Switch to dark theme"}
                </Menu.Item>
                <Menu.Divider />
                <Menu.Item
                  color="red"
                  leftSection={<IconLogout size={16} stroke={1.7} />}
                  onClick={openLogoutModal}
                  disabled={isSaving || isExportRunning}
                >
                  Logout
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar
        p="xs"
        style={{
          borderRight: "1px solid var(--mantine-color-default-border)",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Desktop Minimal Sidebar */}
        <Stack
          visibleFrom="sm"
          align="center"
          gap="xs"
          style={{ flex: 1, width: "100%" }}
        >
          <Tooltip
            label="New Entry"
            position="right"
            withArrow
            offset={12}
            openDelay={120}
            withinPortal
          >
            <ActionIcon
              variant="light"
              color="terracotta"
              size={32}
              radius="md"
              aria-label="New Entry"
              onClick={handleNewEntry}
            >
              <IconPlus size={18} stroke={2} />
            </ActionIcon>
          </Tooltip>

          <Divider w="60%" my={4} opacity={0.6} />

          <Indicator
            size={7}
            color="orange"
            offset={2}
            withBorder
            processing
            disabled={!(isDirty && activeSegment !== "editor")}
          >
            <Tooltip
              label={
                isDirty && activeSegment !== "editor"
                  ? "Editor (Unsaved Changes)"
                  : "Editor"
              }
              position="right"
              withArrow
              offset={12}
              openDelay={120}
              withinPortal
            >
              <ActionIcon
                variant={activeSegment === "editor" ? "light" : "subtle"}
                color={activeSegment === "editor" ? "terracotta" : "gray"}
                size={32}
                radius="md"
                aria-label="Editor"
                onClick={() => {
                  if (activeSegment !== "editor") {
                    navigate(ROUTES.editor);
                  }
                }}
              >
                <IconEdit size={18} stroke={1.7} />
              </ActionIcon>
            </Tooltip>
          </Indicator>

          <Tooltip
            label="All Entries"
            position="right"
            withArrow
            offset={12}
            openDelay={120}
            withinPortal
          >
            <ActionIcon
              variant={activeSegment === "entries" ? "light" : "subtle"}
              color={activeSegment === "entries" ? "terracotta" : "gray"}
              size={32}
              radius="md"
              aria-label="All Entries"
              onClick={() => {
                navigate(ROUTES.entries);
              }}
            >
              <IconNotebook size={18} stroke={1.7} />
            </ActionIcon>
          </Tooltip>

          <Tooltip
            label="EmotionBook"
            position="right"
            withArrow
            offset={12}
            openDelay={120}
            withinPortal
          >
            <ActionIcon
              variant={activeSegment === "emotionbook" ? "light" : "subtle"}
              color={activeSegment === "emotionbook" ? "terracotta" : "gray"}
              size={32}
              radius="md"
              aria-label="EmotionBook"
              onClick={() => {
                navigate(ROUTES.emotionbook);
              }}
            >
              <IconEmpathize size={18} stroke={1.7} />
            </ActionIcon>
          </Tooltip>

          <Tooltip
            label="Vault Settings"
            position="right"
            withArrow
            offset={12}
            openDelay={120}
            withinPortal
          >
            <ActionIcon
              variant={activeSegment === "settings" ? "light" : "subtle"}
              color={activeSegment === "settings" ? "terracotta" : "gray"}
              size={32}
              radius="md"
              aria-label="Vault Settings"
              onClick={() => {
                navigate(ROUTES.settings);
              }}
            >
              <IconSettings size={18} stroke={1.7} />
            </ActionIcon>
          </Tooltip>
        </Stack>

        {/* Mobile Expanded Sidebar */}
        <Box
          hiddenFrom="sm"
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            gap: "var(--mantine-spacing-xs)",
          }}
        >
          <Button
            variant="light"
            fullWidth
            onClick={handleNewEntry}
            leftSection={<IconPlus size={16} stroke={1.5} />}
          >
            New Entry
          </Button>
          <NavLink
            label="Editor"
            leftSection={
              <Indicator
                size={8}
                color="orange"
                offset={2}
                withBorder
                disabled={!(isDirty && activeSegment !== "editor")}
              >
                <IconEdit size={16} stroke={1.5} />
              </Indicator>
            }
            style={{ borderRadius: "0.5rem" }}
            active={activeSegment === "editor"}
            onClick={() => {
              if (activeSegment !== "editor") {
                navigate(ROUTES.editor);
                close();
              }
            }}
          />
          <NavLink
            label="All Entries"
            leftSection={<IconNotebook size={16} stroke={1.5} />}
            style={{ borderRadius: "0.5rem" }}
            active={activeSegment === "entries"}
            onClick={() => {
              // Draft is preserved in context — no discard warning needed for navigation.
              navigate(ROUTES.entries);
              close();
            }}
          />

          <NavLink
            label="EmotionBook"
            leftSection={<IconEmpathize size={16} stroke={1.5} />}
            style={{ borderRadius: "0.5rem" }}
            active={activeSegment === "emotionbook"}
            onClick={() => {
              navigate(ROUTES.emotionbook);
              close();
            }}
          />
          <NavLink
            label="Vault Settings"
            leftSection={<IconSettings size={16} stroke={1.5} />}
            style={{ borderRadius: "0.5rem" }}
            active={activeSegment === "settings"}
            onClick={() => {
              // Draft is preserved in context — no discard warning needed for navigation.
              navigate(ROUTES.settings);
              close();
            }}
          />
        </Box>
      </AppShell.Navbar>

      <AppShell.Main bg="var(--mantine-color-body)">
        <div
          style={{
            height: "calc(100vh - 70px)",
            display: "flex",
            flexDirection: "column",
          }}
        >
          <Suspense
            fallback={
              <Center style={{ flex: 1 }}>
                <Loader size="xl" variant="dots" />
              </Center>
            }
          >
            <Outlet />
          </Suspense>
        </div>
      </AppShell.Main>

      <Modal
        opened={logoutModalOpened}
        onClose={handleCloseLogoutModal}
        title="Confirm Logout"
        centered
        closeOnClickOutside={!logoutSyncing}
        closeOnEscape={!logoutSyncing}
        withCloseButton={!logoutSyncing}
      >
        {(() => {
          const hasEbUnsynced =
            ebStatus.enrolled &&
            (ebStatus.unsyncedSince !== null ||
              (ebStatus.unsyncedCount ?? 0) > 0);
          const baseMessage = isDirty
            ? "You have unsaved changes. If you log out now, your unsaved text and staged media will be lost. Are you sure you want to disconnect?"
            : isExportRunning
              ? "A PDF export is currently in progress. Logging out will cancel the export. Are you sure you want to disconnect?"
              : "Are you sure you want to log out and disconnect your session?";
          const ebUnsyncedMessage =
            ebStatus.unsyncedSince !== null
              ? `EmotionBook has changes on this device that aren't on Google Drive yet (since ${formatSinceDate(ebStatus.unsyncedSince)}). If you log out without syncing, they stay encrypted on this device.`
              : "EmotionBook has changes on this device that aren't on Google Drive yet. If you log out without syncing, they stay encrypted on this device.";

          return (
            <Stack gap="md">
              {(isDirty || isExportRunning || !hasEbUnsynced) ? (
                <Text size="sm">{baseMessage}</Text>
              ) : null}

              {hasEbUnsynced ? (
                <Text size="sm">{ebUnsyncedMessage}</Text>
              ) : null}

              {logoutSyncing ? (
                <Group gap="xs">
                  <Loader size="xs" />
                  <Text size="sm" c="dimmed">
                    Syncing with Google Drive…
                  </Text>
                </Group>
              ) : null}

              {logoutSyncError ? (
                <Alert color="red">
                  <Text size="sm">{logoutSyncError}</Text>
                </Alert>
              ) : null}

              {ebStatus.enrolled && devicePartitionId ? (
                <Anchor
                  component="button"
                  type="button"
                  size="xs"
                  c="red"
                  w="fit-content"
                  disabled={logoutSyncing}
                  onClick={() => {
                    setRemoveStoreError(null);
                    setRemoveModalOpen(true);
                  }}
                >
                  Remove EmotionBook data from this device…
                </Anchor>
              ) : null}

              {hasEbUnsynced ? (
                <Group justify="flex-end" gap="xs" wrap="wrap">
                  <Button
                    variant="default"
                    disabled={logoutSyncing}
                    onClick={handleCloseLogoutModal}
                  >
                    Cancel
                  </Button>
                  <Button
                    color="red"
                    variant="light"
                    disabled={logoutSyncing}
                    onClick={() => {
                      handleCloseLogoutModal();
                      handleLogout();
                    }}
                  >
                    Log out without syncing
                  </Button>
                  <Button
                    loading={logoutSyncing}
                    onClick={() => void handleSyncAndLogout()}
                  >
                    {logoutSyncError ? "Retry" : "Sync and log out"}
                  </Button>
                </Group>
              ) : (
                <Group justify="flex-end">
                  <Button variant="default" onClick={handleCloseLogoutModal}>
                    Cancel
                  </Button>
                  <Button
                    color="red"
                    onClick={() => {
                      handleCloseLogoutModal();
                      handleLogout();
                    }}
                  >
                    Logout & Disconnect
                  </Button>
                </Group>
              )}
            </Stack>
          );
        })()}
      </Modal>

      <RemoveLocalStoreModal
        opened={removeModalOpen}
        onClose={() => setRemoveModalOpen(false)}
        onConfirm={() => void handleRemoveAndLogout()}
        unsyncedCount={ebStatus.unsyncedCount}
        unsyncedSince={ebStatus.unsyncedSince}
        removing={removingStore}
        error={removeStoreError}
      />

      <ExportProgressIndicator
        state={exportJobState}
        onCancel={cancelExport}
        onDismiss={() => setExportJobState(IDLE_EXPORT_STATE)}
      />
    </AppShell>
  );
}
