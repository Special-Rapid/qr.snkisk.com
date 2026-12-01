declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    CONNECTOR_RUNTIME_V2: string;
    PAIR_DO: DurableObjectNamespace<import('../src/index').PairingRoom>;
  }
}
