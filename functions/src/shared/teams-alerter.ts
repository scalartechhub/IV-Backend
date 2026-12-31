/**
 * teams-alerter.ts  (now backed by Discord Incoming Webhook)
 *
 * Sends error alert notifications to a Discord channel via an Incoming
 * Webhook URL stored in the DISCORD_WEBHOOK_URL environment variable.
 *
 * - Only fires in production unless TEAMS_ALERT_IN_DEV=true is set.
 * - Fire-and-forget: errors are logged but never re-thrown so alerting
 *   never breaks the primary request/function flow.
 *
 * Discord webhook format reference:
 * https://discord.com/developers/docs/resources/webhook#execute-webhook
 */

import { getApps } from 'firebase-admin/app';
import { logger } from './logger';
import { appConfig } from '../config/app.config';
import { firestoreConfigService } from '../config/firestore-config.service';

const PROD_PROJECT_ID = 'interview-prod-dd24f';
const DEV_PROJECT_ID = 'interview-89e09';

function getDiscordWebhookUrl(): string | undefined {
  return (
    firestoreConfigService.getDiscordConfig().webhookUrl ||
    process.env.DISCORD_WEBHOOK_URL
  )?.trim();
}

function resolveRuntimeContext(): { isProduction: boolean; projectId: string; consoleUrl: string } {
  const activeProjectId = (
    getApps()[0]?.options?.projectId ||
    firestoreConfigService.getFirebaseConfig()?.projectId ||
    process.env.FB_PROJECT_ID ||
    process.env.FIREBASE_PROJECT_ID ||
    process.env.GCLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    ''
  ).trim();

  let isProduction: boolean;
  if (activeProjectId === DEV_PROJECT_ID || activeProjectId.toLowerCase().includes('dev')) {
    isProduction = false;
  } else if (activeProjectId === PROD_PROJECT_ID) {
    isProduction = true;
  } else {
    isProduction = appConfig.isProduction;
  }

  const projectId = activeProjectId || (isProduction ? PROD_PROJECT_ID : DEV_PROJECT_ID);
  return {
    isProduction,
    projectId,
    consoleUrl: `https://console.firebase.google.com/project/${projectId}/functions/logs`,
  };
}

const MAX_STACK_LENGTH = 1000;

/** Discord embed color: red for errors */
const COLOR_ERROR = 0xe74c3c;

function redact(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z\-_]{10,}/g, '[key]')
    .replace(/AQ\.[0-9A-Za-z\-_]{10,}/g, '[key]');
}

function truncate(text: string, maxLen: number): string {
  const safe = redact(text);
  if (safe.length <= maxLen) return safe;
  return safe.slice(0, maxLen) + '\n… (truncated)';
}

interface AlertOptions {
  /** Human-readable name: function name or "POST /v2/interviews/start" */
  context: string;
  error: Error | unknown;
  /** Extra key-value pairs to surface as embed fields */
  extras?: Record<string, string>;
  /** Authenticated user who encountered the error */
  user?: {
    uid?: string;
    name?: string;
    email?: string;
  };
}

/**
 * Builds a Discord webhook payload with a rich embed card.
 */
function buildPayload(
  opts: AlertOptions,
  runtime: { isProduction: boolean; projectId: string; consoleUrl: string },
): Record<string, unknown> {
  const err = opts.error instanceof Error ? opts.error : null;
  const message = err?.message ?? String(opts.error);
  const stack = err?.stack ? truncate(err.stack, MAX_STACK_LENGTH) : 'No stack trace available';
  const env = runtime.isProduction ? '🔴 Production' : '🟡 Development';
  const timestamp = new Date().toISOString();

  const extraFields = opts.extras
    ? Object.entries(opts.extras).map(([name, value]) => {
        const cleanVal = truncate(String(value ?? ''), 980);
        return {
          name: name.slice(0, 250),
          value: cleanVal.includes('\n') ? cleanVal : `\`${cleanVal}\``,
          inline: !cleanVal.includes('\n') && cleanVal.length < 80,
        };
      })
    : [];

  const statusCode = opts.extras?.['Status Code'];
  const title = statusCode
    ? `🚨 Error HTTP ${statusCode} — ${opts.context}`
    : `🚨 Function Failure Detected — ${opts.context}`;

  const userFields: Array<{ name: string; value: string; inline: boolean }> = [];
  if (opts.user && (opts.user.uid || opts.user.name || opts.user.email)) {
    const displayName = opts.user.name?.trim() || opts.user.email?.trim() || 'Unknown User';
    const userLabel =
      opts.user.email && opts.user.name && opts.user.email !== opts.user.name
        ? `${displayName} (${opts.user.email})`
        : displayName;
    userFields.push({
      name: '👤 User',
      value: `\`${userLabel}\``,
      inline: true,
    });
    if (opts.user.uid) {
      userFields.push({
        name: '🆔 User ID',
        value: `\`${opts.user.uid}\``,
        inline: true,
      });
    }
  }

  return {
    username: 'IV Backend Alerts',
    embeds: [
      {
        title,
        color: COLOR_ERROR,
        timestamp,
        fields: [
          {
            name: '📍 Context',
            value: `\`${opts.context}\``,
            inline: true,
          },
          {
            name: '🌍 Environment',
            value: env,
            inline: true,
          },
          ...userFields,
          ...extraFields,
          {
            name: '❌ Error Message',
            value: truncate(message, 300),
            inline: false,
          },
          {
            name: '📋 Stack Trace',
            value: `\`\`\`\n${stack}\n\`\`\``,
            inline: false,
          },
        ],
        footer: {
          text: `IV-Backend • ${runtime.projectId}`,
        },
        url: runtime.consoleUrl,
      },
    ],
  };
}

/**
 * Sends an error alert to the configured Discord channel.
 * Safe to call from anywhere — never throws.
 */
export async function notify(opts: AlertOptions): Promise<void> {
  const webhookUrl = getDiscordWebhookUrl();

  if (!webhookUrl) {
    logger.debug('[alerter] DISCORD_WEBHOOK_URL not configured — skipping alert');
    return;
  }

  const runtime = resolveRuntimeContext();
  const disableDevAlerts = process.env.TEAMS_ALERT_IN_DEV === 'false';

  if (!runtime.isProduction && disableDevAlerts) {
    logger.debug(`[alerter] Skipping alert in non-production environment (${runtime.projectId})`);
    return;
  }

  try {
    const payload = buildPayload(opts, runtime);
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      logger.warn(`[alerter] Discord webhook returned ${response.status}: ${body}`);
    } else {
      const code = opts.extras?.['Status Code'] || 'N/A';
      logger.info(`[alerter] Discord alert sent for: ${opts.context} [HTTP ${code}]`);
    }
  } catch (sendError) {
    // Never let alerting crash the process
    logger.warn('[alerter] Failed to send Discord alert', sendError);
  }
}
