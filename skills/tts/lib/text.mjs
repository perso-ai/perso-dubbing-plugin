// Text intake for the TTS worker: pull readable text out of a file (subtitle timing stripped, light
// Markdown cleanup) and cut it into sentences that fit the server's per-sentence limit.
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';

// Server rule: one sentence holds at most 1000 characters, counting spaces, line breaks and mood tags.
export const MAX_SENTENCE_CHARS = 1000;

// The server counts NFC text with an emoji as one character. Counting code points is never lower than
// that, so a piece that passes here also passes on the server.
export const charCount = (s) => [...String(s ?? '').normalize('NFC')].length;

const SUBTITLE_EXT = new Set(['.srt', '.vtt']);
const MARKDOWN_EXT = new Set(['.md', '.markdown']);
const HTML_EXT = new Set(['.html', '.htm', '.xhtml']);
// Text, but data or markup whose readable part only the agent can pick (keys, columns, code) — never
// read aloud as is.
const STRUCTURED_EXT = new Set(['.json', '.jsonl', '.csv', '.tsv', '.xml', '.yaml', '.yml', '.toml', '.rtf', '.ipynb', '.tex']);

export class UnsupportedTextFileError extends Error {
  constructor(ext) {
    super(`Cannot read text from this ${ext || 'extension-less'} file directly.`);
    this.name = 'UnsupportedTextFileError';
    this.ext = ext;
  }
}

// SRT / WebVTT → the spoken text only: no cue numbers, timestamps, headers, notes, styling tags.
// Each cue becomes one line, so a cue break still counts as a sentence boundary downstream.
export function subtitleToText(raw) {
  const lines = [];
  const blocks = String(raw).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n\s*\n/);
  for (const block of blocks) {
    const rows = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!rows.length) continue;
    if (/^WEBVTT\b/.test(rows[0]) || /^(NOTE|STYLE|REGION)\b/.test(rows[0])) continue;
    const at = rows.findIndex((l) => l.includes('-->'));
    if (at < 0) continue; // not a cue
    const text = rows.slice(at + 1)
      .map((l) => l.replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim())
      .filter(Boolean)
      .join(' ');
    if (text) lines.push(text);
  }
  return lines.join('\n');
}

// Markdown → plain prose. Only what would otherwise be read aloud as symbols is removed.
export function markdownToText(raw) {
  return String(raw)
    .replace(/```[\s\S]*?```/g, '') // fenced code is not narration
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links keep their label
    .replace(/^\s{0,3}#{1,6}\s+/gm, '') // headings
    .replace(/^\s{0,3}>\s?/gm, '') // quotes
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '') // list markers
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '') // rules
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1');
}

// Bytes → text when the file is plain text, else null. Decided by content, not extension: UTF-8
// (with or without BOM) or UTF-16 with a BOM; a NUL byte, a known binary header (PDF, ZIP-based
// Office files, OLE .doc/.hwp) or invalid UTF-8 means a document the agent has to read itself.
export function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  const head = buf.subarray(0, 8).toString('latin1');
  if (head.startsWith('%PDF') || head.startsWith('PK\x03\x04') || head.startsWith('\xd0\xcf\x11\xe0') || head.startsWith('{\\rtf')) return null;
  if (buf.subarray(0, 65536).includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); } catch { return null; }
}

