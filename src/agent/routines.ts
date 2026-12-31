import { slovakCalendar } from '../briefing/calendar.js';
import { briefingDay, briefingTimeZone } from '../briefing/policy.js';
import { headlines } from '../briefing/updates.js';
import { formatLongDate, formatTime } from '../i18n/format.js';
import { messages, type Locale } from '../i18n/index.js';
import { text } from '../news/render.js';
import type { ReminderDestination, ReminderStore } from '../reminders.js';
import { localDate } from '../scheduling/slots.js';
import { routinePlaces } from './recall.js';
import { getWeather } from './sources.js';
import { commuteSummary, getTraffic } from './traffic.js';
import type { WatchEvaluation, WatchSpec } from './watches.js';

export const evaluateRoutine = async (
  d: ReminderDestination,
  spec: WatchSpec,
  facts: { key: string; value: string }[],
  locale: Locale,
  key: string | undefined,
  reminders: ReminderStore | undefined,
  signal: AbortSignal,
): Promise<WatchEvaluation> => {
  const sk = locale === 'sk';
  const empty = { memory: '', costMicrodollars: 0, content: '' };
  const resolve = routinePlaces(facts, spec.mode === 'briefing');
  const route = spec.returnHome
    ? { location: 'work', destination: 'home' }
    : { location: 'home', destination: 'work' };
  const missing = !key || resolve('home', 'traffic').error || resolve('work', 'traffic').error;
  const traffic =
    !missing && key ? await getTraffic(route, key, signal, resolve).catch(() => null) : null;
  signal.throwIfAborted();
  const verified = traffic && 'routes' in traffic ? traffic : null;
  const drive = verified
    ? `${commuteSummary(verified, locale)} · ${text(verified.source, 60)}`
    : sk
      ? 'Trasu sa nepodarilo overiť cez TomTom.'
      : 'TomTom could not verify the route.';
  if (spec.mode === 'commute') {
    if (missing)
      return {
        ...empty,
        decision: 'ask',
        content: sk
          ? 'Kontrola cesty pozastavená. Skontroluj TomTom a osobné miesta domov a práca, potom obnov úlohu cez `/jolanda tasks`.'
          : 'Commute paused. Check TomTom and your saved home and work, then resume via `/jolanda tasks`.',
      };
    if (
      spec.delayAboveMinutes !== undefined &&
      (!verified || verified.routes[0]!.trafficDelayInSeconds <= spec.delayAboveMinutes * 60)
    )
      return { ...empty, decision: 'wait' };
    return { ...empty, decision: 'notify', content: drive };
  }

  const now = new Date();
  const date = localDate(now, briefingTimeZone);
  const copy = messages(locale).briefing;
  const calendar = slovakCalendar(date, locale);
  const city = resolve('city', 'weather').value ?? resolve('home', 'weather').value;
  const [weather, news, agenda] = await Promise.all([
    city ? getWeather(city, date, signal).catch(() => null) : null,
    headlines(locale, signal),
    reminders?.listForMember({ guildId: d.guildId, userId: d.userId, now }).catch(() => null),
  ]);
  signal.throwIfAborted();
  const { to } = briefingDay(now);
  const due = agenda?.filter((r) => r.dueAt >= now && r.dueAt < to && r.status !== 'uncertain');
  const lines = [
    `**${copy.greeting(formatLongDate(locale, now, briefingTimeZone))}**`,
    calendar.names.length ? copy.namedays(calendar.names) : copy.noNameday,
    ...calendar.holidays.map((h) => copy.holiday(h)),
    weather
      ? `🌡️ ${text(weather.city, 60)} · ${weather.minC}–${weather.maxC} °C · ☔ ${weather.precipitationProbabilityPercent}% · Open-Meteo CC BY 4.0`
      : sk
        ? 'Počasie nedostupné. Skontroluj uložené mesto.'
        : 'Weather unavailable. Check your saved city.',
    `🚗 ${drive}`,
    `🔔 **${sk ? 'Pripomienky' : 'Reminders'}**`,
    ...(due
      ? due
          .slice(0, 4)
          .map((r) => `${formatTime(locale, r.dueAt, briefingTimeZone)} · ${text(r.text, 85)}`)
      : [copy.agendaUnavailable]),
    ...(due && !due.length ? [messages(locale).common.none] : []),
    ...(due && due.length > 4 ? [copy.moreAgenda(due.length - 4)] : []),
    `📰 **${sk ? 'Správy' : 'News'}**`,
  ];
  for (const line of news.split('\n')) {
    if (lines.join('\n').length + line.length >= 2000) break;
    lines.push(line);
  }
  return { ...empty, decision: 'notify', content: lines.join('\n') };
};
