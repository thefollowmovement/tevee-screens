// Envoi SMTP des e-mails d'alerte (nodemailer, voir docs/decisions.md, T12).
// Utilisé seulement par le worker, et seulement si ALERT_SMTP_URL,
// ALERT_EMAIL_TO et ALERT_EMAIL_FROM sont renseignés.
import nodemailer from "nodemailer";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import type { AlertMailer } from "./notify";

/** Délais courts : un serveur SMTP muet ne retient pas le worker. */
const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 };

/**
 * Un transport par envoi : l'abandonner (`signal`) ferme SA connexion
 * (`transport.close()`), sans toucher aux envois suivants. Un envoi abandonné
 * ne peut donc plus aboutir après la reprise de l'alerte par un autre passage.
 */
export function createSmtpMailer(config: Extract<AlertEmailConfig, { enabled: true }>): AlertMailer {
  return {
    async send(mail, signal) {
      // Options de transport (pas de « defaults » de message) : l'adresse et les délais.
      const transport = nodemailer.createTransport({ url: config.smtpUrl, ...TIMEOUTS, logger: false, debug: false });
      const onAbort = () => transport.close();
      if (signal?.aborted) {
        transport.close();
        throw new Error("envoi abandonné");
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        // Toutes les adresses refusées : `sendMail` lève une erreur. Une partie seulement : l'e-mail est parti.
        const info = await transport.sendMail({ from: mail.from, to: mail.to, subject: mail.subject, text: mail.text, ...(mail.html ? { html: mail.html } : {}), signal });
        return { rejected: info.rejected ?? [] };
      } finally {
        signal?.removeEventListener("abort", onAbort);
        transport.close();
      }
    },
  };
}
