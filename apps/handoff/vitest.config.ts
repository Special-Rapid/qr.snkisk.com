import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

const connectorMode = process.env['HANDOFF_TEST_LEGACY'] === "1" ? "false"
  : process.env['HANDOFF_TEST_DISABLED'] === "1" ? "disabled" : "true";

export default defineConfig(({ mode }) => ({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        APPROVED_CHROME_EXTENSION_ID: 'abcdefghijklmnopabcdefghijklmnop',
        CONNECTOR_RUNTIME_V2: connectorMode,
        ...(mode === "creation-pause" ? { PAIR_CREATION_PAUSED: "true" } : {}),
        ...(mode === "pair-admission" || mode === "mobile-release" ? { PAIR_ADMISSION_PROTOTYPE: "true" } : {}),
        ...(mode === "mobile-release" ? { MOBILE_RELEASE_CONTROL_ENABLED: "true" } : {}),
        ...(mode === "pair-collection" ? {
          PAIR_ADMISSION_PROTOTYPE: "true",
          PAIR_COLLECTION_ENABLED: "true",
          PAIR_REQUIRE_ATTEMPT_ID: "true",
        } : {}),
      },
    },
  })],
}));
