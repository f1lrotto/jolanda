import type { Locale } from '../i18n/index.js';

// Update the ID and both translations for each deployment with user-facing changes.
// IDs are increasing UTC timestamps; an ordinary restart keeps the same ID.
export const currentRelease = {
  id: '2026-12-31T16:32:18Z',
  changes: {
    en: 'Jolanda can now find Slovak train, bus and tram connections through Transitous, including delay estimates where available.',
    sk: 'Jolanda už cez Transitous vyhľadá vlakové, autobusové a električkové spoje na Slovensku. Ak má údaje o meškaní, pridá aj tie.',
  },
  usage: {
    en: `**Ask in chat:** \`@Jolanda When is the next direct train from Trenčín to Trnava? Is it delayed?\`
For a later trip, include the date and departure time, for example \`@Jolanda Find a bus from Bratislava Hlavná stanica to Bratislava AS tomorrow after 08:00.\`

Any member can ask when tools and web access are enabled. The reply is public in this channel. Use public town or stop names only. Transitous receives them. This is a one-time lookup, not a watch. No account or ticket purchase is needed. Chat uses the usual AI budget.

**Limits:** Bratislava local time, next 30 days, at most one transfer. Coverage varies. A timetable without a live estimate does not confirm the service is on time. Check with the operator before travelling. Noncommercial use only, 20 lookups per hour shared across Jolanda.

<https://transitous.org/sources/> · © OpenStreetMap contributors <https://www.openstreetmap.org/copyright>`,
    sk: `**Opýtaj sa v chate:** \`@Jolanda Kedy ide najbližší priamy vlak z Trenčína do Trnavy? Mešká?\`
Ak cestuješ neskôr, pridaj dátum a čas odchodu, napríklad \`@Jolanda Nájdi mi zajtra po 08:00 autobus z hlavnej stanice na autobusovú stanicu v Bratislave.\`

Pýtať sa môže každý člen, ak sú zapnuté nástroje a prístup na web. Odpoveď je verejná v tomto kanáli. Jolanda pošle názvy miest alebo zastávok službe Transitous, preto uvádzaj len verejné údaje. Spoj vyhľadá raz, ďalej ho nesleduje. Netreba účet ani lístok. Chat využíva bežný rozpočet na AI.

**Limity:** Bratislavský čas, najbližších 30 dní, najviac jeden prestup. Nie všetky spoje majú aktuálne údaje. Samotný cestovný poriadok nepotvrdzuje, že spoj ide načas. Pred cestou si ho over u dopravcu. Len na nekomerčné použitie, spolu 20 vyhľadaní za hodinu pre celú Jolandu.

<https://transitous.org/sources/> · © prispievatelia OpenStreetMap <https://www.openstreetmap.org/copyright>`,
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
