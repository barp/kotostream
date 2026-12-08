import { getAuthConfigProvider } from '@convex-dev/better-auth/auth-config';
import type { AuthConfig } from 'convex/server';

/**
 * Better Auth hosted directly on Convex via @convex-dev/better-auth.
 * `getAuthConfigProvider()` automatically uses Convex's built-in `CONVEX_SITE_URL`
 * as the JWT issuer — no separate `AUTH_ISSUER_DOMAIN` env var is required.
 */
export default {
  providers: [getAuthConfigProvider()],
} satisfies AuthConfig;
