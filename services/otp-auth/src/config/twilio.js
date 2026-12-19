export function createTwilioClient() {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN } = process.env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
    throw new Error('Twilio credentials not set');
  }
  const twilio = (await import('twilio')).default;
  return twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
}


