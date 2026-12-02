import nodemailer from "nodemailer";

export async function deliverPasswordReset(email: string, token: string) {
  const appUrl = process.env.APP_URL ?? "http://localhost:5174";
  const resetUrl = `${appUrl}/?reset=${encodeURIComponent(token)}`;
  if (process.env.EMAIL_MODE === "console" || !process.env.SMTP_HOST) {
    if (process.env.NODE_ENV === "production") throw new Error("SMTP delivery must be configured in production.");
    console.info(`[CodeRevive development reset] ${email}: ${resetUrl}`);
    return;
  }
  const port = Number(process.env.SMTP_PORT ?? 587);
  const transport = nodemailer.createTransport({ host: process.env.SMTP_HOST, port, secure: port === 465, auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined });
  await transport.sendMail({ from: process.env.EMAIL_FROM ?? "CodeRevive AI <no-reply@localhost>", to: email, subject: "Reset your CodeRevive AI password", text: `Use this link within 30 minutes to reset your password: ${resetUrl}` });
}
