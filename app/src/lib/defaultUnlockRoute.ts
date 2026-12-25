import { ROUTES } from './routes';

export type DefaultUnlockRoute =
  | typeof ROUTES.editor
  | typeof ROUTES.entries
  | typeof ROUTES.emotionbook;

export const DEFAULT_UNLOCK_ROUTE_STORAGE_KEY = 'silent-memoirs:default-unlock-route';

export const DEFAULT_UNLOCK_ROUTE_OPTIONS: { value: DefaultUnlockRoute; label: string }[] = [
  { value: ROUTES.editor, label: 'Journal Editor' },
  { value: ROUTES.entries, label: 'All Entries' },
  { value: ROUTES.emotionbook, label: 'EmotionBook' },
];

const VALID_DEFAULT_UNLOCK_ROUTES = new Set<string>(
  DEFAULT_UNLOCK_ROUTE_OPTIONS.map((option) => option.value)
);

export function resolveDefaultUnlockRoute(value: unknown): DefaultUnlockRoute {
  if (typeof value === 'string' && VALID_DEFAULT_UNLOCK_ROUTES.has(value)) {
    return value as DefaultUnlockRoute;
  }
  return ROUTES.editor;
}

export function readDefaultUnlockRoute(): DefaultUnlockRoute {
  if (typeof localStorage === 'undefined') {
    return ROUTES.editor;
  }
  try {
    return resolveDefaultUnlockRoute(localStorage.getItem(DEFAULT_UNLOCK_ROUTE_STORAGE_KEY));
  } catch {
    return ROUTES.editor;
  }
}
