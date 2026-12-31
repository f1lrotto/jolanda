import type { Locale } from '../i18n/index.js';
import { text } from '../news/render.js';
import { getTraffic } from '../agent/traffic.js';
import { searchNews } from '../agent/sources.js';

export const headlines = async (locale: Locale, signal: AbortSignal) => {
  const news = await searchNews(null, signal).catch(() => null);
  const lines = news?.matches.slice(0, 3).map(({ title, source, url }) => {
    const publisher = source === 'dennikn' ? 'Denník N' : 'Aktuality.sk';
    const link = url.length <= 170 && !/[<>\s]/.test(url) ? ` <${url}>` : '';
    return `• ${text(title, 100)} · ${publisher}${link}`;
  });
  return lines?.length
    ? lines.join('\n')
    : locale === 'sk'
      ? 'Bez čerstvých titulkov.'
      : 'No recent headlines available.';
};

export const publicUpdates = async (
  locale: Locale,
  city: string | undefined,
  key: string | undefined,
  signal: AbortSignal,
) => {
  const [news, traffic] = await Promise.all([
    headlines(locale, signal),
    city && key ? getTraffic({ location: city }, key, signal).catch(() => null) : null,
  ]);
  const lines = [`📰 **${locale === 'sk' ? 'Správy' : 'News'}**`, news];
  if (city && key) {
    const reports = traffic && 'nearby' in traffic ? traffic : null;
    const summary = reports?.nearby
      .slice(0, 4)
      .map((r) => `${text(r.event, 60)} · ${text(r.section, 80)}`)
      .join('\n');
    lines.push(
      `🚗 **${text(city, 80)}** · ${text(reports?.source ?? '©TomTom', 60)}`,
      summary ||
        (reports?.nearbyReportCount === 0
          ? locale === 'sk'
            ? 'V okolí nie sú hlásené udalosti.'
            : 'No incidents reported nearby.'
          : locale === 'sk'
            ? 'Doprava nedostupná.'
            : 'Traffic unavailable.'),
    );
  }
  return lines.join('\n');
};
