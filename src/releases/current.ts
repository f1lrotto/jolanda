import type { Locale } from '../i18n/index.js';

// Update the ID and both translations for each deployment with user-facing changes.
// IDs are increasing UTC timestamps; an ordinary restart keeps the same ID.
export const currentRelease = {
  id: '2026-12-31T16:42:50Z',
  changes: {
    en: 'Jolanda can search OpenStreetMap by place name and features beyond the original four categories. Slovak transit searches now recognize common inflected names and retry a temporary outage once.',
    sk: 'Jolanda hľadá v OpenStreetMap podľa názvu aj vlastností miest bez pôvodného obmedzenia na štyri kategórie. Pri spojoch rozpozná aj bežné skloňované názvy a pri dočasnom výpadku skúsi vyhľadávanie ešte raz.',
  },
  usage: {
    en: `**Maps:** \`@Jolanda What shops are in Lamač?\` or \`@Jolanda Find wheelchair-accessible cafés in Trnava.\` Add the country outside Slovakia or a radius of 100–3,000 m from the centre. Without a radius Jolanda looks within the town or district up to 10 km from its centre. If the boundary is unclear, she checks the nearest 3 km, possibly including neighbours. Results are a sample, cached for 15 minutes. Check opening hours with the venue.

**Slovak transport:** \`@Jolanda When is the next direct train from Trenčín to Trnava? Is it delayed?\` Give exact stop names if asked. No prediction means the delay is unknown. Noncommercial use only, 20 lookups per hour across Jolanda, including retries.

Any member can ask with tools and web enabled. Replies are public in the channel. Use only public places: Open-Meteo, Overpass or Transitous receive search terms. No extra account. Each request runs once, uses the usual AI budget and creates no watch.

<https://transitous.org/sources/> · © OpenStreetMap contributors <https://www.openstreetmap.org/copyright> · Open-Meteo / GeoNames (CC BY 4.0)`,
    sk: `**Mapy:** \`@Jolanda Aké obchody sú v Lamači?\` alebo \`@Jolanda Nájdi bezbariérové kaviarne v Trnave.\` V zahraničí pridaj krajinu. Môžeš zadať okruh 100 až 3 000 m od centra. Inak Jolanda hľadá v hraniciach obce alebo mestskej časti do 10 km od centra. Pri nejasnej hranici hľadá do 3 km aj v susedných častiach. Výsledky sú výber, ktorý si pamätá 15 minút. Otváracie hodiny si over v prevádzke.

**Spoje na Slovensku:** \`@Jolanda Kedy ide najbližší priamy vlak z Trenčína do Trnavy? Mešká?\` Pri nejasnom názve doplň presnú zastávku. Bez aktuálneho odhadu je meškanie neznáme. Len na nekomerčné použitie, spolu 20 vyhľadaní za hodinu vrátane opakovaných pokusov.

Pýtať sa môže každý člen so zapnutými nástrojmi a webom. Odpoveď je verejná v kanáli. Uvádzaj iba verejné miesta, hľadané údaje dostane Open-Meteo, Overpass alebo Transitous. Netreba ďalší účet. Otázka využíva bežný rozpočet na AI a nezapne sledovanie.

<https://transitous.org/sources/> · © prispievatelia OpenStreetMap <https://www.openstreetmap.org/copyright> · Open-Meteo / GeoNames (CC BY 4.0)`,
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
