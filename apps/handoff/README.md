# QR Handoff Worker

`qr-handoff` is a Cloudflare Worker that delivers QR code and barcode values scanned on a phone to the Web inbox on a paired PC.

## Local checks

<a id="ローカル確認"></a>

```sh
npm install
npx wrangler d1 migrations apply DB --local
npm run check
npm run dev -- --local
```

Open `http://localhost:8787` in a browser. Local HTTP omits the cookie's `Secure` attribute, while production HTTPS always uses `HttpOnly; Secure; SameSite=Strict`.

## Required production Cloudflare settings

<a id="本番に必要なcloudflare設定"></a>

- Worker name: `qr-handoff`
- D1 binding: `DB`
- D1 ID: `47ec50ec-4820-4bb1-b4fb-dbcba5407978`
- D1 name: assumed to be `qr-handoff-prod`. If the Dashboard shows a different name, update `wrangler.jsonc` before deployment.
- Durable Object binding: `PAIR_DO` (`PairingRoom`)

Always apply production migrations and deploy the Worker in the following order:

```sh
npm run deploy:production
```

Configure Workers Builds so only `main` runs this command. Non-production branches must not apply migrations to production D1.

### Pair admission recovery

D1 retains a pending room initialization until the matching Durable Object receipt has been settled. The scheduled Worker retries the durable record without requiring the browser or phone to keep polling. It claims at most eight records per sweep, matches the slot generation and both receiver IDs, and leaves unresolved records available for a later retry. When `PAIR_ADMISSION_PROTOTYPE` is off, the scheduled handler does not query D1. Before deploying a schedule, verify the production trigger list so an existing trigger is not replaced unexpectedly. Verify scheduled recovery in the target environment before enabling admission.

## DNS and notifications

<a id="dnsと通知"></a>

`qr.snkisk.com` already has DNS records, so this repository does not configure a Custom Domain yet. Check the current use of DNS after the first deployment before connecting it.

An open Web inbox receives new items over a Durable Object WebSocket. To enable Web Push while the tab is closed, configure `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` in Cloudflare. Store the private key as a Cloudflare secret. Never commit private keys or tokens to Git.

Web Push opens the receiver inbox. Each receiver can register up to four browser Push channels. The Worker also checks the provider before using an existing subscription. Each pairing retains up to 64 pending and 256 total unexpired deliveries, subject to a 1 MiB queue budget. Public API POST bodies are limited to 32 KiB.

The browser service worker serializes acknowledgements and keeps up to 64 pending entries in its local cache. If the initial cache operation fails, the worker tries once more with the original key and expiry. If storage remains unavailable before the first write, delivery of that acknowledgement cannot be guaranteed. After a write, a temporary read error leaves the entry pending. A malformed record, expiry, a terminal response or the fifth failed attempt ends retries. A legacy record with no expiry gets one attempt. Run `npm test -- test/web-receiver.test.ts` here to exercise the built worker against an isolated cache and clock.

Production uses `CONNECTOR_RUNTIME_V2="disabled"` before the official extension release. The Worker rejects extension connections and deliveries in this mode while retaining mobile-to-Web handoff, Web Push and acknowledgement. The Web receiver can still check connector status and receives an empty result. Confirmations that D1 definitively rejects respect a persisted cooldown before another manual attempt. The original pairing expiry still applies.

After distributing the compatible Chrome extension and verifying its published ID, configure `APPROVED_CHROME_EXTENSION_ID` and set `CONNECTOR_RUNTIME_V2` to `"true"` in a separate deployment. This selects direct runtime delivery for the approved extension and rejects legacy links. A missing or invalid ID leaves extension connections disabled. Roll back to `"disabled"` to stop extension connections again.

