declare namespace Cloudflare {
  interface Env {
    ASSETS: Fetcher;
    DB: D1Database;
    APPROVED_CHROME_EXTENSION_ID: string;
    CONNECTOR_RUNTIME_V2: string;
    PAIR_CREATION_PAUSED?: string;
    PAIR_ADMISSION_PROTOTYPE?: string;
    PAIR_COLLECTION_ENABLED?: string;
    PAIR_REQUIRE_ATTEMPT_ID?: string;
    MOBILE_RELEASE_CONTROL_ENABLED?: string;
    PAIR_DO: DurableObjectNamespace<import('../src/index').PairingRoom>;
  }
}
