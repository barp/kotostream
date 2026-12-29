import { createClient, type GenericCtx } from '@convex-dev/better-auth';
import { convex, crossDomain } from '@convex-dev/better-auth/plugins';
import { betterAuth } from 'better-auth/minimal';
import { bearer, emailOTP } from 'better-auth/plugins';
import { components } from './_generated/api';
import type { DataModel } from './_generated/dataModel';
import { query } from './_generated/server';
import authConfig from './auth.config';
import { OTP_EXPIRES_IN_SECONDS, sendAuthOtpEmail } from './lib/email';

export const authComponent = createClient<DataModel>(components.betterAuth);

export function createAuth(ctx: GenericCtx<DataModel>) {
  const siteUrl = process.env.SITE_URL?.trim() || 'http://localhost:5173';
  const extensionOrigin = process.env.EXTENSION_ORIGIN?.trim();
  const vnDesktopOrigins = [
    'http://localhost:5179',
    'tauri://localhost',
    'http://tauri.localhost',
    'https://tauri.localhost',
  ];
  const trustedOrigins = Array.from(
    new Set([siteUrl, ...vnDesktopOrigins, ...(extensionOrigin ? [extensionOrigin] : [])])
  );

  return betterAuth({
    baseURL: process.env.CONVEX_SITE_URL,
    secret: process.env.BETTER_AUTH_SECRET,
    trustedOrigins,
    database: authComponent.adapter(ctx),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
    },
    emailVerification: {
      autoSignInAfterVerification: true,
      sendOnSignUp: true,
      sendOnSignIn: true,
    },
    plugins: [
      crossDomain({ siteUrl }),
      convex({ authConfig }),
      // Allows Chrome extension popup, dashboard, and MV3 service worker to authenticate via Bearer token
      bearer(),
      emailOTP({
        otpLength: 6,
        expiresIn: OTP_EXPIRES_IN_SECONDS,
        allowedAttempts: 5,
        storeOTP: 'hashed',
        overrideDefaultEmailVerification: true,
        sendVerificationOnSignUp: true,
        disableSignUp: true,
        async sendVerificationOTP({ email, otp, type }) {
          await sendAuthOtpEmail({ email, otp, type });
        },
      }),
    ],
  });
}

/**
 * Returns the Better Auth user profile for the currently signed-in session (or null).
 */
export const getCurrentUser = query({
  args: {},
  handler: async (ctx) => {
    return authComponent.safeGetAuthUser(ctx);
  },
});
