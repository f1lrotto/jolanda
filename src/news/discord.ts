import { createDiscordPublisher } from '../discord-publisher.js';
import type { Locale } from '../i18n/index.js';
import { renderNews } from './render.js';
import type { NewsPublisher } from './types.js';

export const createNewsDiscordPublisher = (
  input: Parameters<typeof createDiscordPublisher>[0] & {
    resolveLocale?: (guildId: string) => Promise<Locale>;
  },
) => {
  const publisher = createDiscordPublisher(input);
  const resolveLocale = input.resolveLocale ?? (async () => 'sk' as const);
  const publish: NewsPublisher['publish'] = async ({ content, ...call }) => {
    try {
      return await publisher.publishPayload({
        ...call,
        payload: renderNews(
          content,
          content.kind === 'edition' ? call.destination.notifyRoleId : undefined,
          await resolveLocale(call.destination.guildId),
        ),
      });
    } catch {
      return { outcome: 'rejected' };
    }
  };
  return { ...publisher, publish };
};
