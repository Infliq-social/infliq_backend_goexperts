module.exports = async () => {
  await globalThis.__realtimeRedis?.stop();
  await globalThis.__realtimePg?.stop();
};
