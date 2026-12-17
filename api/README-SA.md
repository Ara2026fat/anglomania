# Anglomania Edu (Saudi) API — setup

Same engine as the Egypt API (teacher rooms, entitlements, store), tuned for Saudi: SAR, Asia/Riyadh,
origins anglomaniaedu.com, payment methods bank/STC Pay/Salla. Salla is the checkout + payment + VAT invoice;
this API delivers the file into the teacher's room after Salla reports the order paid.

## Cloudflare (once)
1. Workers & Pages → Create Worker `anglomania-edu-api` → paste `worker.txt` (built by `python3 build.py` → `worker.js`).
2. D1 database → bind as `DB`. R2 bucket → bind as `FILES`.
3. Secrets: `ADMIN_PIN` (owner PIN), `SALLA_WEBHOOK_SECRET` (any long random string, ≥ 8 chars).
4. Never put a secret in the repo.

## Salla
1. Salla dashboard → Developer Tools → Webhooks → Add New Webhook (Pro/Special plans only).
2. Events: order payment updated + order status updated. URL: `https://<worker-domain>/api/salla/webhook?t=<SALLA_WEBHOOK_SECRET>`.
   (If Salla shows a secret/signature field, put the same secret there; the API accepts X-Salla-Signature HMAC-SHA256 too.)
3. Each Salla product's SKU must equal the file code set in the admin Store tab (e.g. `SA-001`).
4. Place one test order, then open the Store tab → Salla events: any event the API could not map shows as "held" with the reason.

## Status
UNVERIFIED against live Salla payloads (field names, signature method). All events are stored raw (salla_events) so the first test order shows exactly what to adjust.
Tests: 14 local checks pass (signature, replay, unpaid, unknown SKU, multi-item, auto user, retry).
