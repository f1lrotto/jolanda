import type { RESTPostAPIChannelMessageJSONBody } from 'discord.js';
import { messages, type Locale } from '../i18n/index.js';
import { formatLongDate, formatTime, formatDuration } from '../i18n/format.js';
import { text } from '../news/render.js';
import { localDate } from '../scheduling/slots.js';
import type { Reminder } from '../reminders.js';
import { slovakCalendar } from './calendar.js';
import { briefingTimeZone } from './policy.js';
import type { BriefingCity } from './types.js';
import type { Weather } from './weather.js';
import { weatherColor, wmo } from './wmo.js';

export type BriefingContent = {
  now: Date;
  locale: Locale;
  cities: { city: BriefingCity; weather: Weather | null }[];
  agenda: Reminder[];
  agendaUnavailable?: boolean;
};
export const renderBriefing = ({
  now,
  locale,
  cities,
  agenda,
  agendaUnavailable,
}: BriefingContent) => {
  const copy = messages(locale).briefing;
  const calendar = slovakCalendar(localDate(now, briefingTimeZone), locale);
  const number = (value: number | null, decimals = 0) =>
    value === null ? '—' : String(Number(value.toFixed(decimals)));
  const embeds = cities.slice(0, 5).map(({ city, weather }) => {
    const name = text(`${city.name} (${city.countryCode})`, 100);
    const color = weatherColor(weather?.code ?? null);
    if (!weather) return { color, description: copy.weatherUnavailable(name) };
    const sun = `${weather.sunrise?.slice(11) ?? '—'} → ${weather.sunset?.slice(11) ?? '—'}`;
    const summary = [
      `**${name}** · **${Math.round(weather.min)}–${Math.round(weather.max)}°C** · ${wmo(weather.code, locale)}`,
      `☀️ ${sun} · ${copy.daylight({ duration: formatDuration(locale, weather.daylight), delta: formatDuration(locale, Math.abs(weather.daylightDelta)), shorter: weather.daylightDelta < 0 })}`,
    ].join('\n');
    const hours = weather.hourly.map((hour) => {
      const icon = hour.code === null ? '🌡️' : wmo(hour.code, locale, hour.isDay).split(' ')[0];
      return [
        `**${hour.time} · ${icon} ${number(hour.temperature)}°C · ${copy.feels(`${number(hour.feels)}°C`)}**`,
        copy.hourlyDetails({
          probability: number(hour.probability),
          rain: number(hour.rain, 1),
          wind: number(hour.wind),
          gusts: number(hour.gusts),
          uv: number(hour.uv, 1),
        }),
      ].join('\n');
    });
    if (!hours.length)
      hours.push(
        `${copy.rain({ millimetres: weather.rain, probability: weather.probability })} · ${copy.wind({ speed: weather.wind, gusts: weather.gusts })} · ${copy.uv(weather.uv)}`,
      );
    return { color, description: [summary, ...hours].join('\n\n') };
  });
  const sections: string[] = [];
  sections.push(`🎉 ${calendar.names.length ? copy.namedays(calendar.names) : copy.noNameday}`);
  for (const holiday of calendar.holidays) sections.push(`🇸🇰 ${copy.holiday(holiday)}`);
  if (agenda.length)
    sections.push(
      `🔔 ${copy.agenda(agenda.slice(0, 5).map((reminder) => ({ id: reminder.id, dueAt: formatTime(locale, reminder.dueAt, briefingTimeZone), text: text(reminder.text, 100) })))}`,
    );
  if (agenda.length > 5) sections.push(copy.moreAgenda(agenda.length - 5));
  if (agendaUnavailable) sections.push(copy.agendaUnavailable);
  if (!embeds.length) embeds.push({ color: weatherColor(null), description: '' });
  const last = embeds[embeds.length - 1]!;
  last.description = [last.description, ...sections].filter(Boolean).join('\n\n');
  return {
    embeds: embeds.map((embed, index) => ({
      ...embed,
      ...(index === 0
        ? { title: `☀️ ${copy.greeting(formatLongDate(locale, now, briefingTimeZone))}` }
        : {}),
      ...(index === embeds.length - 1 ? { footer: { text: 'Open-Meteo · CC BY 4.0' } } : {}),
    })),
    allowed_mentions: { parse: [] },
  } satisfies RESTPostAPIChannelMessageJSONBody;
};
