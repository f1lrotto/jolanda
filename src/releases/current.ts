import type { Locale } from '../i18n/index.js';

// Update the ID and both translations for each deployment with user-facing changes.
// IDs are increasing UTC timestamps; an ordinary restart keeps the same ID.
export const currentRelease = {
  id: '2026-12-30T20:34:32Z',
  changes: {
    en: 'Anyone can now ask Jolanda to check sources, send files, remember preferences and watch for changes. Questions, replies, proposals, files and alerts are public in the channel. Only you see management receipts. Never share secrets.',
    sk: 'Jolanda teraz preverí zdroje, pošle súbor, zapamätá si tvoje voľby a sleduje zmeny. Skúsiť to môže každý. Otázky, odpovede, návrhy, súbory aj upozornenia vidí celý kanál. Potvrdenia zmien vidíš len ty. Neposielaj citlivé údaje.',
  },
  usage: {
    en: `**Try it now**
Mention the bot: \`@Jolanda Will it rain in Košice tomorrow?\` Also try Slovak news, name days or “List my reminders here”. For commands, type \`/jolanda\`, select a command and fill in the fields. Chat tools and research need a model like GLM 5.3 Flash.

**Get a file**
\`@Jolanda Send our weekend plan as an HTML page.\` Reply “Add a packing list” to revise your latest draft before it expires. PDF, Excel, CSV and ZIP work too. Jolanda needs Attach Files. Inspect code before opening.

**Check a claim**
\`/jolanda research question:Is the D1 open near Višňové? report:pdf\`
Jolanda compares two checks and shows sources and cost. Omit report for chat only.

**Save a preference**
\`/jolanda memory action:save key:city value:Košice\`
Use \`action:list\` to review or \`action:forget key:city\` to remove. Facts persist on this server and may appear in replies.

**Watch for updates**
\`/jolanda watch objective:D1 closures near Žilina mode:monitor hours:6 days:7\`
Checks every 6 hours for a week. Choose \`digest\` for summaries or \`once\` for one check. Find the ID with \`/jolanda tasks action:list\`, then use \`action:pause\`, \`resume\` or \`cancel\` with that ID.

If chat proposes a change, check it and run \`/jolanda confirm id:…\` here within 5 minutes. Direct commands apply immediately.

**Manage Server**: change shared facts with \`scope:server\`, manage features with \`/jolanda feature\`. Social is off. Tell members before using \`/jolanda social enabled:true\` here. Jolanda responds to her name and may send up to 12 recent messages to AI for an occasional reply. Use \`enabled:false\` to stop.
[Full guide](https://github.com/f1lrotto/jolanda#agent-features)`,
    sk: `**Skús to hneď**
Označ ma: \`@Jolanda Bude zajtra v Košiciach pršať?\` Skús aj správy, meniny či „Ukáž moje pripomienky v tomto kanáli“. Pri príkazoch napíš \`/jolanda\`, vyber príkaz a vyplň polia. Na nástroje a overovanie treba model ako GLM 5.3 Flash.

**Vypýtaj si súbor**
\`@Jolanda Pošli plán víkendu ako HTML stránku.\` Odpíš „Pridaj zoznam vecí“ a upravím tvoj posledný návrh, kým nevyprší. Viem poslať aj PDF, Excel, CSV a ZIP. Potrebujem právo pripájať súbory. Kód pred otvorením skontroluj.

**Over si tvrdenie**
\`/jolanda research question:Je D1 pri Višňovom otvorená? report:pdf\`
Porovnám dve zistenia, uvediem zdroje a cenu. Bez poľa report odpoviem iba v chate.

**Ulož si údaj**
\`/jolanda memory action:save key:mesto value:Košice\`
Zoznam: \`action:list\`. Vymazanie: \`action:forget key:mesto\`. Údaj zostane na serveri do vymazania a môže sa objaviť v odpovedi.

**Sleduj zmeny**
\`/jolanda watch objective:Uzávierky D1 pri Žiline mode:monitor hours:6 days:7\`
Kontrola každých 6 hodín počas týždňa. Na súhrny zvoľ \`digest\`, na jednu kontrolu \`once\`. ID nájdeš cez \`/jolanda tasks action:list\`. S týmto ID použi \`pause\`, \`resume\` alebo \`cancel\`.

Návrh z chatu skontroluj a potvrď tu do 5 minút cez \`/jolanda confirm id:…\`. Priame príkazy platia hneď.

**Spravovať server**: spoločné údaje meníš cez \`scope:server\`, funkcie cez \`/jolanda feature\`. Zapájanie do debaty je vypnuté. Pred \`/jolanda social enabled:true\` upozorni členov kanála. Reagujem na meno a občas môžem poslať AI až 12 nedávnych správ, aby som sa zapojila. Vypneš cez \`enabled:false\`.
[Podrobný návod](https://github.com/f1lrotto/jolanda/blob/main/NAVOD.md)`,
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
