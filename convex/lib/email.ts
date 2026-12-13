export type AuthOtpType = 'email-verification' | 'forget-password' | 'sign-in' | 'change-email';

export interface BuiltEmail {
  subject: string;
  html: string;
  text: string;
}

export interface ResendSendParams {
  apiKey: string;
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  fetchImpl?: typeof fetch;
}

const RESEND_API_URL = 'https://api.resend.com/emails';
export const OTP_EXPIRES_IN_SECONDS = 600; // 10 minutes
const OTP_EXPIRES_MINUTES = Math.round(OTP_EXPIRES_IN_SECONDS / 60);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildOtpEmail(params: {
  otp: string;
  type: AuthOtpType;
  appName?: string;
  expiresInMinutes?: number;
}): BuiltEmail {
  const appName = params.appName?.trim() || 'KotoStream';
  const expiresInMinutes = params.expiresInMinutes ?? OTP_EXPIRES_MINUTES;
  const safeAppName = escapeHtml(appName);
  const safeOtp = escapeHtml(params.otp);

  let subject: string;
  let heading: string;
  let intro: string;
  let ignoreNote: string;

  switch (params.type) {
    case 'email-verification':
      subject = `Verify your ${appName} email`;
      heading = 'Confirm your email address';
      intro = `Enter this 6-digit verification code in ${appName} to confirm your email address and activate your account:`;
      ignoreNote = `If you didn't create a ${appName} account, you can safely ignore this email.`;
      break;
    case 'forget-password':
      subject = `Reset your ${appName} password`;
      heading = 'Reset your password';
      intro = `Enter this 6-digit code in ${appName} to choose a new password:`;
      ignoreNote = `If you didn't request a password reset, you can safely ignore this email — your password will not change.`;
      break;
    case 'change-email':
      subject = `Confirm your new ${appName} email`;
      heading = 'Confirm your new email address';
      intro = `Enter this 6-digit code in ${appName} to confirm your email address change:`;
      ignoreNote = `If you didn't request this change, you can safely ignore this email.`;
      break;
    case 'sign-in':
    default:
      subject = `Your ${appName} sign-in code`;
      heading = 'Sign in to your account';
      intro = `Enter this 6-digit code in ${appName} to sign in:`;
      ignoreNote = `If you didn't try to sign in, you can safely ignore this email.`;
      break;
  }

  const text = [
    heading,
    '',
    intro,
    '',
    params.otp,
    '',
    `This code expires in ${expiresInMinutes} minutes.`,
    ignoreNote,
  ].join('\n');

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background-color:#0f1117;color:#e5e7eb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:480px;margin:0 auto;background-color:#171a23;border:1px solid #2a2f3d;border-radius:12px;">
      <tr>
        <td style="padding:28px 28px 24px;">
          <div style="font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#a5b4fc;margin-bottom:8px;">
            ${safeAppName}
          </div>
          <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;color:#f9fafb;">
            ${escapeHtml(heading)}
          </h1>
          <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#cbd5e1;">
            ${escapeHtml(intro)}
          </p>
          <div style="margin:0 0 20px;padding:16px 20px;background-color:#0f1117;border:1px solid #31374a;border-radius:10px;text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:32px;font-weight:700;letter-spacing:0.28em;color:#ffffff;">
            ${safeOtp}
          </div>
          <p style="margin:0 0 8px;font-size:13px;line-height:1.5;color:#94a3b8;">
            This code expires in ${expiresInMinutes} minutes.
          </p>
          <p style="margin:0;font-size:12px;line-height:1.5;color:#64748b;">
            ${escapeHtml(ignoreNote)}
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return { subject, html, text };
}

export async function sendResendEmail(params: ResendSendParams): Promise<{ id?: string }> {
  const apiKey = params.apiKey.trim();
  const from = params.from.trim();
  if (!apiKey) {
    throw new Error('RESEND_API_KEY is not configured in Convex environment variables.');
  }
  if (!from) {
    throw new Error('EMAIL_FROM is not configured in Convex environment variables.');
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const response = await fetchFn(RESEND_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [params.to],
      subject: params.subject,
      html: params.html,
      text: params.text,
    }),
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    throw new Error(`Resend email delivery failed (${response.status}): ${errBody.slice(0, 240)}`);
  }

  return (await response.json().catch(() => ({}))) as { id?: string };
}

export async function sendAuthOtpEmail(params: {
  email: string;
  otp: string;
  type: AuthOtpType;
}): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY?.trim() ?? '';
  const from = process.env.EMAIL_FROM?.trim() ?? '';
  const built = buildOtpEmail({
    otp: params.otp,
    type: params.type,
    expiresInMinutes: OTP_EXPIRES_MINUTES,
  });

  await sendResendEmail({
    apiKey,
    from,
    to: params.email,
    subject: built.subject,
    html: built.html,
    text: built.text,
  });
}
