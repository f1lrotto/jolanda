import type { Locale } from '../i18n/index.js';

// Update the ID and both translations for each deployment with user-facing changes.
// IDs are increasing UTC timestamps; an ordinary restart keeps the same ID.
export const currentRelease = {
  id: '2026-12-31T16:21:15Z',
  changes: {
    en: 'Jolanda can check your commute on a schedule, alert you only above a delay limit and send a private morning briefing. Server briefings now include headlines and local traffic.',
    sk: 'Jolanda vie pravidelne overiť cestu do práce, upozorniť ťa pri väčšom zdržaní a poslať ti súkromný ranný prehľad. Do spoločného prehľadu pribudli titulky a doprava.',
  },
  usage: {
    en: `**Set up once, any member.** Save personal places privately, replacing the examples:
\`/jolanda memory action:save key:home value:Trnava\`
Repeat for \`key:work value:Bratislava\` and \`key:city value:Trnava\`. Skip existing places. TomTom receives route endpoints, Open-Meteo receives the town. Memory stays in plaintext until removed.

**Public in this channel:** \`/jolanda watch mode:commute time:07:30 weekdays:true delay:10\`
Mon–Fri, including holidays, only if verified delay exceeds 10 min. Omit delay for every result, omit weekdays for weekends too. Add \`return:true\` for work → home. Times can hint at locations; addresses stay out of the message.

**Only by DM:** \`/jolanda watch mode:briefing time:07:30\`
Allow DMs. Get weather, commute, news, Slovak name days, holidays and your remaining reminders today on this server. No public fallback.

Both run without AI at Bratislava time for 30 days (\`days:1\` to \`days:90\`). Leave objective blank. Enable memory, tools and watches. Use \`/jolanda tasks action:list\` here, then pause, resume or cancel by ID. Confirm chat proposals within five minutes.

**Manage Server:** \`/jolanda briefing feed channel:#morning\`, then \`/jolanda briefing city action:add name:Bratislava\` and \`/jolanda briefing time hour:7\`. Public, first Slovak city for traffic, only that channel’s reminders, no personal memory.

**Public chat:** Try \`@Jolanda Find pharmacies in Trnava\`, weekly Slovak fuel averages, active companies by IČO, EUR to USD, Eurostat, direct flight routes, DeepWiki or Parallel Search. Use public terms only. Free sources have limits; chat still uses the AI budget.`,
    sk: `**Nastavenie pre každého člena.** Osobné miesta ulož súkromne, príklady nahraď vlastnými:
\`/jolanda memory action:save key:domov value:Trnava\`
Zopakuj pre \`key:práca value:Bratislava\` a \`key:mesto value:Trnava\`. Uložené miesta preskoč. TomTom dostane miesta trasy, Open-Meteo mesto. Pamäť ostáva čitateľná do zmazania.

**Verejne v tomto kanáli:** \`/jolanda watch mode:commute time:07:30 weekdays:true delay:10\`
Po–Pi aj cez sviatky, iba pri overenom zdržaní nad 10 minút. Bez delay príde každé hlásenie, bez weekdays aj cez víkend. Na cestu domov pridaj \`return:true\`. V správe nebudú adresy, no čas cesty môže napovedať polohu.

**Iba do DM:** \`/jolanda watch mode:briefing time:07:30\`
Povoľ súkromné správy. Dostaneš počasie, cestu do práce, správy, meniny, sviatky a svoje zostávajúce dnešné pripomienky zo servera. Ak DM zlyhá, nič nezverejním.

Obe úlohy bežia bez AI v bratislavskom čase 30 dní (\`days:1\` až \`days:90\`). Vynechaj objective. Treba zapnuté memory, tools a watches. Cez \`/jolanda tasks action:list\` tu nájdeš ID pre pause, resume alebo cancel. Návrh z chatu potvrď do piatich minút.

**Správca servera:** \`/jolanda briefing feed channel:#rano\`, potom \`/jolanda briefing city action:add name:Bratislava\` a \`/jolanda briefing time hour:7\`. Verejne, doprava pri prvom slovenskom meste, len pripomienky z cieľového kanála, bez osobnej pamäte.

**Verejný chat:** Skús \`@Jolanda Nájdi lekárne v Trnave\`, týždenné priemery cien palív na Slovensku, aktívne firmy podľa IČO, kurz EUR/USD, Eurostat, priame lety, DeepWiki či Parallel Search. Zadaj len verejné údaje. Bezplatné zdroje majú limity, chat využíva rozpočet na AI.`,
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