// HTML → its visible text: scripts, styles and tags dropped, block ends kept as line breaks.
export function htmlToText(raw) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(raw)
    .replace(/<(script|style|noscript|template|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/blockquote|\/section|\/article)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
      return named[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n');
}

// Read a text-bearing file: any plain-text file whatever its extension (subtitles lose their timing,
// Markdown and HTML their markup). Binary documents (pdf, docx, hwp, …) and data/markup formats are
// refused — the agent reads those itself and hands the worker plain text.
export function readTextFile(path) {
  const ext = extname(path).toLowerCase();
  if (STRUCTURED_EXT.has(ext)) throw new UnsupportedTextFileError(ext);
  const raw = decodeText(readFileSync(path));
  if (raw == null) throw new UnsupportedTextFileError(ext);
  if (SUBTITLE_EXT.has(ext)) return subtitleToText(raw);
  if (MARKDOWN_EXT.has(ext)) return markdownToText(raw);
  if (HTML_EXT.has(ext) || (!ext && /^\s*<(!doctype html|html)\b/i.test(raw))) return htmlToText(raw);
  return raw;
}

// Sentence segmentation: every line break is a boundary, then ICU sentence rules inside each line.
// Intl.Segmenter ships with Node's full ICU (default since Node 13).
const sentenceSeg = new Intl.Segmenter(undefined, { granularity: 'sentence' });

// A sentence longer than the server limit is cut at the last clause mark, then the last space,
// inside the limit — a hard cut only when the text has neither (e.g. one unbroken run).
function cutLong(s) {
  const out = [];
  let rest = s;
  while (charCount(rest) > MAX_SENTENCE_CHARS) {
    const cps = [...rest];
    const head = cps.slice(0, MAX_SENTENCE_CHARS).join('');
    let at = Math.max(...[',', '，', '、', ';', '；', ':', '：'].map((m) => head.lastIndexOf(m)));
    if (at > MAX_SENTENCE_CHARS * 0.3) at += 1;
    else {
      at = head.lastIndexOf(' ');
      if (at < MAX_SENTENCE_CHARS * 0.3) at = head.length;
    }
    out.push(head.slice(0, at).trim());
    rest = (head.slice(at) + cps.slice(MAX_SENTENCE_CHARS).join('')).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

// ICU in V8 has no abbreviation suppressions, so "Dr. Smith" would split after "Dr." — rejoin those.
const ABBREV_END = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Mt|vs|etc|e\.g|i\.e|No|Fig|Inc|Ltd|Co)\.$/i;

// Text → sentences ready for the API (NFC, trimmed, none empty, none over the limit).
export function splitSentences(text) {
  const out = [];
  let carry = ''; // a fragment line (lone tag/emoji) waiting for the next line's first sentence
  const norm = String(text ?? '').normalize('NFC').replace(/\r\n?/g, '\n');
  for (const line of norm.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const segs = [];
    for (const { segment } of sentenceSeg.segment(t)) {
      const s = segment.trim();
      if (!s) continue;
      if (segs.length && ABBREV_END.test(segs[segs.length - 1])) segs[segs.length - 1] += ` ${s}`;
      else segs.push(s);
    }
    const merged = mergeFragments(segs);
    if (merged.length === 1 && isFragment(merged[0])) { carry = carry ? `${carry} ${merged[0]}` : merged[0]; continue; }
    if (carry && merged.length) { merged[0] = `${carry} ${merged[0]}`; carry = ''; }
    for (const s of merged) out.push(...cutLong(s));
  }
  if (carry) {
    if (out.length && charCount(`${out[out.length - 1]} ${carry}`) <= MAX_SENTENCE_CHARS) out[out.length - 1] += ` ${carry}`;
    else out.push(...cutLong(carry));
  }
  return out;
}

// A piece with no letters or digits (a stray "…", an emoji run, a lone mood tag) cannot stand as a
// sentence of its own.
const isFragment = (s) => !/[\p{L}\p{N}]/u.test(s.replace(/\[[^\]]*\]/g, ''));

// Within one line: a fragment joins the sentence before it; a leading one joins the sentence after it.
function mergeFragments(list) {
  const res = [];
  let lead = '';
  for (const s of list) {
    if (isFragment(s)) {
      if (res.length) res[res.length - 1] += ` ${s}`;
      else lead = lead ? `${lead} ${s}` : s;
      continue;
    }
    res.push(lead ? `${lead} ${s}` : s);
    lead = '';
  }
  if (lead) res.push(lead); // the whole line was fragments
  return res;
}

// Matching helpers for "which sentence did the user mean": case-, space- and punctuation-blind.
export const fold = (s) => String(s ?? '').normalize('NFC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

// A short readable preview of a sentence for lists shown to the user.
export function preview(s, max = 60) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  const cps = [...t];
  return cps.length > max ? cps.slice(0, max - 1).join('') + '…' : t;
}

// A file-name-safe stem from free text (chat input has no file name of its own).
export function slugTitle(text, max = 40) {
  const first = String(text ?? '').replace(/\s+/g, ' ').trim();
  const cps = [...first.replace(/[\\/:*?"<>|\[\]#%{}^~`]+/g, '').trim()];
  const s = cps.slice(0, max).join('').trim().replace(/[\s\p{P}]+$/u, '');
  return s || 'tts';
}
