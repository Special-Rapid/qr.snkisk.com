import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        APPROVED_CHROME_EXTENSION_ID: 'abcdefghijklmnopabcdefghijklmnop',
        CONNECTOR_RUNTIME_V2: process.env.HANDOFF_TEST_LEGACY === '1' ? 'false' : 'true',
      },
    },
  })],
});
