import { messages, type Locale } from '../i18n/index.js';
export const wmo = (code: number, locale: Locale, isDay: number | null = null) => {
  const copy = messages(locale).weather;
  if (code === 0) return `${isDay === 0 ? '🌙' : '☀️'} ${copy.clear}`;
  if (code === 1 || code === 2) return `${isDay === 0 ? '☁️' : '🌤️'} ${copy.partlyCloudy}`;
  if (code === 3) return `☁️ ${copy.overcast}`;
  if ([45, 48].includes(code)) return `🌫️ ${copy.fog}`;
  if ([51, 53, 55].includes(code)) return `🌦️ ${copy.drizzle}`;
  if ([56, 57, 66, 67].includes(code)) return `🌧️ ${copy.freezingRain}`;
  if ([61, 63, 65, 80, 81, 82].includes(code)) return `🌧️ ${copy.rain}`;
  if ([71, 73, 75, 77, 85, 86].includes(code)) return `🌨️ ${copy.snow}`;
  if ([95, 96, 99].includes(code)) return `⛈️ ${copy.thunderstorm}`;
  return `🌡️ ${copy.unknown}`;
};

export const weatherColor = (code: number | null) => {
  if (code !== null && code >= 95) return 0xa78bfa;
  if (code !== null && [71, 73, 75, 77, 85, 86].includes(code)) return 0x7dd3fc;
  if (code !== null && code >= 51 && code <= 82) return 0x60a5fa;
  if (code !== null && [3, 45, 48].includes(code)) return 0x2dd4bf;
  return 0x4ade80;
};
