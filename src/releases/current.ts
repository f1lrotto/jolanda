import type { Locale } from '../i18n/index.js';

// Update the ID and both translations for each deployment with user-facing changes.
// IDs are increasing UTC timestamps; an ordinary restart keeps the same ID.
export const currentRelease = {
  id: '2026-12-30T21:20:44Z',
  changes: {
    en: 'Jolanda can now check live traffic in Slovakia using TomTom. Anyone can ask in chat.',
    sk: 'Jolanda už vie cez TomTom zistiť aktuálnu dopravnú situáciu na Slovensku. Opýtať sa môže každý.',
  },
  usage: {
    en: `**Mention Jolanda and try one of these**
• \`@Jolanda Compare driving times from Trnava to Bratislava right now.\` Get up to three routes with arrival times and delays. Some routes cross borders.
• \`@Jolanda Any incidents on the D1 near Bratislava?\` Give a town as well as the road number.
• \`@Jolanda How fast is traffic moving on Bajkalská in Bratislava?\` The speed covers one nearby segment, not the whole street.

Each question checks once. No reports does not guarantee a clear road. The channel sees your question and answer. TomTom receives place names and coordinates, so avoid private addresses.

**If you don't see a TomTom source**, try \`/jolanda ask\` with **model** set to **GLM 5.3 Flash** for that question. Members with **Manage Server** can enable chat tools server-wide with \`/jolanda feature name:tools enabled:true\`.`,
    sk: `**Označ Jolandu a skús sa opýtať**
• \`@Jolanda Koľko teraz trvá cesta autom z Trnavy do Bratislavy? Porovnaj trasy.\` Dostaneš až tri trasy s odhadom príjazdu a zdržania. Niektoré môžu viesť cez zahraničie.
• \`@Jolanda Čo hlásia na D1 pri Bratislave?\` K číslu cesty pridaj aj mesto.
• \`@Jolanda Akou rýchlosťou sa jazdí na Bajkalskej v Bratislave?\` Rýchlosť platí len pre najbližší úsek, nie pre celú ulicu.

Jolanda skontroluje dopravu raz pri každej otázke. Aj cesta bez hlásení môže byť upchatá. Otázku aj odpoveď vidí celý kanál. TomTom dostane názvy miest a súradnice, preto nepíš súkromné adresy.

**Ak medzi zdrojmi nevidíš TomTom**, skús \`/jolanda ask\` a v poli **model** vyber pre túto otázku **GLM 5.3 Flash**. Kto má právo **Spravovať server**, môže nástroje pre celý server zapnúť cez \`/jolanda feature name:tools enabled:true\`.`,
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
