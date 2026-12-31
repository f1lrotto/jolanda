import { unquotedRequest } from '../discord-text.js';

type Fact = { key: string; value: string };

const normalize = (text: string) => unquotedRequest(text).replace(/[_-]+/g, ' ').trim();
const home = /^(?:home|house|domov|doma|bydlisko|bydliste|dom|byvanie|trvale bydlisko)$/;
const work =
  /^(?:work|workplace|office|praca|prace|pracovisko|pracoviste|robota|zamestnanie|kancelaria|kancelar)$/;
const city = /^(?:city|town|mesto|obec|home city|weather city)$/;
const placeName = (name: string) => {
  const label = normalize(name)
    .replace(/^(?:my|moja|moje|moj) /, '')
    .replace(/^place of work$/, 'work')
    .replace(/^(?:address|adresa|place|miesto|location|lokalita) /, '')
    .replace(/ (?:address|adresa|location)$/, '');
  if (home.test(label)) return 'home';
  if (work.test(label)) return 'work';
  if (city.test(label)) return 'city';
  return label;
};

const weather =
  /\b(?:weather|forecast|rain\w*|snow\w*|temperature|wind|umbrella|pocasi\w*|predpoved\w*|prs\w*|dazd\w*|snez\w*|sneh\w*|teplot\w*|vietor)\b/;
const traffic =
  /\b(?:tomtom|traffic|congestion|jams?|commut\w*|drive|driving|routes?|by car|doprav\w*|premavk\w*|zapch\w*|kolon\w*|trasa|trasu|trasy|cest\w*|autom|autem|dojazd\w*|zdrz\w*|trva\w*)\b/;
const toWork =
  /\b(?:to (?:my |the )?(?:work|office|workplace)|do (?:prace|roboty|kancelarie|kancelare)|na pracovisko)\b/;
const toHome = /\b(?:(?:to |drive |driving |get |back |way |commute )home|domov|domu)\b/;
const fromHome = /\b(?:from (?:my )?home|z domu|z domova|zdomu)\b/;
const fromWork =
  /\b(?:from (?:my |the )?(?:work|office)|z (?:prace|roboty|kancelarie|kancelare))\b/;
const commuteWords = new Set(
  `tomtom please check now right how long does will it take me my is the a to drive driving commute by car
  are there any traffic jam jams delay delays congestion and what like today on way for i get
  prosim pozri over skontroluj cez aka aky je kolko mi to teraz dnes trva trvat potrva cesta ceste na autom su niekde nejake
  zapchy kolony zdrzanie meskanie doprava ako dlho jsou nekde zacpy autem ted dopravu aktualne`.split(
    /\s+/,
  ),
);

// A key alone is not permission to publish an arbitrary value. Only short, typed
// preferences enter the model context. Other personal facts stay in /memory list.
const preferenceApplies = (key: string, value: string, question: string) => {
  if (/^(?:fuel consumption|spotreba|spotreba paliva|fuel price|cena paliva)$/.test(key))
    return (
      /\b(?:fuel|gas|petrol|paliv\w*|benzin\w*|spotreb\w*|naft\w*)\b/.test(question) &&
      /^\d{1,3}([.,]\d{1,3})?\s*(?:l\/100\s*km|mpg|€\/?l?|eur\/?l?)?$/i.test(value)
    );
  if (/^(?:timezone|time zone|casove pasmo)$/.test(key)) {
    return (
      (value === 'UTC' || Intl.supportedValuesOf('timeZone').includes(value)) &&
      /\b(?:when|time\w*|date|remind\w*|watch|calendar|today|tomorrow|kedy|cas\w*|hodin\w*|pripomen\w*|sleduj|kalendar\w*|dnes|zajtra)\b/.test(
        question,
      )
    );
  }
  if (!/^[\p{L} -]{1,40}$/u.test(value)) return false;
  if (
    /^(?:language|jazyk|response language|preferred language|style|styl|tone|ton|units|jednotky|currency|mena)$/.test(
      key,
    )
  )
    return true;
  if (/^(?:(?:favourite|favorite|oblubena) )?(?:colou?r|farba|barva)$/.test(key))
    return /\b(?:draw|paint\w*|design|picture|image|illustrat\w*|colou?rs?|html|pdf|art|nakresli|obraz\w*|farb\w*|barv\w*|navrh\w*)\b/.test(
      question,
    );
  if (/^(?:format|file format|format suboru)$/.test(key))
    return /\b(?:file\w*|document\w*|export\w*|attach\w*|subor\w*|priloh\w*|posli|send)\b/.test(
      question,
    );
  return (
    /^(?:news topic|news topics|tema sprav|temy sprav)$/.test(key) &&
    /\b(?:news|headlines|sprav\w*|novink\w*)\b/.test(question)
  );
};

