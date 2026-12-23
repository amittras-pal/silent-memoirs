export const VAULT_LOCKED_EVENT = 'sm:vault-locked';
export const APP_LOGOUT_EVENT = 'sm:app-logout';

export function emitAppEvent(name: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(name));
}
