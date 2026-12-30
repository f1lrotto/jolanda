import { parseDocument } from 'yaml';

export const validateYaml = (text: string) => {
  try {
    const doc = parseDocument(text);
    if (doc.errors.length || doc.warnings.length) throw new Error();
    const value = doc.toJS({ maxAliasCount: 0 });
    if (!value || typeof value !== 'object') throw new Error();
  } catch {
    throw new Error('Expected one valid YAML mapping or sequence without aliases or custom tags');
  }
};

// Deliberately limited XML 1.0: one root, simple names, quoted attributes, comments,
// CDATA and predefined entities. No DTDs, custom entities or processing instructions.
export const validateXml = (text: string) => {
  const invalid = () => {
    throw new Error('Invalid or unsupported XML');
  };
  const source = text.replace(
    /^\uFEFF?(?:<\?xml[ \t\r\n]+version=(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding=(?:"(?:UTF|utf)-8"|'(?:UTF|utf)-8'))?[ \t\r\n]*\?>)?/,
    '',
  );
  const open = /<([a-zA-Z_][\w.-]*)/y;
  const attribute = /[ \r\n\t]+([a-zA-Z_][\w.-]*)[ \r\n\t]*=[ \r\n\t]*(?:"[^"<]*"|'[^'<]*')/y;
  const end = /[ \r\n\t]*(\/?)>/y;
  const close = /<\/([a-zA-Z_][\w.-]*)[ \r\n\t]*>/y;
  const other = /<!--(?:[^-]|-(?!-))*-->|<!\[CDATA\[[\s\S]*?\]\]>|[^<]+/y;
  const stack: string[] = [];
  let root = false;
  let offset = 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = offset;
    const match = pattern.exec(source);
    if (match) offset = pattern.lastIndex;
    return match;
  };
  const checkEntities = (value: string) => {
    if (/&(?!(?:amp|lt|gt|quot|apos);)/.test(value)) invalid();
  };
  while (offset < source.length) {
    const tag = take(open);
    if (tag) {
      if ((root && !stack.length) || stack.length >= 64) invalid();
      root = true;
      const keys = new Set<string>();
      for (let attr = take(attribute); attr; attr = take(attribute)) {
        if (keys.has(attr[1]!)) invalid();
        keys.add(attr[1]!);
        checkEntities(attr[0]);
      }
      const suffix = take(end) ?? invalid();
      if (!suffix[1]) stack.push(tag[1]!);
      continue;
    }
    const closing = take(close);
    if (closing) {
      if (closing[1] !== stack.pop()) invalid();
      continue;
    }
    const data = (take(other) ?? invalid())[0];
    if (data.startsWith('<!--')) continue;
    if (!stack.length && /[^ \t\r\n]/.test(data)) invalid();
    if (!data.startsWith('<![CDATA[')) {
      if (data.includes(']]>')) invalid();
      checkEntities(data);
    }
  }
  if (!root || stack.length) invalid();
};
