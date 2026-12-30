import type { Locale } from '../i18n/index.js';

// Update the ID and both translations for each deployment with user-facing changes.
// IDs are increasing UTC timestamps; an ordinary restart keeps the same ID.
export const currentRelease = {
  id: '2026-12-30T21:26:31Z',
  changes: {
    en: '/jolanda image now uses Meta Muse Image 2 by default.',
    sk: '/jolanda image teraz predvolene používa Meta Muse Image 2.',
  },
  usage: {
    en: `**Draw an image**
\`/jolanda image prompt:a fox reading a newspaper in a Košice café\`
Without a \`model\` choice, Jolanda uses Meta Muse Image 2 (about $0.01 per image). FLUX 3 Klein (768 tier) and GPT Image 2.5 Flare (low quality) are still available in the \`model\` field. Jolanda never switches models on her own: if one fails, pick another and try again.

Anyone can use it. The prompt, image and cost are public in the channel and count toward the server budget. Prompts go to OpenRouter and Meta without zero data retention, so leave personal details out. **Manage Server** can turn images off with \`/jolanda feature name:images enabled:false\`.`,
    sk: `**Nakresli obrázok**
\`/jolanda image prompt:líška číta noviny v košickej kaviarni\`
Bez voľby v poli \`model\` použije Jolanda Meta Muse Image 2 (asi 0,01 $ za obrázok). FLUX 3 Klein (úroveň 768) a GPT Image 2.5 Flare (nízka kvalita) ostávajú v poli \`model\`. Jolanda nikdy nemení model sama: ak jeden zlyhá, vyber iný a skús znova.

Skúsiť to môže každý. Popis, obrázok aj cenu vidí celý kanál a cena sa počíta do rozpočtu servera. Popis ide OpenRouteru a Mete bez nulového uchovávania údajov, preto doň nepíš osobné údaje. Kto má právo **Spravovať server**, vypne obrázky cez \`/jolanda feature name:images enabled:false\`.`,
  },
};

export const renderRelease = (locale: Locale) =>
  [
    locale === 'en' ? '**Jolanda updated**' : '**Jolanda má nové funkcie**',
    currentRelease.changes[locale],
    currentRelease.usage[locale],
    locale === 'en'
      ? 'If you do not see the changes or new commands, restart Discord.'
      : 'Ak nevidíte zmeny alebo nové príkazy, reštartujte Discord.',
  ].join('\n\n');
