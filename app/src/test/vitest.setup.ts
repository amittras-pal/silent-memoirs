import { createRequire } from 'node:module';

// @kanru/rage-wasm 0.3.2's wasm-bindgen glue references a global `module` object in Node ESM.
if (!('module' in globalThis)) {
  Object.defineProperty(globalThis, 'module', {
    value: { require: createRequire(import.meta.url) },
    configurable: true,
    writable: true,
  });
}
