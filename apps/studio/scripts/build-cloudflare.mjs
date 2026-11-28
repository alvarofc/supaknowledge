// `npm run build:cloudflare`: `vite build` with Nitro's cloudflare_module preset. A Node script instead of
// `NITRO_PRESET=... vite build`, so the script also runs from npm on Windows.
import { createBuilder } from "vite";

process.env.NITRO_PRESET = "cloudflare_module";
const builder = await createBuilder();
await builder.buildApp();
