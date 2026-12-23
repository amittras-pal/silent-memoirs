import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf-8')) as {
  version: string;
};

export default defineConfig({
  base: '/silent-memoirs/',
  resolve: {
    alias: {
      '@kanru/rage-wasm': resolve(__dirname, 'node_modules/@kanru/rage-wasm/dist/index.js'),
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  test: {
    environment: 'node',
    setupFiles: ['./src/test/vitest.setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', '**/dist/**', 'e2e/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      reportsDirectory: 'coverage',
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        'coverage/**',
        'e2e/**',
        'public/vendor/**',
        'src/test/**',
        '**/*.test.{ts,tsx}',
        '**/*.d.ts',
      ],
    },
  },
});
