# supaknowledge.com

The landing page: a static [Astro](https://astro.build) site served by Cloudflare Workers static assets.

It is not an npm workspace of the repository (its dependencies would reshuffle the root lockfile), so it has its
own `package-lock.json`:

```bash
cd apps/site && npm install
npm run dev      # http://localhost:4321
npm run deploy   # astro build, then wrangler deploy
```

- `wrangler.jsonc` attaches the custom domains `supaknowledge.com` and `www.supaknowledge.com`; the zone lives in
  the same Cloudflare account. `worker.js` redirects `www` to the apex and serves everything else from `dist/`.
- Screenshots in `src/assets` are Studio with the fictional Acme data; Astro converts them to WebP at build time.
- `public/launch.mp4` is the 0.1 launch video, re-encoded for the web.
