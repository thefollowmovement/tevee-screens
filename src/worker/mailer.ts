// Envoi SMTP des e-mails d'alerte (nodemailer, voir docs/decisions.md, T12).
// Utilisé seulement par le worker, et seulement si ALERT_SMTP_URL,
// ALERT_EMAIL_TO et ALERT_EMAIL_FROM sont renseignés.
import nodemailer from "nodemailer";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import type { AlertMailer } from "./notify";

/** Délais courts : un serveur SMTP muet ne retient pas le worker. */
const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 };

export function createSmtpMailer(config: Extract<AlertEmailConfig, { enabled: true }>): AlertMailer {
  // Options de transport (pas de « defaults » de message) : l'adresse et les délais.
  const transport = nodemailer.createTransport({ url: config.smtpUrl, ...TIMEOUTS, logger: false, debug: false });
  return {
    async send(mail) {
      await transport.sendMail({ from: mail.from, to: mail.to, subject: mail.subject, text: mail.text });
    },
  };
}
