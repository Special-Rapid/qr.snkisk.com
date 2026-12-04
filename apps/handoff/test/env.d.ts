declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    APPROVED_CHROME_EXTENSION_ID: string;
    CONNECTOR_RUNTIME_V2: string;
    PAIR_CREATION_PAUSED?: string;
    PAIR_DO: DurableObjectNamespace<import('../src/index').PairingRoom>;
  }
}
