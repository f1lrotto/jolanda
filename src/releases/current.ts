import type { Locale } from '../i18n/index.js';

// Update the ID and both translations for each deployment with user-facing changes.
// IDs are increasing UTC timestamps; an ordinary restart keeps the same ID.
export const currentRelease = {
  id: '2026-12-30T21:03:10Z',
  changes: {
    en: 'Jolanda can now draw images. Anyone can try it; the prompt and the image are public in the channel and count toward the server budget.',
    sk: 'Jolanda už vie kresliť obrázky. Skúsiť to môže každý. Popis aj obrázok vidí celý kanál a cena sa počíta do rozpočtu servera.',
  },
  usage: {
    en: `**Draw an image**
\`/jolanda image prompt:a fox reading a newspaper in a Košice café\`
FLUX 3 Klein is the default (768 tier, about $0.01 per image). For a different style, pick Meta Muse Image 2 or GPT Image 2.5 Flare (low quality) in the \`model\` field. Jolanda never switches models on her own: if one fails, pick another and try again.

**Good to know**
The cost is shown under each image. Images share the per-minute prompt limit and the monthly limit with questions. Prompts go to OpenRouter and the chosen provider without zero data retention, so leave personal details out. Jolanda needs Attach Files in the channel. The chat model setting does not change.

**Manage Server**: turn images off with \`/jolanda feature name:images enabled:false\`.`,
    sk: `**Nakresli obrázok**
\`/jolanda image prompt:líška číta noviny v košickej kaviarni\`
Predvolený je FLUX 3 Klein (úroveň 768, asi 0,01 $ za obrázok). Pre iný štýl vyber v poli \`model\` Meta Muse Image 2 alebo GPT Image 2.5 Flare (nízka kvalita). Jolanda nikdy nemení model sama: ak jeden zlyhá, vyber iný a skús znova.

**Dobré vedieť**
Cenu uvidíš pod každým obrázkom. Obrázky majú spoločný minútový limit aj mesačný rozpočet s otázkami. Popis ide OpenRouteru a zvolenému poskytovateľovi bez nulového uchovávania údajov, preto doň nepíš osobné údaje. Jolanda potrebuje v kanáli právo pripájať súbory. Nastavenie chatového modelu sa nemení.

**Spravovať server**: obrázky vypneš cez \`/jolanda feature name:images enabled:false\`.`,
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
