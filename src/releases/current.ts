import type { Locale } from '../i18n/index.js';

// Update the ID and both translations for each deployment with user-facing changes.
// IDs are increasing UTC timestamps; an ordinary restart keeps the same ID.
export const currentRelease = {
  id: '2026-12-29T19:32:13Z',
  changes: {
    en: 'When Instagram limits a Reel to certain audiences, Jolanda now says she could not access it without a login. Until now she said she could not download it right now, as if trying again might help.',
    sk: 'Keď Instagram obmedzí Reel len pre určité publikum, Jolanda už napíše, že sa jej ho nepodarilo otvoriť bez prihlásenia. Doteraz písala, že sa jej ho teraz nepodarilo stiahnuť, akoby mohlo pomôcť skúsiť to znova.',
  },
  usage: {
    en: 'Send an Instagram link in a channel where media reposting is on; no command is needed. Anyone who can send messages there can do this, and the reply is public to channel members. Jolanda does not use an Instagram account, so she still cannot repost restricted or private Reels. Open those directly in Instagram.',
    sk: 'Pošli odkaz z Instagramu do kanála, kde je zapnuté zverejňovanie médií; príkaz nie je potrebný. Môže to urobiť každý, kto môže v kanáli písať, a odpoveď je verejná pre členov kanála. Jolanda nepoužíva účet na Instagrame, preto obmedzené ani súkromné Reels stále zverejniť nevie. Otvor si ich priamo v Instagrame.',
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