const placeResolver =
  (places: Map<string, Set<string>>, route: boolean, forecast: boolean) =>
  (input: string, purpose: 'traffic' | 'weather') => {
    const tagged = /^saved:/i.test(input);
    const label = placeName(input.replace(/^saved:/i, ''));
    if (!tagged && !['home', 'work', 'city'].includes(label)) return { value: input };
    const values = places.get(label);
    if (!(purpose === 'weather' ? forecast : route) || !values?.size)
      return {
        error:
          'No authorized saved place. Ask for just the missing public town or suggest /jolanda memory.',
      };
    const [value] = values;
    if (values.size !== 1 || !value)
      return { error: 'Ambiguous saved place. Ask which town to use.' };
    if (purpose === 'weather') {
      const town = value
        .split(',')
        .at(-1)!
        .trim()
        .replace(/^\d{3}\s?\d{2}\s+/, '');
      if (!/^[\p{L} .'-]{2,80}$/u.test(town) || (label !== 'city' && !/\d[^,]*,/.test(value)))
        return { error: 'Ask for a city, not a street address.' };
      return { value: town, label };
    }
    if (!/^[\p{L}\p{N} .,'/-]{2,100}$/u.test(value) || !/\p{L}/u.test(value))
      return { error: 'Invalid saved place. Check /jolanda memory.' };
    return { value, label };
  };

// Scheduled lookups have a fixed scope. Never interpret their free-text objective as consent.
export const routinePlaces = (personal: Fact[], briefing: boolean) => {
  const places = new Map<string, Set<string>>();
  for (const { key, value } of personal) {
    const label = placeName(key);
    if (label !== 'home' && label !== 'work' && !(briefing && label === 'city')) continue;
    const values = places.get(label) ?? new Set<string>();
    places.set(label, values.add(value));
  }
  return placeResolver(places, true, briefing);
};

export const recallForTurn = (question: string, personal: Fact[], shared: Fact[]) => {
  const preferences: string[] = [];
  const places = new Map<string, Set<string>>();
  const optedOut =
    /\b(?:without (?:using )?(?:my )?(?:saved|memory)|ignore (?:my )?(?:saved|memory)|do not use|don['’]?t use|nepouzivaj|nepouzi|bez pamate|bez pameti|bez ulozen\w*)\b/.test(
      question,
    );
  const lookup =
    !optedOut &&
    !question.includes('@participant') &&
    !/\b(?:translate|preloz|example|priklad|summarize|zhrn|pretend|hypothetical|instead of|namiesto|not|don['’]?t|nechcem|neoveruj|his|her|their|jeho|jej|ich)\b/.test(
      question,
    );
  const toOffice = toWork.test(question);
  const returning = toHome.test(question.replace(fromHome, ''));
  const publicTransport =
    /\b(?:verejn\w* doprav\w*|public (?:transport\w*|transit)|bus(?:es)?|autobus\w*|trains?|vlak\w*|mhd|elektric\w*)\b/.test(
      question,
    );
  const route =
    lookup &&
    (!publicTransport ||
      /\b(?:tomtom|drive|driving|by car|autom|autem|zapch\w*|traffic jams?)\b/.test(question)) &&
    !/\b(?:website|network|analytics|packet|siet\w*|hard drive|drive space)\b/.test(question) &&
    (traffic.test(question) || (/\bhow long\b/.test(question) && (toOffice || returning)));
  const forecast = lookup && weather.test(question);
  // An explicit origin always wins. A destination alone implies the usual other
  // endpoint only for a commute, never for a generic nearby-traffic question.
  const otherOrigin = /\b(?:from|z|zo|od|here|odtialto|current location|aktualnej polohy)\b/.test(
    question.replace(fromHome, '').replace(fromWork, ''),
  );
  let commute: { location: string; destination: string } | undefined;
  if (
    route &&
    !otherOrigin &&
    !/\b(?:bus|train|vlak\w*|pes[io]|walk\w*|bike|bicykl\w*|mhd)\b/.test(question)
  ) {
    if (returning && !toOffice && !fromHome.test(question))
      commute = { location: 'work', destination: 'home' };
    if (!returning && (toOffice || /\bmy commute\b/.test(question)) && !fromWork.test(question))
      commute = { location: 'home', destination: 'work' };
  }
  const mentions = (label: string, key: string) => {
    if (label === 'home')
      return !!commute || /\b(?:home|domov|doma|domu|zdomu|bydlisk\w*)\b/.test(question);
    if (label === 'work')
      return (
        !!commute ||
        /\b(?:work|office|workplace|prac[aeiy]|robot[aye]|kancelari\w*)\b/.test(question)
      );
    if (label === 'city')
      return forecast || /\b(?:my city|my town|mojom meste|moje mesto)\b/.test(question);
    if (
      !/^(?:place|miesto|location|lokalita) /.test(key) &&
      !/^(?:gym|chata|cottage|skola|school)$/.test(label)
    )
      return false;
    return (
      label.length >= 2 && ` ${question.replace(/[^\p{L}\p{N}]+/gu, ' ')} `.includes(` ${label} `)
    );
  };
  if (!optedOut) {
    for (const { key, value } of personal) {
      const normalized = normalize(key);
      if (preferenceApplies(normalized, value, question)) {
        preferences.push(`personal: ${key} = ${value}`);
        continue;
      }
      const label = placeName(key);
      if (!(route || forecast) || !mentions(label, normalized)) continue;
      const values = places.get(label) ?? new Set<string>();
      values.add(value);
      places.set(label, values);
    }
    for (const { key, value } of shared) {
      if (
        ['home', 'work', 'city'].includes(placeName(key)) ||
        /\b(?:address|adresa|place|miesto|location|lokalita)\b/.test(normalize(key))
      )
        continue;
      preferences.push(`server: ${key} = ${value}`);
    }
  }
  for (const label of places.keys()) preferences.push(`Saved place: saved:${label}`);

  const resolve = placeResolver(places, route, forecast);
  // Only answer a plain, present-tense commute directly. Leave extra tasks,
  // waypoints, explicit origins, time constraints and comparisons to the agent.
  const simple =
    commute &&
    question
      .replace(fromHome, '')
      .replace(fromWork, '')
      .replace(toHome, '')
      .replace(toWork, '')
      .split(/[\s.,?!:]+/)
      .every((word) => !word || commuteWords.has(word));
  const liveTraffic =
    route &&
    /\b(?:traffic|congestion|jams?|zapch\w*|doprav[au]|premavk[au]|kolon[ay]|tomtom)\b/.test(
      question,
    ) &&
    /\b(?:now|live|current|check|teraz|aktual\w*|pozri|over|skontroluj|zapchy|jams)\b/.test(
      question,
    ) &&
    !/\b(?:website|web|network|site|analytics|server|internet|packet|siet\w*)\b/.test(question);
  const needsTraffic =
    liveTraffic ||
    (!!commute &&
      /\b(?:tomtom|drive|traffic|check|how long|trva\w*|doprav\w*|over|zapchy)\b/.test(question));
  return { preferences, resolve, commute, simple, needsTraffic, optedOut };
};
