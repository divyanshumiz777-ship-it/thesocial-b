import type Redis from "ioredis";

/**
 * Caption consent for voice sessions, shared by every backend process
 * (BACKEND_WORKERS > 1). On one process server.ts keeps this in two maps;
 * with several, a participant's sockets — and a reconnect — can be on any
 * worker, and a revoke must stop captions on all of them at once, so every
 * check reads Redis (one round trip, about once a second per speaker).
 */
const TTL_SECONDS = 12 * 60 * 60;

export function voiceConsentKeys(prefix = "voice:") {
  return {
    consent: (sessionId: string) => `${prefix}consent:${sessionId}`,
    channel: (sessionId: string) => `${prefix}session-channel:${sessionId}`,
  };
}

export function createVoiceConsentStore(redis: Redis, prefix?: string) {
  const keys = voiceConsentKeys(prefix);
  return {
    async grant(sessionId: string, channelId: string, userId: string) {
      await redis
        .multi()
        .set(keys.channel(sessionId), channelId, "EX", TTL_SECONDS)
        .sadd(keys.consent(sessionId), userId)
        .expire(keys.consent(sessionId), TTL_SECONDS)
        .exec();
    },
    async revoke(sessionId: string, userId: string) {
      await redis.srem(keys.consent(sessionId), userId);
    },
    /** Consented for this session, and the session belongs to `channelId`. */
    async allows(sessionId: string, channelId: string, userId: string): Promise<boolean> {
      const [consented, channel] = await Promise.all([
        redis.sismember(keys.consent(sessionId), userId),
        redis.get(keys.channel(sessionId)),
      ]);
      return consented === 1 && channel === channelId;
    },
    async clear(sessionId: string) {
      await redis.del(keys.consent(sessionId), keys.channel(sessionId));
    },
  };
}
