# Cloudflare R2 asset storage

Artwork images, markers, models, skyboxes and AR bundles live in an R2 bucket
(`gbr-assets`, same key layout as the old Supabase bucket: `artworks/<id>/...`,
`bundles/<version>/...`). R2 has no egress fees.

## One-time setup

1. **Create the bucket** (Cloudflare dashboard → R2 → Create bucket → `gbr-assets`).
2. **Make it publicly readable**: bucket → Settings → Public access. Either connect a
   custom domain (recommended) or enable the `r2.dev` URL.
3. **CORS**: bucket → Settings → CORS policy → paste `cloudflare/cors.json`
   (the AR scanner fetches `.mind`/`.glb` files cross-origin).
4. **Upload the existing files** from the Supabase zip, keeping paths. Unzip, then:
   ```bash
   # R2 → Manage API tokens → create an S3 token, then:
   export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
   aws s3 sync ./gbr-assets s3://gbr-assets \
     --endpoint-url https://<ACCOUNT_ID>.r2.cloudflarestorage.com --region auto
   ```
   (`./gbr-assets` must be the folder that contains `artworks/` and `bundles/`.)
5. **Deploy the upload worker**:
   ```bash
   cd cloudflare/upload-worker
   npx wrangler deploy
   ```
   Edit `ALLOWED_ORIGINS` in `wrangler.toml` first if you host on another domain.
6. **Point the app at it**: set `publicBase` and `uploadUrl` in `storage-config.js`.
   Until both are set, the app keeps using the old Supabase URLs.

## How it fits together

- Reads: browsers fetch straight from the R2 public URL.
- Writes: the admin page PUTs files to the worker with the signed-in admin's Firebase
  ID token; the worker verifies it (admin claim or uid in `ADMIN_UIDS`) and writes to R2.
- Existing Firebase records still contain Supabase URLs. `gbrAssetUrl()` in
  `storage-config.js` rewrites them to the R2 URL at load time, so no database
  migration is needed. Saving an artwork in admin writes the new URL.

`supabase/functions/upload-signed-url` is no longer used and can be deleted once the
move is verified. The `groq-proxy`, `learn-more` and `recaptcha-verify` functions stay on Supabase.
