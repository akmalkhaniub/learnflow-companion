/**
 * Text recovery for saves and history: large-file download choice,
 * PDF text, Google Docs export text, and history records that keep the article.
 */

export const DATA_URL_SAFE_LIMIT = 1500000;
export const HISTORY_CONTENT_CHARS = 12000;
export const HISTORY_CONTENT_ITEMS = 80;

export function textToDownloadUrl(text) {
  const bytes = new TextEncoder().encode(text || '');
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return `data:application/octet-stream;base64,${btoa(binary)}`;
}

/** Data URLs fail or arrive empty once they pass Chrome's roughly 2MB limit. */
export function prefersBlobDownload(text, limit = DATA_URL_SAFE_LIMIT) {
  return textToDownloadUrl(text).length >= limit;
}

export function proseLength(value) {
  return (value || '').replace(/[`#>*_\[\]|()!-]/g, ' ').replace(/\s+/g, ' ').trim().length;
}

export function clipContent(text) {
  return (text || '').trim().slice(0, HISTORY_CONTENT_CHARS);
}

export function historyKey(urlStr) {
  try {
    const url = new URL(urlStr);
    if (url.hostname.includes('youtube.com')) {
      const videoId = url.searchParams.get('v');
      if (videoId) return `yt:${videoId}`;
    }
    return `${url.origin}${url.pathname}${url.search}`;
  } catch {
    return urlStr;
  }
}

export function isTrackableUrl(urlStr) {
  if (!urlStr || !urlStr.startsWith('http')) return false;
  try {
    const url = new URL(urlStr);
    if (url.hostname.includes('google.com') && url.pathname.startsWith('/search')) return false;
    if (url.hostname.includes('youtube.com')) {
      const isVideo = url.pathname === '/watch' && url.searchParams.has('v');
      const isShort = url.pathname.startsWith('/shorts/');
      const isPlaylist = url.pathname === '/playlist' && url.searchParams.has('list');
      return isVideo || isShort || isPlaylist;
    }
    return true;
  } catch {
    return false;
  }
}

export function canReadRemote(url) {
  if (!url) return false;
  if (/docs\.google\.com\/document\/d\//.test(url)) return true;
  return /\.pdf($|[?#])/i.test(url);
}

export function googleDocExportUrl(pageUrl) {
  const match = String(pageUrl || '').match(/docs\.google\.com\/document\/d\/([^/?#]+)/);
  if (!match) return '';
  return `https://docs.google.com/document/d/${match[1]}/export?format=txt`;
}

/**
 * Keep the formatted note when it already has the article.
 * Fill a thin note with PDF or Docs text, preserving the source header.
 */
export function mergeRemoteText(payload, extra) {
  const current = payload?.markdown || '';
  const marker = '\n\n---\n\n';
  const splitAt = current.indexOf(marker);
  const body = splitAt >= 0 ? current.slice(splitAt + marker.length) : current;
  if (proseLength(body) >= 400) return payload;
  if (proseLength(extra) <= proseLength(body) + 80) return payload;
  const header = splitAt >= 0
    ? current.slice(0, splitAt + marker.length)
    : `# ${payload.chapterTitle || payload.title || 'Page'}\n\n**Source URL:** ${payload.url || ''}\n\n---\n\n`;
  return { ...payload, markdown: `${header}${extra.trim()}\n` };
}

export function rememberVisit(history, payload) {
  const items = Array.isArray(history) ? history : [];
  if (!payload?.url || !isTrackableUrl(payload.url)) {
    return items.filter(item => isTrackableUrl(item.url));
  }
  const title = (payload.title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/i, '').trim();
  if (!title || title.toLowerCase() === 'youtube') {
    return items.filter(item => isTrackableUrl(item.url));
  }

  const key = historyKey(payload.url);
  const prior = items.find(item => historyKey(item.url) === key);
  const incoming = clipContent(payload.content);
  const kept = incoming.length >= (prior?.content || '').length ? incoming : (prior?.content || '');
  const next = items.filter(item => isTrackableUrl(item.url) && historyKey(item.url) !== key);
  const visit = {
    title,
    url: payload.url,
    siteType: payload.siteType || 'generic',
    timestamp: payload.timestamp || Date.now()
  };
  if (kept) visit.content = kept;
  next.unshift(visit);
  return next.slice(0, 1000).map((item, index) => {
    if (index < HISTORY_CONTENT_ITEMS || !item.content) return item;
    const copy = { ...item };
    delete copy.content;
    return copy;
  });
}

export async function readRemoteDocument(pageUrl, fetchImpl = fetch) {
  if (!canReadRemote(pageUrl)) return '';
  const exportUrl = googleDocExportUrl(pageUrl);
  const target = exportUrl || pageUrl;
  const response = await fetchImpl(target, { credentials: 'include', signal: AbortSignal.timeout(8000) });
  if (!response?.ok) return '';
  if (exportUrl) {
    const text = await response.text();
    if (!text || /^\s*</.test(text)) return '';
    return text.trim();
  }
  const type = response.headers?.get?.('content-type') || '';
  if (type && !type.includes('pdf') && !/\.pdf($|[?#])/i.test(pageUrl)) return '';
  return extractPdfText(await response.arrayBuffer());
}

export async function extractPdfText(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || []);
  const latin = latin1(bytes);
  const pieces = [];
  const pattern = /stream\r?\n/g;
  let marker;
  while ((marker = pattern.exec(latin))) {
    const start = marker.index + marker[0].length;
    const end = latin.indexOf('endstream', start);
    if (end < 0) break;
    const dictStart = latin.lastIndexOf('<<', marker.index);
    const dict = dictStart >= 0 ? latin.slice(dictStart, marker.index) : '';
    const lengthMatch = dict.match(/\/Length\s+(\d+)/);
    const raw = lengthMatch
      ? latin.slice(start, start + Number(lengthMatch[1]))
      : latin.slice(start, end).replace(/(\r?\n)$/, '');
    let decoded = raw;
    if (/FlateDecode/.test(dict)) {
      const inflated = await inflateZlib(latin1Bytes(raw));
      if (!inflated) continue;
      decoded = latin1(inflated);
    }
    if (!decoded.includes('Tj') && !decoded.includes('TJ')) continue;
    const text = pdfOperatorsToText(decoded).trim();
    if (text) pieces.push(text);
  }
  return pieces.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function latin1(bytes) {
  let text = '';
  for (let index = 0; index < bytes.length; index += 8192) {
    text += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return text;
}

function latin1Bytes(text) {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index) & 255;
  return bytes;
}

async function inflateZlib(bytes) {
  const attempts = [
    bytes,
    bytes.length > 6 ? bytes.subarray(2, bytes.length - 4) : null
  ];
  const formats = ['deflate', 'deflate-raw'];
  for (let attempt = 0; attempt < attempts.length; attempt++) {
    const input = attempts[attempt];
    if (!input) continue;
    try {
      const stream = new DecompressionStream(formats[attempt]);
      const output = await new Response(new Blob([input]).stream().pipeThrough(stream)).arrayBuffer();
      if (output.byteLength) return new Uint8Array(output);
    } catch { /* Try the other deflate framing. */ }
  }
  return null;
}

function pdfOperatorsToText(content) {
  let index = 0;
  const parts = [];
  const push = (text) => { if (text) parts.push(text); };
  while (index < content.length) {
    const char = content[index];
    if (char === '(') {
      const literal = readLiteral(content.slice(index));
      const after = index + literal.end;
      push(operatorText(content, after, literal.text));
      index = skipOperator(content, after);
      continue;
    }
    if (char === '<') {
      const hex = readHex(content.slice(index));
      const after = index + hex.end;
      push(operatorText(content, after, hex.text));
      index = skipOperator(content, after);
      continue;
    }
    if (char === '[') {
      const array = readTextArray(content.slice(index));
      index += array.end;
      const after = content.slice(index).match(/^\s*TJ/);
      if (after) push(array.text);
      index += after ? after[0].length : 0;
      continue;
    }
    if (content.startsWith('T*', index) || content.startsWith('Td', index) || content.startsWith('TD', index)) {
      parts.push('\n');
      index += content.startsWith('T*', index) ? 2 : 2;
      continue;
    }
    index++;
  }
  return parts.join('');
}

function operatorText(content, index, text) {
  const after = content.slice(index).match(/^\s*(Tj|')/);
  if (!after) return '';
  return after[1] === "'" ? `\n${text}` : text;
}

function skipOperator(content, index) {
  const after = content.slice(index).match(/^\s*(Tj|')/);
  return index + (after ? after[0].length : 0);
}

function readLiteral(source) {
  let cursor = 0;
  if (source[cursor] === '(') cursor++;
  let text = '';
  let depth = 1;
  while (cursor < source.length && depth > 0) {
    const char = source[cursor++];
    if (char === '\\') {
      const next = source[cursor++] || '';
      if (next === 'n') text += '\n';
      else if (next === 'r') text += '\r';
      else if (next === 't') text += '\t';
      else if (next === '(' || next === ')' || next === '\\') text += next;
      else if (next >= '0' && next <= '7') {
        let octal = next;
        for (let extra = 0; extra < 2 && source[cursor] >= '0' && source[cursor] <= '7'; extra++) octal += source[cursor++];
        text += String.fromCharCode(parseInt(octal, 8));
      } else text += next;
      continue;
    }
    if (char === '(') { depth++; text += char; continue; }
    if (char === ')') { depth--; if (depth === 0) break; text += char; continue; }
    text += char;
  }
  return { text, end: cursor };
}

function readHex(content) {
  let cursor = content[0] === '<' ? 1 : 0;
  let hex = '';
  while (cursor < content.length && content[cursor] !== '>') {
    if (!/\s/.test(content[cursor])) hex += content[cursor];
    cursor++;
  }
  if (content[cursor] === '>') cursor++;
  return { text: decodeHex(hex), end: cursor };
}

function decodeHex(hex) {
  if (/^FEFF/i.test(hex)) {
    let text = '';
    for (let index = 4; index + 3 < hex.length; index += 4) {
      text += String.fromCharCode(parseInt(hex.slice(index, index + 4), 16));
    }
    return text;
  }
  let text = '';
  for (let index = 0; index + 1 < hex.length; index += 2) {
    text += String.fromCharCode(parseInt(hex.slice(index, index + 2), 16));
  }
  return text;
}

function readTextArray(content) {
  let cursor = content[0] === '[' ? 1 : 0;
  let text = '';
  while (cursor < content.length && content[cursor] !== ']') {
    while (cursor < content.length && /\s/.test(content[cursor])) cursor++;
    if (content[cursor] === '(') {
      const literal = readLiteral(content.slice(cursor));
      text += literal.text;
      cursor += literal.end;
      continue;
    }
    if (content[cursor] === '<') {
      const hex = readHex(content.slice(cursor));
      text += hex.text;
      cursor += hex.end;
      continue;
    }
    const number = content.slice(cursor).match(/^-?\d+(\.\d+)?/);
    if (number) {
      if (Math.abs(parseFloat(number[0])) > 80) text += ' ';
      cursor += number[0].length;
      continue;
    }
    if (content[cursor] === ']') break;
    cursor++;
  }
  if (content[cursor] === ']') cursor++;
  return { text, end: cursor };
}
