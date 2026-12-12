// Where uploaded artwork assets (images, markers, models, AR bundles) live.
// Assets are stored in a Cloudflare R2 bucket (no egress fees) and read from its
// public URL. Admin uploads go through the Cloudflare Worker in cloudflare/upload-worker.
// Fill in the two URLs below after creating the bucket and deploying the worker.
(function (root) {
  const CONFIG = {
    // Public base URL files are read from: the asset worker, a custom domain, or the bucket's r2.dev URL. No trailing slash.
    publicBase: "https://gbr-upload.jdconstantino5281.workers.dev",
    // URL of the deployed upload worker. No trailing slash.
    uploadUrl: "https://gbr-upload.jdconstantino5281.workers.dev",
    // The museum guide / AI fill worker (cloudflare/ai-worker). Leave empty to use the Supabase function only.
    aiUrl: "https://gbr-ai.jdconstantino5281.workers.dev",
  };

  // Records saved before the move still point at Supabase; rewrite them on the fly.
  const LEGACY_PREFIXES = [
    "https://twkgioiyfjfkppzerdii.supabase.co/storage/v1/object/public/gbr-assets/",
    // The bucket's r2.dev address is blocked on some networks, so files are served by the worker instead.
    "https://pub-f1377eec82004fc7bfe0fffcbd3ef608.r2.dev/",
  ];

  const configured = !/REPLACE-ME/.test(CONFIG.publicBase);
  const uploadConfigured = !/REPLACE-ME/.test(CONFIG.uploadUrl);

  function gbrAssetUrl(url) {
    if (!configured || typeof url !== "string") return url;
    for (const prefix of LEGACY_PREFIXES) {
      if (url.startsWith(prefix)) return `${CONFIG.publicBase}/${url.slice(prefix.length)}`;
    }
    return url;
  }

  root.GBR_STORAGE = Object.assign({ configured, uploadConfigured, assetUrl: gbrAssetUrl }, CONFIG);
  root.gbrAssetUrl = gbrAssetUrl;
})(typeof self !== "undefined" ? self : window);
