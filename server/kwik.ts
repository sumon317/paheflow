function parseBase(s: string, radix: number): number | null {
  if (radix <= 0 || radix > 62) return null;
  let val = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    let digit: number;
    if (code >= 48 && code <= 57) {
      digit = code - 48;
    } else if (code >= 97 && code <= 122) {
      digit = code - 97 + 10;
    } else if (code >= 65 && code <= 90) {
      digit = code - 65 + 36;
    } else {
      return null;
    }
    if (digit >= radix) return null;
    val = val * radix + digit;
    if (!Number.isSafeInteger(val)) return null;
  }
  return val;
}

/**
 * Decodes Dean Edwards JavaScript packer:
 * eval(function(p,a,c,k,e,d){...}('payload', base, count, 'keywords'.split('|'), 0, {}))
 */
export function unpackDeanEdwards(packedJs: string): string | null {
  const re =
    /\}\s*\(\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")\s*\.split\s*\(\s*['"]\|['"]\s*\)/s;
  const match = re.exec(packedJs);
  if (!match) return null;

  const payload = match[1] ?? match[2] ?? '';
  const radix = Number.parseInt(match[3], 10);
  const count = Number.parseInt(match[4], 10);
  const keywordsRaw = match[5] ?? match[6] ?? '';
  const keywords = keywordsRaw.split('|');

  let result = '';
  let word = '';

  const flushWord = (): void => {
    if (!word) return;
    const val = parseBase(word, radix);
    if (val !== null && val < count && val < keywords.length && keywords[val]) {
      result += keywords[val];
    } else {
      result += word;
    }
    word = '';
  };

  for (let i = 0; i < payload.length; i++) {
    const ch = payload[i];
    if (ch === '\\') {
      flushWord();
      if (i + 1 < payload.length) {
        const next = payload[++i];
        if (next === '\\') result += '\\';
        else if (next === "'") result += "'";
        else if (next === '"') result += '"';
        else if (next === 'n') result += '\n';
        else if (next === 'r') result += '\r';
        else if (next === 't') result += '\t';
        else result += `\\${next}`;
      } else {
        result += '\\';
      }
    } else if (/^[A-Za-z0-9]$/.test(ch)) {
      word += ch;
    } else {
      flushWord();
      result += ch;
    }
  }
  flushWord();
  return result;
}

function findM3u8(text: string): string | null {
  const unescaped = text.replace(/\\\//g, '/');
  const match = /https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/.exec(unescaped);
  return match ? match[0] : null;
}

/**
 * Extracts the direct .m3u8 playlist URL from Kwik HTML page content.
 */
export function extractM3u8FromKwik(html: string): string | null {
  const evalRe = /eval\s*\(\s*function\s*\(/g;
  const starts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = evalRe.exec(html)) !== null) {
    starts.push(m.index);
  }

  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const end = starts[i + 1] ?? html.length;
    const slice = html.slice(start, end);
    const unpacked = unpackDeanEdwards(slice);
    if (unpacked) {
      const url = findM3u8(unpacked);
      if (url) return url;
    }
  }

  return findM3u8(html);
}