Edit the Web TypeScript sources described in [web/README.md](web/README.md). Edit `notification-state.ts`, `app.ts`, and `service-worker.ts`; `npm run build:web` performs strict type checking and then generates the matching `public/*.js` files. Type errors prevent the affected project's emit. Tests and Wrangler's custom build also invoke this command. Treat distributed JS as generated output, preserving existing distribution URLs, appearance, interactions, state decisions, and public assets. The custom build configuration is checked against the [official Cloudflare specification](https://developers.cloudflare.com/workers/wrangler/configuration/#custom-builds) and the schema of the Wrangler version in use.

The existing notification-state and Web inbox tests in `test/notification-state.test.ts` and `test/web-receiver.test.ts` undergo strict type checking. `test/web-receiver-fixtures.d.ts` covers only the substitute Cache, Fetch, and notification events used to evaluate the fixed service worker; it is neither a complete browser API implementation nor product input validation. `test/notification-state-contract.d.ts` declares test exports for reading distributed `public/notification-state.js` and preserves handling of ignored extra arguments. The implementation source remains `web/notification-state.ts` above.

## Receiver URL boundaries

<a id="受信画面のurl境界"></a>

Immediately before constructing API/WebSocket URLs, validate stored credentials and link codes in responses against the canonical eight-character uppercase alphabet. Do not apply normalization intended for human input here or reinterpret an invalid path as another valid code. API calls allow only known same-origin paths. The received event's Open action validates and normalizes an absolute HTTP/HTTPS URL and retains that string until the click. Confirmation phrases use rejection sampling to choose uniformly from the existing 30 words. These checks do not replace the Worker's authorization, mutual confirmation, expiration, or revocation.

Creating or recreating a link code immediately shows a pending state and disables both entry points to prevent duplicate activation. Language and theme changes preserve that pending state. Both success and failure restore the controls.

## Pairing storage limits

D1 counts retained pairing and receiver rows, including revoked rows. Migration 0004 seeds both counts from the existing database and seeds capacity for 2,048 pairings and 4,096 receivers. The database counts both confirmation paths. Set both rows' `enforced` flags together only after the compatible Worker is deployed and the recorded counts match the actual counts with available capacity. To return to counting only, set both flags to zero; reverting the Worker alone does not remove database triggers. A failed allocation rolls back the complete confirmation batch; existing pairings, credentials, and delivery are preserved. Repeating confirmation of the same committed pairing consumes no additional capacity. Only deleting a row releases its corresponding capacity. Operational checks compare the budget counts with the actual table counts and watch for rejections. Do not use `INSERT OR REPLACE` for these tables.

Expired mobile enrollment cleanup is a separate rollout. Users with active or pending links are kept. Existing unused enrollments stay valid until a compatible app with a re-enrollment path has been distributed.

### Historical pairing rooms

Inventory old rooms through the Cloudflare namespace API and inspect bounded batches through the Access-protected retention endpoint. Its response contains counts. Storage contents, credentials, and room identifiers stay out of the response. Inspection leaves storage and connections untouched. A room with conflicting D1 records, unknown data, or ongoing work stays in place.

The read-only `diagnose` mode reports exact D1 matches with the existing room generation separately from pending, uncertain, busy, or unrecognized rooms. Treat classification as an observation of each batch. Resolve incomplete states before recording a writer drain.

The cleanup operation for event-only storage first checks the D1 admission and reference snapshot. Run it after closing legacy claims and checking deployment convergence. Disable new admission and ensure there are no pending reservations or initializations for the duration of the bounded cleanup. Existing links continue to use their established records. The room transaction checks that the event key is still its only key, has no live events, and has no alarm or connection. It deletes only that key. Repeating the operation after completion returns an empty room. Reopen admission after verifying the aggregate result.

The unlinked-session cleanup follows the same admission procedure. It requires the exact unconfirmed Web generation, no mobile claim, the full session retention window elapsed, an empty event queue, and no D1 reference. The room rechecks the generation in its transaction before removing the session and empty queue keys. Treat nonempty event records, incomplete confirmations or revocations, and an active D1 reference with inconsistent room state as separate observations.

For a historical claim with two explicitly unconfirmed devices, use `cleanup-expired-claim` only for rooms reported as `expired_abandoned_claim` after the current Worker is fully deployed. This mode also requires the full retention window, no alarm or outstanding pairing work, no D1 reference or registered mobile identity, and either no queue or an empty queue. Keep admission paused throughout the cleanup. Restore it afterward, confirm existing links remain present, and run diagnosis again. For other expired claims, diagnosis reports the first reason for retention in this order: mobile registration, scheduled alarm, retention window, peer confirmation, known nonempty event queue, or unrecognized storage. Diagnosis only reports counts and leaves these rooms untouched.

Recovery requires reserved admission, enforced invitations, closed legacy claims, and a recorded legacy writer drain. Inspect every namespace API page while the drain marker is unset. Verify that older Worker deployments and pending legacy confirmations have converged before recording the drain. The room verifies the exact expired generation again in its storage transaction before restoring a missing alarm. The existing alarm owns reclamation and checks the live generation before deleting temporary storage. Retry the same batch after an uncertain request. An existing alarm, changed generation, or unavailable store prevents a new schedule. Read back the resulting storage counts before recording completion.

The mobile device list includes each link’s attempt ID. Current clients send that ID when disconnecting a link. The Worker checks an ID when supplied, and accepts older clients that omit it. If a room no longer holds a session, an authenticated request can check the matching, fully settled revocation in D1.

### Retired pair collection

Apply migration 0007 before deploying the Worker. It creates a receipt table and a retry marker without changing the state of existing links. Collection starts disabled. Existing revoked pairs become eligible after 30 days. The Worker checks the exact room generation and waits for its connections to close. D1 removes eligible rows in one transaction and keeps a terminal receipt for up to seven days. The receipt table holds at most 2,048 rows. A full receipt table delays collection. Mobile registrations are preserved.

Before activation, verify that the compatible app has been distributed, required-update control is proven, and older Worker and Durable Object deployments have converged. Keep reserved admission enabled. Enable `PAIR_REQUIRE_ATTEMPT_ID` first and check ordinary confirmation and disconnect flows before enabling `PAIR_COLLECTION_ENABLED`. To pause collection, remove `PAIR_COLLECTION_ENABLED` and retain attempt-ID enforcement. Both allocation routes keep a code unavailable while its receipt remains.

### Unlinked mobile enrollments

Migration 0008 records when a phone lost its last PC link. The pairing transaction clears that timestamp when a phone links to any PC. Removing an old PC link from storage does not remove the timestamp. The migration does not expire any registrations.

Keep the D1 enrollment policy disabled until the compatible app is distributed and its server-side release controls have been verified. After reserved admission is live, close legacy creation and claims in the D1 policy. Allow already claimed legacy connections to finish. Confirm from the live Durable Object inventory that no old pending or uncertain commit remains, including rooms whose normal retry alarms stopped. Record the successful verification in `legacy_drained_at` only after all earlier Worker versions have converged. Thereafter, legacy confirmation can read an already committed result but cannot write a new pairing. Keep both legacy cutover values when pausing expiry. An incomplete or unavailable inventory keeps expiry disabled.

The enrollment must be unlinked for 30 days and at least 30 days must have passed since the post-verification activation. Once the Worker flag and the D1 policy are both enabled, each scheduled run expires at most eight eligible registrations. The transaction preserves phones with a pairing, pending reservation, or retained reference. To suspend expiry, disable the policy. A phone whose registration already expired can re-enroll using a new PC code.

## Web inbox connection budgets

Live delivery uses an authenticated WebSocket. A D1 lease is required before the room accepts a socket. The atomic D1 insertion applies 512 deployment-wide, 4 per room and receiver, and 24 per source budgets. The source key is derived from the provider's connecting address (IPv6 grouped by /64); the Worker also applies the existing rate-window mechanism before contacting the room. The browser fetches queued events after disconnect and retries with bounded backoff and jitter.

The one-minute Worker schedule starts retiring leases after 15 minutes and processes at most 24 at a time. It releases a lease when the matching socket is closed or absent after its pending admission has been invalidated. A closing socket still consumes capacity. Apply the lease schema before deploying the Worker. The first request, alarm, or message on an older room closes pre-budget sockets. Verify older room convergence separately before treating the numerical ceiling as covering pre-deployment connections.

### Retire pre-budget connections

Migration 0006 adds a resumable pass over the retained D1 pairing room IDs. After the lease-enforcing Worker is active and older versions have drained, enable `WEB_SOCKET_LEGACY_DRAIN`. Each scheduled tick checks at most eight known rooms. A room with an old socket still closing holds the cursor. A room with only leased or closed sockets can advance it. The pass does not remove pairing data or close leased sockets. Read `web_socket_legacy_rollout.completed` to confirm that the known D1 room pass finished. Disable the setting to pause the pass.

## Mobile release policy administration

The policy API at `/api/admin/mobile-release-policy` serves the operator on the configured HTTPS origin. Attach a dedicated Cloudflare Access application to the administrative path. The Worker verifies the application token against `MOBILE_RELEASE_ACCESS_ISSUER` and `MOBILE_RELEASE_ACCESS_AUDIENCE`, then checks its subject against `MOBILE_RELEASE_ACCESS_OPERATOR`. Set `MOBILE_RELEASE_ADMIN_ORIGIN` to the HTTPS origin that serves the administration path. Keep the public inbox and its WebSocket outside the Access application.

Open the same path in a browser for the operator console. It reports the effective enforcement state separately from the saved policy and shows the latest ten audit entries. The console previews a change before publishing it, keeps the operation identifier for an uncertain retry, and requires a fresh review after a revision conflict. Both the console and API accept normal or maintenance policies. Required-update publication remains unavailable until the Worker can verify mobile release identity.

A confirmed same-origin update includes the expected revision, an operation ID, a reason, and the desired mode and expiry. An update policy also supplies a release minimum or an explicit null for each platform. The policy store publishes the new revision and its audit entry in one insert. If another update committed first, the caller reloads before confirming new settings. A retry of the same operation returns its original revision. Rollback publishes a new revision with the intended earlier settings.

The mobile policy guard stays off until a normal policy is initialized and the mobile clients and verified release identity are ready. With the guard enabled, the app can read the current decision at `/api/v1/mobile/release-policy` without an enrollment. A maintenance decision pauses mobile pairing, device management, handoff submission and receipt checks. Browser receivers can still read already accepted handoffs and manage their existing links. A handoff accepted before a revision changes stays available for browser retrieval. Its socket and push notifications stop when the accepted revision is no longer current. Cleanup and in-flight pairing reconciliation continue so that recorded work converges.

## Operator-issued pairing invitations

New PC admissions use a bounded pool of expiring, single-use invitations when invitation enforcement is enabled. D1 is authoritative. Allocation must consume the invitation and reserve one exact generation in the same write. A failed or rolled-back allocation leaves the invitation available. An uncertain outcome must not silently issue another invitation. Reconcile or wait for the bounded reservation to expire before offering a replacement.

Activate only after older pending reservations have settled. Established pair credentials continue to authenticate inbox and disconnection operations. If activation cannot proceed, suspend new admission while preserving existing pairs. Invitation enforcement does not add an app release credential or change the signed release identity policy.

Apply migration 0010 before deploying the Worker that reads the new policy. The migration preallocates 64 invitation rows. A row stays allocated for its 15-minute window even when consumed or revoked, so retrying the issuing operation cannot disclose or recreate the same invitation during that window. Only the digest is stored. The authenticated issuing response displays the invitation once and uses `Cache-Control: no-store`.

Protect `/api/admin/pair-invitations` with the same Cloudflare Access operator settings as the mobile policy console, leaving public pairing and the inbox outside that application. Confirm the application covers the invitation path, verify the allowed operator and rejected unauthenticated request, and issue a test invitation while enforcement remains off.

Before switching `pair_invitation_policy.required` to 1, suspend new pairing, allow outstanding reservations to settle, and verify the bounded admission path is active. The required-mode D1 triggers reject reservations without available invitations and reject newly established pairs without the exact invited reservation. Check a normal invitation, expiry, duplicate use, and an already-established pair before resuming general issuance. If the invitation workflow fails, keep new pairing paused until the cause is resolved.

## WebのQR読み取り

[Issue #6](https://github.com/Special-Rapid/qr.snkisk.com/issues/6)の「読み取る」画面は連携なしでも使えます。カメラはHTTPS/localhostとブラウザ許可が必要で、非対応・拒否・カメラなしの場合は画像選択を使います。映像・画像を送信せず、結果はコピーまたはHTTP(S)リンクを明示して開きます。結果後は停止し、次の読取を再開します。離脱・非表示・停止中に解決した権限要求の映像も解放します。

`public/scan-decoder.js`は拡張と同じjsQRデコーダーを同梱した生成済みコードです。rootの依存を用意して`node apps/handoff/scripts/build-scanner.mjs`で再生成します。実カメラ、Safari/Firefoxの実機は未検証です。

映像領域の`--camera-canvas`は映像未到着時の黒背景を定義する共通tokenです。

同梱jsQRの著作権・Apache-2.0本文は`public/jsqr-LICENSE.txt`に保持し、再生成時にコピーします。

Scanner integration uses `web/app.ts` as the app source and a narrow `web/scanner-contract.d.ts` declaration for the existing scanner module. The declaration describes the consumed API; it does not claim strict type checking of scanner internals. `build:web` regenerates the decoder from the current extension TypeScript sources before emitting the app.

The page synchronizes the browser color scheme and theme color with the selected appearance, including system changes. Local result consumers may call `subscribeResults` after initialization and use its return value to unsubscribe. They receive immutable snapshots without replay. A new scan clears previous choices before decoding, even if permission is denied. No subscription sends a result automatically.

## Peer delivery (draft)

[Issue #7](https://github.com/Special-Rapid/qr.snkisk.com/issues/7) tracks direct device links. The sender selects individual recipients. Each target has a ten-minute queue and receipt. A partial response keeps the request ID for retry. The clients distinguish server acceptance from acknowledgement by a receiver.

A peer notification opens the inbox and does not enqueue an acknowledgement for a legacy pairing. The original notification, pairing and extension controls remain available. When an existing connection owns the push endpoint, the new registration reports the conflict and leaves that subscription in place. Direct links still receive events while the page is open.

A previously confirmed web and mobile pair can send in either direction while the original session and both receivers remain active. The web client uses its scoped pairing cookie for this route. Direct links use a separate browser identity. When both routes reach one phone, the web client offers the direct route once and clears the selection if the route changes. The original phone-to-browser queue retains its existing WebSocket, notification and receipt handling.

Migration 0011 follows the existing ten migrations. It adds active peer relationships and protects linked phones from idle cleanup. Existing pairings are checked on demand. The managed-invitation setting blocks new direct enrollment. Mobile release controls apply to peer requests. Production migration, real notification delivery and compatibility with installed clients remain unverified.
