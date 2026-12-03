import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.js';

const MAX_CODE_POINTS = 1900;

export type Notify = { alert(message: string, opts?: { mention?: boolean }): void; flush(): Promise<void> };

/** `allowed_mentions` always names who may be pinged, so an `@everyone` inside an error text pings nobody. */
export function discordPayload(message: string, mention: boolean, userId: string): { content: string; allowed_mentions: { parse: []; users?: string[] } } {
  const ping = mention && userId !== '';
  const content = Array.from(ping ? `<@${userId}> ${message}` : message).slice(0, MAX_CODE_POINTS).join('');
  return { content, allowed_mentions: ping ? { parse: [], users: [userId] } : { parse: [] } };
}

/** alert() never waits for Discord (a hanging webhook must not hold a poll); flush() is for shutdown. The URL is never logged. */
export function createNotifier(cfg: Config['discord'], log: FastifyBaseLogger, timeoutMs = 5000): Notify {
  const inFlight = new Set<Promise<void>>();
  return {
    alert(message, opts) {
      if (cfg.webhookUrl === '') {
        log.debug('discord alert skipped: no webhook configured');
        return;
      }
      const body = JSON.stringify(discordPayload(message, opts?.mention ?? false, cfg.alertUserId));
      const p = fetch(cfg.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs) })
        .then(async (res) => {
          if (!res.ok) log.error({ status: res.status }, 'discord alert rejected');
          await res.body?.cancel(); // an unread body would hold the connection
        })
        .catch((e: unknown) => log.error({ error: e instanceof Error ? e.name : 'unknown' }, 'discord alert failed'))
        .finally(() => inFlight.delete(p));
      inFlight.add(p);
    },
    async flush() {
      await Promise.all(inFlight);
    },
  };
}
