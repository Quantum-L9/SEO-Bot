/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Notification Service
 * Multi-channel operator notifications: Email + Telegram
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import axios from "axios";
import nodemailer, { type Transporter } from "nodemailer";
import { getConfig } from "../core/config.js";
import { createModuleLogger } from "../core/logger.js";
import { redactForLog, safeErrorMessage } from "../core/redact.js";

const logger = createModuleLogger("notifications");

export type AlertSeverity = "info" | "warning" | "critical";

interface Alert {
  title: string;
  message: string;
  severity: AlertSeverity;
  clientDomain?: string;
  module?: string;
  data?: Record<string, unknown>;
}

export const NO_ALERT_CHANNEL =
  "set SMTP_PASSWORD and OPERATOR_EMAIL, or TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID";

/** Where an alert goes with the present settings; empty when it goes nowhere. */
export function alertChannels(): string[] {
  const config = getConfig();
  const channels: string[] = [];
  if (config.SMTP_PASSWORD && config.OPERATOR_EMAIL) channels.push("e-mail");
  if (config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID) channels.push("Telegram");
  return channels;
}

export class NotificationService {
  private readonly transporter: Transporter | null = null;

  constructor() {
    const config = getConfig();

    if (config.SMTP_PASSWORD) {
      this.transporter = nodemailer.createTransport({
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: config.SMTP_PORT === 465,
        auth: {
          user: config.SMTP_USER,
          pass: config.SMTP_PASSWORD,
        },
      });
    }
  }

  async sendAlert(raised: Alert): Promise<void> {
    const config = getConfig();
    // An alert can quote an error, and it leaves the server.
    const alert = redactForLog(raised) as Alert;

    const about = { title: alert.title, severity: alert.severity, client: alert.clientDomain };
    if (alertChannels().length === 0) {
      logger.warn(about, `Alert reached nobody: ${NO_ALERT_CHANNEL}`);
      return;
    }
    logger.info(about, "Sending alert");

    const promises: Promise<void>[] = [];

    // Email
    if (this.transporter && config.OPERATOR_EMAIL) {
      promises.push(this.sendEmail(alert));
    }

    // Telegram
    if (config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID) {
      promises.push(this.sendTelegram(alert));
    }

    await Promise.allSettled(promises);
  }

  private async sendEmail(alert: Alert): Promise<void> {
    const config = getConfig();
    const severityEmoji = { info: "ℹ️", warning: "⚠️", critical: "🚨" };

    try {
      const transporter = this.transporter;
      if (!transporter) {
        logger.warn("SMTP transporter not initialized; skipping email alert");
        return;
      }
      await transporter.sendMail({
        from: `"L9 SEO Bot" <${config.OUTREACH_FROM_EMAIL || "bot@l9.dev"}>`,
        to: config.OPERATOR_EMAIL,
        subject: `${severityEmoji[alert.severity]} [L9 SEO] ${alert.title}`,
        html: `
          <div style="font-family: monospace; padding: 20px;">
            <h2>${alert.title}</h2>
            ${alert.clientDomain ? `<p><strong>Client:</strong> ${alert.clientDomain}</p>` : ""}
            ${alert.module ? `<p><strong>Module:</strong> ${alert.module}</p>` : ""}
            <p>${alert.message}</p>
            ${alert.data ? `<pre>${JSON.stringify(alert.data, null, 2)}</pre>` : ""}
            <hr/>
            <p style="color: #666; font-size: 12px;">L9 SEO Bot - Autonomous Monitoring</p>
          </div>
        `,
      });
      logger.debug("Email alert sent");
    } catch (error: unknown) {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        "Failed to send email alert",
      );
    }
  }

  private async sendTelegram(alert: Alert): Promise<void> {
    const config = getConfig();
    const severityEmoji = { info: "ℹ️", warning: "⚠️", critical: "🚨" };

    const text = [
      `${severityEmoji[alert.severity]} *${alert.title}*`,
      alert.clientDomain ? `📍 ${alert.clientDomain}` : "",
      alert.module ? `🔧 ${alert.module}` : "",
      "",
      alert.message,
      alert.data ? `\`\`\`\n${JSON.stringify(alert.data, null, 2)}\n\`\`\`` : "",
    ]
      .filter(Boolean)
      .join("\n");

    try {
      // Telegram accepts the bot token only in the path. It stays in the request
      // and is scrubbed from anything logged (safeErrorMessage, logger redaction).
      await axios.post(
        `https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
          chat_id: config.TELEGRAM_CHAT_ID,
          text,
          parse_mode: "Markdown",
        },
        { timeout: 15_000 },
      );
      logger.debug("Telegram alert sent");
    } catch (error: unknown) {
      logger.error({ error: safeErrorMessage(error) }, "Failed to send Telegram alert");
    }
  }

  async sendWeeklyReport(report: {
    clientDomain: string;
    summary: string;
    htmlReport: string;
  }): Promise<void> {
    const config = getConfig();

    if (!this.transporter || !config.OPERATOR_EMAIL) return;

    try {
      await this.transporter.sendMail({
        from: `"L9 SEO Bot" <${config.OUTREACH_FROM_EMAIL || "bot@l9.dev"}>`,
        to: config.OPERATOR_EMAIL,
        subject: `📊 [L9 SEO] Weekly Report - ${report.clientDomain}`,
        html: report.htmlReport,
      });
      logger.info({ client: report.clientDomain }, "Weekly report sent");
    } catch (error: unknown) {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        "Failed to send weekly report",
      );
    }
  }
}

// Singleton
let _notificationService: NotificationService | null = null;

export function getNotificationService(): NotificationService {
  _notificationService ??= new NotificationService();
  return _notificationService;
}
