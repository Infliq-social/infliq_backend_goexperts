import { CustomError } from '../../../shared/utils';
import { ServiceConfig } from '../../../shared/types';

/**
 * Sends one-time codes by SMS (Twilio) or email (SMTP). When the provider is not configured the
 * request fails with 503 instead of reporting a code as sent that nobody can receive.
 */
export class CodeDelivery {
  constructor(private readonly config: ServiceConfig) {}

  get smsConfigured(): boolean {
    const t = this.config.twilio;
    return !!(t?.accountSid && t.authToken && t.phoneNumber);
  }

  get emailConfigured(): boolean {
    const e = this.config.email;
    return !!(e?.host && e.auth?.user && e.auth?.pass);
  }

  async sms(to: string, body: string): Promise<void> {
    if (!this.smsConfigured) {
      throw new CustomError('SMS delivery is not configured', 503, 'SMS_NOT_CONFIGURED');
    }
    const t = this.config.twilio!;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const twilio = require('twilio');
    try {
      await twilio(t.accountSid, t.authToken).messages.create({ from: t.phoneNumber, to, body });
    } catch (error: any) {
      throw new CustomError('Could not send SMS', 502, 'SMS_SEND_FAILED', { providerCode: error?.code });
    }
  }

  async email(to: string, subject: string, text: string): Promise<void> {
    if (!this.emailConfigured) {
      throw new CustomError('Email delivery is not configured', 503, 'EMAIL_NOT_CONFIGURED');
    }
    const e = this.config.email!;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodemailer = require('nodemailer');
    try {
      const transport = nodemailer.createTransport({ host: e.host, port: e.port, secure: e.secure, auth: e.auth });
      await transport.sendMail({ from: process.env['EMAIL_FROM'] || e.auth.user, to, subject, text });
    } catch (error: any) {
      throw new CustomError('Could not send email', 502, 'EMAIL_SEND_FAILED', { providerCode: error?.code });
    }
  }
}
