export class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) ?? null) : null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

export interface MockWindowEnv {
  windowTarget: EventTarget;
  localStorage: MemoryStorage;
  restore(): void;
}

export function installMockBrowserEnv(): MockWindowEnv {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const prevStorageEvent = (globalThis as { StorageEvent?: unknown }).StorageEvent;

  const windowTarget = new EventTarget();
  const localStorage = new MemoryStorage();

  // Attach standard EventTarget methods directly onto the mock window object.
  const mockWindow = windowTarget;

  Object.defineProperty(globalThis, 'window', {
    value: mockWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: localStorage,
    configurable: true,
    writable: true,
  });
  if (typeof globalThis.StorageEvent === 'undefined') {
    class PolyfillStorageEvent extends Event {
      readonly key: string | null;
      readonly newValue: string | null;
      readonly oldValue: string | null;

      constructor(type: string, init: { key?: string | null; newValue?: string | null; oldValue?: string | null } = {}) {
        super(type);
        this.key = init.key ?? null;
        this.newValue = init.newValue ?? null;
        this.oldValue = init.oldValue ?? null;
      }
    }
    Object.defineProperty(globalThis, 'StorageEvent', {
      value: PolyfillStorageEvent,
      configurable: true,
      writable: true,
    });
  }

  return {
    windowTarget,
    localStorage,
    restore() {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          value: prevWindow,
          configurable: true,
          writable: true,
        });
      }
      if (prevLocalStorage === undefined) {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', {
          value: prevLocalStorage,
          configurable: true,
          writable: true,
        });
      }
      if (prevStorageEvent === undefined) {
        delete (globalThis as { StorageEvent?: unknown }).StorageEvent;
      } else {
        Object.defineProperty(globalThis, 'StorageEvent', {
          value: prevStorageEvent,
          configurable: true,
          writable: true,
        });
      }
    },
  };
}
