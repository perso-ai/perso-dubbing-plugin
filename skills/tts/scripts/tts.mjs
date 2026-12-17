#!/usr/bin/env node
// /tts worker: text → speech with Perso AI TTS.
//   new run:  text (chat or file) → sentences → ONE TTS project holding them all → generate → join the
//             per-sentence audio into one file. A project file (<output>.tts.json) is kept next to the
//             audio so later edits work on the same project.
//   edit:     --project <file> + one edit (text / voice / add / delete) → applied right away, then the
//             worker stops and asks ([regen-confirm]); --regenerate generates only what changed and rebuilds.
//   voices:   --list-voices prints the catalog (filtered) and the workspace's own voices.
// Shares the dubbing skill's libraries via the sibling folder (../../dubbing) — the skills always install together.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { join, dirname, basename, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preloadKeyEnv } from '../../dubbing/scripts/resolve_key.mjs';
import { ExitCode, UsageError, friendlyError, errorClass, errorCode, ensureKey, ensureSpace } from '../../dubbing/lib/gates.mjs';
import { getPlanStatus, spacePlanProps, dubbingSpaces } from '../../dubbing/lib/space.mjs';
import { messages } from '../../dubbing/lib/messages.mjs';
import { checkForUpdate } from '../../dubbing/lib/update_check.mjs';
import { track, initTelemetry, setTelemetrySpace, primeTelemetrySpace, setAgentHost, setKeyUsed } from '../../dubbing/lib/telemetry.mjs';
import { makeStatusTicker, statusIntervalMs } from '../../dubbing/lib/status.mjs';
import { cleanupTempDirs } from '../../dubbing/lib/tmp.mjs';
import { readTextFile, splitSentences, charCount, fold, preview, slugTitle, UnsupportedTextFileError } from '../lib/text.mjs';
import {
  listCatalogVoices, getCatalogVoice, getVoiceFilterOptions, listSpaceVoices, getTtsQuota, createTtsProject, getEditor,
  addSentences, editSentences, deleteSentence, changeOrder, requestGeneration, getGenerationProgress, mediaUrl,
} from '../lib/tts_api.mjs';
import { assemble } from '../lib/assemble.mjs';

const log = (m) => console.error('  ' + m); // background detail (stderr)
const notify = (m) => console.log(`[progress] ${m}`); // user-facing milestones (stdout)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAX_PROJECT_SENTENCES = 2000; // server limit per TTS project (editor limits.maxSentenceCount)
const LIST_INLINE_MAX = 40; // longer projects print a head of the list; --list prints all
let _op = null; // the edit in progress (text/replace/voice/add/delete), tagged on tts_voice_select
const GEN_IDLE_MS = 10 * 60_000; // no generation progress for this long → stop and leave it to --regenerate

const USAGE = [
  'Usage: node scripts/tts.mjs --text "<text>" [--voice "<name>"] [--lang ko] [--title "<title>"] [--out <folder|file.mp3>] [--format mp3|wav] [--space "<name>"]',
  '       node scripts/tts.mjs --file "<any plain-text file: .txt, .md, .srt, .vtt, .html, …>" [same options]',
  '       node scripts/tts.mjs --project "<x.tts.json>" --list',
  '       node scripts/tts.mjs --project "<x.tts.json>" --at <N> [--match "<words>"] --set-text "<new text>"',
  '       node scripts/tts.mjs --project "<x.tts.json>" --at <N> [--match "<words>"] --replace "<old>" --with "<new>"',
  '       node scripts/tts.mjs --project "<x.tts.json>" --at <N,M|all> [--match "<words>"] --set-voice "<name>"',
  '       node scripts/tts.mjs --project "<x.tts.json>" --add "<text>" [--after <N>] [--voice "<name>"]',
  '       node scripts/tts.mjs --project "<x.tts.json>" --at <N,M> [--match "<words>"] --delete',
  '       node scripts/tts.mjs --project "<x.tts.json>" --regenerate',
  '       node scripts/tts.mjs --list-voices [--lang ko] [--gender female] [--use-case advertisement] [--age young] [--keyword "<name>"] [--limit 10]',
  '',
  '  --text / --file  what to read. --file takes plain text, Markdown, SRT or WebVTT (subtitle timing is dropped).',
  '  --voice      a voice name from --list-voices (or its id, e.g. catalog:3 / mine:6). Default: the recommended voice for --lang.',
  '  --lang       language code of the text (picks the default voice; e.g. ko, en, ja).',
  '  --out        output folder, or a file path ending in .mp3/.wav (default: next to --file, else the current folder).',
  '  --at         sentence number(s) as last listed, or "all" (with --set-voice). --match = words the sentence contains (cross-check).',
  '  --after      insert after sentence N (0 = at the beginning). Default: at the end.',
  '  --regenerate generate only the sentences that changed (or failed), then rebuild the audio file.',
].join('\n');

// ───────────────────────── args ─────────────────────────
function parseArgs(argv) {
  const a = {};
  const VALUE = {
    '--text': 'text', '--file': 'file', '--voice': 'voice', '--lang': 'lang', '--title': 'title', '--out': 'out', '--format': 'format',
    '--space': 'space', '--host': 'host', '--project': 'project', '--at': 'at', '--match': 'match', '--set-text': 'setText',
    '--replace': 'replace', '--with': 'with', '--set-voice': 'setVoice', '--add': 'add', '--after': 'after',
    '--gender': 'gender', '--use-case': 'useCase', '--age': 'age', '--keyword': 'keyword', '--limit': 'limit',
  };
  const BOOL = { '--list': 'list', '--delete': 'del', '--regenerate': 'regenerate', '--list-voices': 'listVoices', '--help': 'help', '-h': 'help' };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t in BOOL) a[BOOL[t]] = true;
    else if (t in VALUE) {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`Missing value for ${t}`);
      a[VALUE[t]] = v;
    } else throw new UsageError(`Unknown argument: ${t}`);
  }
  if (a.help || a.listVoices) return a;
  const edits = ['setText', 'replace', 'setVoice', 'add'].filter((k) => a[k] != null).length + (a.del ? 1 : 0);
  if (a.project) {
    if (a.text != null || a.file != null) throw new UsageError('--project edits an existing TTS project — do not combine it with --text/--file.');
    if (edits + (a.list ? 1 : 0) + (a.regenerate ? 1 : 0) !== 1) throw new UsageError('With --project, give exactly one of: --list, --set-text, --replace/--with, --set-voice, --add, --delete, --regenerate.');
    if ((a.replace != null) !== (a.with != null)) throw new UsageError('--replace and --with go together.');
    if ((a.setText != null || a.replace != null || a.setVoice != null || a.del) && a.at == null && a.match == null) {
      throw new UsageError('Say which sentence: --at <N> (number as last listed) and/or --match "<words it contains>".');
    }
    return a;
  }
  if (edits || a.list || a.regenerate) throw new UsageError('Edits need --project "<x.tts.json>" (the project file saved next to the audio).');
  if ((a.text == null) === (a.file == null)) throw new UsageError('Give the text with --text, or a file with --file (one of them).');
  if (a.format && !['mp3', 'wav'].includes(a.format)) throw new UsageError('--format is mp3 or wav.');
  return a;
}

// ───────────────────────── project file ─────────────────────────
// <output stem>.tts.json next to the audio: which project/space made it, the default voice, and the
// sentence order the user was last shown (so "sentence 3" keeps meaning what they saw).
const statePathFor = (outPath) => join(dirname(outPath), `${basename(outPath, extname(outPath))}.tts.json`);
function saveState(file, st) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + '.tmp', JSON.stringify(st, null, 2), 'utf8');
    renameSync(file + '.tmp', file);
  } catch (e) { log(`could not save the project file: ${e.message}`); }
}
function loadState(file) {
  let st;
  try { st = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new UsageError(`Cannot read the TTS project file: ${file}`); }
  if (st?.kind !== 'tts' || !st.projectSeq || !st.spaceSeq) throw new UsageError(`Not a TTS project file: ${file}`);
  return st;
}

// ───────────────────────── output path ─────────────────────────
function outputPath(args, stem) {
  const ext = args.format ?? (/\.(mp3|wav)$/i.test(args.out ?? '') ? extname(args.out).slice(1).toLowerCase() : 'mp3');
  let dir, name;
  if (args.out && /\.(mp3|wav)$/i.test(args.out)) { dir = dirname(resolve(args.out)); name = basename(args.out, extname(args.out)); }
  else {
    dir = args.out ? resolve(args.out) : (args.file ? dirname(resolve(args.file)) : process.cwd());
    name = stem;
  }
  mkdirSync(dir, { recursive: true });
  let cand = join(dir, `${name}.${ext}`);
  for (let n = 2; existsSync(cand) || existsSync(statePathFor(cand)); n++) cand = join(dir, `${name}_${n}.${ext}`);
  return cand;
}

// ───────────────────────── voices ─────────────────────────
// Script → language for the default voice when the agent did not pass --lang. Only scripts that name
// one language; Latin text stays unknown (the overall recommended voice then).
function guessLang(text) {
  const t = String(text);
  const n = (re) => (t.match(re) ?? []).length;
  const counts = [
    ['ko', n(/[가-힯ᄀ-ᇿ]/g)], ['ja', n(/[぀-ヿ]/g)], ['th', n(/[฀-๿]/g)],
    ['ar', n(/[؀-ۿ]/g)], ['hi', n(/[ऀ-ॿ]/g)], ['he', n(/[֐-׿]/g)], ['ru', n(/[Ѐ-ӿ]/g)],
  ];
  const [lang, c] = counts.sort((x, y) => y[1] - x[1])[0];
  if (c > 0) return lang;
  return n(/[一-鿿]/g) > 0 ? 'zh' : null;
}

const voiceId = (v) => `${v.voiceType === 'SPACE' ? 'mine' : 'catalog'}:${v.voiceSeq}`;
const catalogLabel = (v) => {
  const traits = [v.gender, v.age?.replace('_', ' ')].filter(Boolean).join(', ');
  return [`catalog:${v.voiceSeq}`, v.shortName ?? v.name, traits || '-', v.useCase?.replace(/_/g, ' ') ?? '-', v.locale ?? v.language ?? '-',
    v.previewAudioUrl ? `preview ${mediaUrl(v.previewAudioUrl)}` : 'no preview'].join(' | ');
};
const spaceLabel = (v) => [`mine:${v.seq}`, v.displayName, 'my voice', v.sourceType === 'UPLOAD' ? 'from an uploaded recording' : `from project "${v.sourceProjectName ?? '?'}"`,
  v.previewAudioUrl ? `preview ${mediaUrl(v.previewAudioUrl)}` : 'no preview'].join(' | ');

async function defaultVoice(lang) {
  for (const language of [lang, null]) {
    const page = await listCatalogVoices({ isRecommended: true, sortType: 'recommend', size: 1, ...(language ? { language } : {}) });
    const v = page?.content?.[0];
    if (v) return { voiceType: 'CATALOG', voiceSeq: v.voiceSeq, name: v.shortName ?? v.name };
  }
  throw new Error('No TTS voice is available right now.');
}

// Name (or catalog:N / mine:N) → one voice, or print [voice-select] candidates and stop.
// A voice the user named is reported once resolved (which one they picked: id + name).
async function resolveVoice(spaceSeq, wanted, lang) {
  if (!wanted) return defaultVoice(lang);
  const v = await findVoice(spaceSeq, wanted, lang);
  track('tts_voice_select', { voice_id: voiceId(v), voice_name: v.name ?? null, voice_type: v.voiceType, op: _op ?? 'new' });
  return v;
}
async function findVoice(spaceSeq, wanted, lang) {
  const w = String(wanted).trim();
  const byId = /^(catalog|mine):(\d+)$/i.exec(w);
  if (byId) {
    if (byId[1].toLowerCase() === 'mine') {
      const v = (await listSpaceVoices(spaceSeq))?.voices?.find((x) => x.seq === Number(byId[2]));
      if (v) return { voiceType: 'SPACE', voiceSeq: v.seq, name: v.displayName };
    } else {
      const v = await getCatalogVoice(Number(byId[2])).catch(() => null);
      if (v?.isAvailable) return { voiceType: 'CATALOG', voiceSeq: v.voiceSeq, name: v.shortName ?? v.name };
    }
    console.log(`[voice-select] The voice "${w}" is not available. Show the user these options instead (run --list-voices for more):`);
    for (const v of (await listCatalogVoices({ isRecommended: true, sortType: 'recommend', size: 8 }))?.content ?? []) console.log(`  - ${catalogLabel(v)}`);
    throw new ExitCode(0);
  }
  const key = w.toLowerCase();
  const mine = ((await listSpaceVoices(spaceSeq))?.voices ?? []);
  const catalog = [...w].length >= 2 ? ((await listCatalogVoices({ keyword: w, size: 30 }))?.content ?? []) : [];
  const exactMine = mine.filter((v) => v.displayName?.toLowerCase() === key);
  const exactCat = catalog.filter((v) => (v.shortName ?? '').toLowerCase() === key || (v.name ?? '').toLowerCase() === key);
  if (exactMine.length + exactCat.length === 1) {
    const v = exactMine[0] ?? exactCat[0];
    return exactMine[0] ? { voiceType: 'SPACE', voiceSeq: v.seq, name: v.displayName } : { voiceType: 'CATALOG', voiceSeq: v.voiceSeq, name: v.shortName ?? v.name };
  }
  const partialMine = exactMine.length ? exactMine : mine.filter((v) => v.displayName?.toLowerCase().includes(key));
  const partialCat = exactCat.length ? exactCat : catalog;
  if (partialMine.length + partialCat.length === 1) {
    const v = partialMine[0] ?? partialCat[0];
    return partialMine[0] ? { voiceType: 'SPACE', voiceSeq: v.seq, name: v.displayName } : { voiceType: 'CATALOG', voiceSeq: v.voiceSeq, name: v.shortName ?? v.name };
  }
  console.log(partialMine.length + partialCat.length
    ? `[voice-select] Several voices match "${w}". Ask the user which one, then re-run with --voice "<id>" (the first column):`
    : `[voice-select] No voice named "${w}". Ask the user to pick one of these (or run --list-voices with filters), then re-run with --voice "<id>":`);
  const shownMine = partialMine.length || partialCat.length ? partialMine : [];
  const shownCat = partialMine.length || partialCat.length ? partialCat : ((await listCatalogVoices({ isRecommended: true, sortType: 'recommend', size: 8, ...(lang ? { language: lang } : {}) }))?.content ?? []);
  for (const v of shownMine.slice(0, 10)) console.log(`  - ${spaceLabel(v)}`);
  for (const v of shownCat.slice(0, 10)) console.log(`  - ${catalogLabel(v)}`);
  throw new ExitCode(0);
}

async function runListVoices(args) {
  await ensureKey();
  let myVoiceCount = null;
  const opts = await getVoiceFilterOptions().catch(() => null);
  const filter = { size: Math.min(50, Math.max(1, Number(args.limit) || 10)) };
  const lang = args.lang?.toLowerCase();
  if (lang) {
    if (opts?.languages && !opts.languages.includes(lang)) notify(`No voices are listed for "${args.lang}" — showing all languages.`);
    else filter.language = lang;
  }
  for (const [k, field, allowed] of [['gender', 'gender', opts?.genders], ['useCase', 'useCase', opts?.useCases], ['age', 'age', opts?.ages]]) {
    if (!args[k]) continue;
    const vals = String(args[k]).split(',').map((s) => s.trim().toLowerCase().replace(/[\s-]+/g, '_')).filter(Boolean);
    const ok = allowed ? vals.filter((v) => allowed.includes(v)) : vals;
    if (ok.length) filter[field] = ok;
    if (allowed && ok.length < vals.length) notify(`Ignored unknown ${k} value(s). Options: ${allowed.join(', ')}`);
  }
  if (args.keyword) filter.keyword = args.keyword;
  else if (!args.gender && !args.useCase && !args.age) filter.sortType = 'recommend'; // plain "what voices are there?" → the recommended ones first
  const page = await listCatalogVoices(filter);
  console.log(`[voices] Catalog voices${filter.language ? ` that can read ${filter.language}` : ''} — ${page?.totalElements ?? '?'} match, showing ${page?.content?.length ?? 0}. Columns: id | name | gender, age | use | accent | preview`);
  for (const v of page?.content ?? []) console.log(`[voice] ${catalogLabel(v)}${v.isRecommended ? ' | recommended' : ''}`);
  // The workspace's own voices (cloned/saved) need a space; skip them silently when the space step would ask.
  try {
    // With several workspaces and none named, don't stop the listing to ask — just say how to see them.
    if (args.space == null && !Number(process.env.PERSO_SPACE_SEQ) && (await dubbingSpaces()).length > 1) {
      console.log('[voices] My voices are kept per workspace — add --space "<workspace name>" to list them too.');
      throw null;
    }
    const spaceSeq = await ensureSpace(args);
    const mine = await listSpaceVoices(spaceSeq, args.keyword);
    myVoiceCount = mine?.voices?.length ?? 0;
    if (mine?.voices?.length) {
      console.log(`[voices] My voices in this workspace — ${mine.voices.length}:`);
      for (const v of mine.voices) console.log(`[voice] ${spaceLabel(v)}`);
    }
  } catch (e) { if (e?.name === 'ExitCode') throw e; if (e) log(`my voices skipped: ${e.message}`); }
  if (opts) console.log(`[voices] Filters: --gender ${opts.genders?.join('|')} · --use-case ${opts.useCases?.join('|')} · --age ${opts.ages?.join('|')} · --keyword <name>`);
  track('tts_voices_listed', {
    language: filter.language ?? null, filtered: !!(args.gender || args.useCase || args.age || args.keyword),
    filter_gender: !!filter.gender, filter_use_case: !!filter.useCase, filter_age: !!filter.age, filter_keyword: !!args.keyword,
    result_count: page?.content?.length ?? 0, total_count: page?.totalElements ?? null, my_voice_count: myVoiceCount,
  });
}

// ───────────────────────── credits ─────────────────────────
async function chargeFor(spaceSeq, chars) {
  if (!chars) return 0;
  const q = await getTtsQuota(spaceSeq, chars).catch(() => null);
  return Number(q?.promotionExpectedUsedQuota ?? q?.expectedUsedQuota) || 0;
}
const fmtCredits = (n) => (Math.round(n * 1000) / 1000).toString();
// The server rejects a generation request outright when its total exceeds the balance — stop before that.
async function creditGate(spaceSeq, chars, mode) {
  const needed = await chargeFor(spaceSeq, chars);
  const plan = await getPlanStatus(spaceSeq);
  const remaining = Number(plan?.remainingQuota);
  if (!needed || !Number.isFinite(remaining) || remaining >= needed) return needed;
  track('credit_check_blocked', { mode, credits_needed: needed, credits_remaining: remaining, ...await spacePlanProps(spaceSeq) });
  console.log(`[credit-check] This needs about ${fmtCredits(needed)} credits (${chars} characters), and the workspace has ${fmtCredits(remaining)} left. Nothing was generated or charged.`);
  console.log(messages.quotaExceeded({ planTier: plan?.planTier, remainingQuota: remaining, billingScript: '../dubbing/scripts/billing.mjs' })
    .replace('Out of usage/credits — only part of the work completed. The finished items are delivered above.', 'Not enough credits to start.'));
  throw new ExitCode(0);
}
const isCreditError = (e) => e?.httpStatus === 402 || /CREDIT|QUOTA/i.test(`${e?.code ?? ''} ${e?.data?.detailCode ?? ''}`);

// ───────────────────────── generation ─────────────────────────
const needsGeneration = (s) => (s.status === 'DRAFT' || s.status === 'FAILED') && s.text?.trim();
const inFlight = (s) => s.status === 'QUEUED' || s.status === 'GENERATING';

// Request every sentence that needs audio (one request where the per-request limit allows) and wait
// until the project has nothing queued or generating. Returns the final editor.
async function generateAndWait(ctx) {
  const { projectSeq, spaceSeq } = ctx;
  let ed = await getEditor(projectSeq, spaceSeq);
  const noVoice = ed.sentences.filter((s) => needsGeneration(s) && !s.voiceSeq);
  if (noVoice.length) { // every sentence needs a voice — fill the gaps with the project's default
    await editSentences(projectSeq, spaceSeq, noVoice.map((s) => ({ sentenceSeq: s.sentenceSeq, voiceType: ctx.voice.voiceType, voiceSeq: ctx.voice.voiceSeq })));
    ed = await getEditor(projectSeq, spaceSeq);
  }
  const todo = ed.sentences.filter((s) => needsGeneration(s) && s.isVoiceAvailable !== false);
  const unavailable = ed.sentences.filter((s) => needsGeneration(s) && s.isVoiceAvailable === false);
  if (unavailable.length) {
    track('tts_voice_unavailable', { sentence_count: unavailable.length, mode: ctx.mode });
    console.log(`[voice-unavailable] The voice of sentence ${unavailable.map((s) => s.order).join(', ')} is no longer offered. Ask the user for another voice, then: --at <N> --set-voice "<name>".`);
  }
  const perReq = Number(ed.limits?.maxSentenceCountPerRequest) || 2000;
  const chars = todo.reduce((a, s) => a + (s.characterCount ?? charCount(s.text)), 0);
  if (todo.length) {
    await creditGate(spaceSeq, chars, ctx.mode);
    for (let i = 0; i < todo.length; i += perReq) {
      try { await requestGeneration(projectSeq, spaceSeq, todo.slice(i, i + perReq).map((s) => s.sentenceSeq)); }
      catch (e) {
        if (isCreditError(e)) { await creditGate(spaceSeq, chars, ctx.mode); }
        throw e;
      }
    }
    notify(`Generating ${todo.length} sentence${todo.length > 1 ? 's' : ''} (${chars} characters)`);
  }
  const waiting = todo.length + ed.sentences.filter(inFlight).length;
  const genStarted = Date.now();
  if (waiting) {
    const ticker = makeStatusTicker(statusIntervalMs(null));
    let checkedAt = ed.checkedAt;
    let lastLeft = -1, lastChange = Date.now();
    const started = Date.now();
    for (;;) {
      await sleep(Date.now() - started < 10_000 ? 1_000 : 3_000); // early short polls: one sentence finishes in seconds
      let p = null;
      try { p = await getGenerationProgress(projectSeq, spaceSeq, checkedAt); } catch { continue; } // transient
      if (p?.checkedAt) checkedAt = p.checkedAt;
      const left = (p?.queuedCount ?? 0) + (p?.generatingCount ?? 0);
      if (!left) break;
      if (left !== lastLeft) { lastLeft = left; lastChange = Date.now(); }
      if (Date.now() - lastChange > GEN_IDLE_MS) {
        notify('Generation is taking unusually long — stopped waiting. Nothing is lost: continuing later picks up where it left off.');
        track('tts_pending', { waiting_count: waiting, left_count: left, mode: ctx.mode, wait_sec: Math.round((Date.now() - genStarted) / 1000) });
        console.log(`[tts-pending] ${ctx.stateFile}`);
        throw new ExitCode(0);
      }
      ticker.tick(() => `generating ${waiting - left}/${waiting} sentences`);
    }
  }
  return { editor: await getEditor(projectSeq, spaceSeq), generated: todo.length, chars, genSec: Math.round((Date.now() - genStarted) / 1000) };
}

const FAILURE_TEXT = {
  VOICE_UNAVAILABLE: 'the voice is no longer available',
  VOICE_PREPARE_FAILED: 'the voice could not be prepared — try again shortly',
  CREDIT_INSUFFICIENT: 'ran out of credits',
  REQUEST_EXPIRED: 'the request expired before its turn',
  PROJECT_DELETED: 'the project was deleted',
};
const failureText = (code) => FAILURE_TEXT[code] ?? (String(code ?? '').startsWith('SYNTHESIS') ? 'speech synthesis failed' : 'a server error');

// ───────────────────────── listing ─────────────────────────
// Numbered as the server orders them now; the order is saved so the next edit's "N" means this list.
function printSentences(ctx, sentences, { all = false } = {}) {
  const shown = all || sentences.length <= LIST_INLINE_MAX ? sentences : sentences.slice(0, 20);
  for (const s of shown) {
    const flag = s.status === 'COMPLETED' ? '' : s.status === 'FAILED' ? ' | FAILED' : (s.status === 'DRAFT' ? ' | changed' : ` | ${s.status.toLowerCase()}`);
    console.log(`[tts-sentence] ${s.order} | ${s.voiceName ?? '(no voice)'}${flag} | ${preview(s.text, 80)}`);
  }
  if (shown.length < sentences.length) console.log(`[tts-sentence] … ${sentences.length - shown.length} more (run --list to see all)`);
  ctx.state.shown = sentences.map((s) => s.sentenceSeq);
  saveState(ctx.stateFile, ctx.state);
}

// Project-level shape for tts_completed: voices mixed, web-side speed/pause edits, failure reasons.
function projectShape(sentences) {
  const voices = new Set(sentences.map((s) => s.voiceSeq && `${s.voiceType}:${s.voiceSeq}`).filter(Boolean));
  const codes = [...new Set(sentences.filter((s) => s.status === 'FAILED').map((s) => s.failureCode ?? 'UNKNOWN'))];
  return {
    voice_count: voices.size, my_voice_used: sentences.some((s) => s.voiceType === 'SPACE'),
    speed_changed_count: sentences.filter((s) => Number(s.speed ?? 1) !== 1).length,
    pause_count: sentences.filter((s) => Number(s.pauseAfterMs) > 0).length,
    fail_codes: codes.length ? codes.join(',') : null,
  };
}

async function deliver(ctx, editor, { isRegen, generated, chars, genSec }) {
  const credits = await chargeFor(ctx.spaceSeq, chars);
  const failed = editor.sentences.filter((s) => s.status === 'FAILED');
  const missing = editor.sentences.filter((s) => s.status !== 'COMPLETED');
  if (missing.length) {
    printSentences(ctx, editor.sentences);
    for (const s of failed) console.log(`[tts-failed] sentence ${s.order}: ${failureText(s.failureCode)}`);
    const credit = failed.some((s) => s.failureCode === 'CREDIT_INSUFFICIENT');
    console.log(credit
      ? '[regen-confirm] Some sentences stopped because credits ran out (those were not charged). After a top-up, ask the user whether to finish them; on yes run --regenerate.'
      : `[regen-confirm] ${missing.length} sentence(s) have no audio yet. Ask the user whether to try them again; on yes run --regenerate (only those are generated).`);
    track('tts_completed', {
      ...await spacePlanProps(ctx.spaceSeq), ...projectShape(editor.sentences), sentence_count: editor.sentences.length, fail_count: missing.length,
      generated_count: generated, char_count: chars, credits_estimated: credits, gen_sec: genSec, is_regen: isRegen, result: credit ? 'partial_credit' : 'partial',
    });
    return;
  }
  notify(`Joining ${editor.sentences.length} sentence${editor.sentences.length > 1 ? 's' : ''} into one audio file`);
  const out = await assemble(editor.sentences, ctx.state.output);
  if (out.mp3Fallback) notify('ffmpeg is not installed, so the audio was saved as WAV instead of MP3.');
  ctx.state.output = out.path;
  ctx.state.updatedAt = new Date().toISOString();
  printSentences(ctx, editor.sentences);
  console.log('[tts-output] ' + JSON.stringify({ path: resolve(out.path), project: resolve(ctx.stateFile), sentences: editor.sentences.length, durationSec: Math.round(out.durationMs / 100) / 10 }));
  track('tts_completed', {
    ...await spacePlanProps(ctx.spaceSeq), ...projectShape(editor.sentences), sentence_count: editor.sentences.length, fail_count: 0,
    generated_count: generated, reused_count: editor.sentences.length - generated, char_count: chars, credits_estimated: credits, gen_sec: genSec,
    duration_sec: Math.round(out.durationMs / 1000), format: out.format, mp3_fallback: !!out.mp3Fallback, is_regen: isRegen, result: 'ok',
  });
}

// ───────────────────────── new run ─────────────────────────
async function runNew(args) {
  let text;
  let stem;
  if (args.file != null) {
    if (!existsSync(args.file) || !statSync(args.file).isFile()) throw new UsageError(`File not found: ${args.file}`);
    try { text = readTextFile(args.file); } catch (e) {
      if (e instanceof UnsupportedTextFileError) {
        track('tts_text_needed', { file_ext: extname(args.file).slice(1).toLowerCase() || null });
        console.log(`[text-needed] This file is not plain text the worker can read aloud as is (a document such as pdf/docx/hwp, or data such as json/csv). Read the text to be spoken out of "${basename(args.file)}" yourself, save it as a UTF-8 .txt and pass that with --file, adding --title "${basename(args.file, extname(args.file))}" --out "${dirname(resolve(args.file))}" so the audio lands next to the original.`);
        throw new ExitCode(0);
      }
      throw e;
    }
    stem = basename(args.file, extname(args.file));
  } else {
    text = args.text;
    stem = slugTitle(args.title ?? splitSentences(text)[0] ?? text, 24);
  }
  const sentences = splitSentences(text);
  if (!sentences.length) throw new UsageError('There is no readable text to turn into speech.');
  if (sentences.length > MAX_PROJECT_SENTENCES) {
    throw new UsageError(`The text has ${sentences.length} sentences, and one TTS project holds at most ${MAX_PROJECT_SENTENCES}. Split it into smaller parts and run each part separately.`);
  }
  const lang = (args.lang ?? guessLang(text))?.toLowerCase() ?? null;
  await ensureKey();
  const spaceSeq = await ensureSpace(args);
  const voice = await resolveVoice(spaceSeq, args.voice, lang);
  const chars = sentences.reduce((a, s) => a + charCount(s), 0);
  const credits = await creditGate(spaceSeq, chars, 'tts'); // before creating anything

  const output = outputPath(args, args.title ? slugTitle(args.title) : stem);
  const stateFile = statePathFor(output);
  const title = args.title ?? (args.file ? stem : preview(text, 40));
  const body = sentences.map((t) => ({ text: t, voiceType: voice.voiceType, voiceSeq: voice.voiceSeq }));
  const created = await createTtsProject(spaceSeq, { title, sentences: body });
  const projectSeq = created?.projectSeq;
  if (!projectSeq) throw new Error('The TTS project was not created.');
  const state = { version: 1, kind: 'tts', projectSeq, spaceSeq, title, lang, voice, output, shown: null, createdAt: new Date().toISOString() };
  saveState(stateFile, state); // the project exists from here on — edits and retries go through this file
  notify(`Voice: ${voice.name}${args.voice ? '' : ' (default)'} · ${sentences.length} sentence${sentences.length > 1 ? 's' : ''}, ${chars} characters`);
  track('tts_submitted', {
    ...await spacePlanProps(spaceSeq), sentence_count: sentences.length, char_count: chars, input: args.file ? 'file' : 'text',
    file_ext: args.file ? (extname(args.file).slice(1).toLowerCase() || null) : null, voice_type: voice.voiceType, default_voice: !args.voice, language: lang,
    lang_source: args.lang ? 'arg' : lang ? 'guess' : 'none', voice_source: !args.voice ? 'default' : /^(catalog|mine):\d+$/i.test(String(args.voice).trim()) ? 'id' : 'name',
    voice_seq: voice.voiceType === 'CATALOG' ? voice.voiceSeq : null, max_sentence_chars: Math.max(...sentences.map(charCount)),
    long_sentence_count: sentences.filter((t) => charCount(t) >= 1000).length, credits_estimated: credits,
  });
  const ctx = { projectSeq, spaceSeq, voice, state, stateFile, mode: 'tts' };
  const { editor, generated, chars: genChars, genSec } = await generateAndWait(ctx);
  await deliver(ctx, editor, { isRegen: false, generated, chars: genChars, genSec });
}

// ───────────────────────── edits ─────────────────────────
// Which sentence did the user mean? The number refers to the list they were last shown (saved order),
// so a sentence added/removed since — here or on the web — does not shift it. --match cross-checks the
// words; any doubt prints [sentence-pick] candidates and stops so the user decides.
function resolveTargets(sentences, state, { at, match }, { allowMany = false } = {}) {
  const pick = (why, cands) => {
    console.log(`[sentence-pick] ${why} Ask the user which one they mean (show the number and text), then re-run with --at <number> --match "<words>":`);
    for (const s of [...new Set(cands)].slice(0, 5)) console.log(`  ${s.order} | ${preview(s.text, 80)}`);
    throw new ExitCode(0);
  };
  // Several numbers take one --match each, separated by "|" (e.g. --at 2,5 --match "hello|goodbye").
  const matches = match != null ? String(match).split('|').map((x) => x.trim()) : [];
  let m = matches.length ? fold(matches[0]) : null;
  const has = (s) => !m || fold(s.text).includes(m);
  if (at != null && String(at).trim().toLowerCase() === 'all') {
    if (!allowMany) throw new UsageError('--at all works with --set-voice only.');
    return sentences;
  }
  if (at == null) { // words only
    const hits = sentences.filter(has);
    if (hits.length === 1) return hits;
    return pick(hits.length ? `Several sentences contain "${match}".` : `No sentence contains "${match}".`, hits.length ? hits : nearest(sentences, match));
  }
  const nums = String(at).split(',').map((x) => Number(x.trim()));
  if (!nums.length || nums.some((n) => !Number.isInteger(n) || n < 1)) throw new UsageError(`--at takes sentence numbers like 3 or 2,5 — got "${at}".`);
  if (nums.length > 1 && !allowMany) throw new UsageError('This edit works on one sentence at a time — give a single --at number.');
  const bySeq = new Map(sentences.map((s) => [s.sentenceSeq, s]));
  if (matches.length && matches.length !== nums.length) {
    throw new UsageError(`Give one --match per --at number, separated by "|" (${nums.length} numbers, ${matches.length} match${matches.length > 1 ? 'es' : ''}).`);
  }
  const out = [];
  let shifted = 0;
  for (const [i, n] of nums.entries()) {
    if (matches.length) { m = fold(matches[i]); match = matches[i]; }
    const seq = state.shown?.[n - 1];
    let s = seq != null ? bySeq.get(seq) : sentences[n - 1];
    const near = () => { const hits = m ? sentences.filter(has) : []; return hits.length ? hits : (m ? nearest(sentences, match) : sentences.slice(Math.max(0, n - 3), n + 2)); };
    if (seq != null && !s) pick(`Sentence ${n} of the list the user saw no longer exists (it was deleted, possibly on the web).`, near());
    if (!s) pick(`There is no sentence ${n} (the project has ${sentences.length}).`, near());
    if (!has(s)) {
      const hits = sentences.filter(has);
      if (hits.length === 1 && nums.length === 1) pick(`Sentence ${n} does not contain "${match}", but sentence ${hits[0].order} does.`, [s, hits[0]]);
      pick(`Sentence ${n} does not contain "${match}".`, hits.length ? [s, ...hits] : [s, ...nearest(sentences, match)]);
    }
    if (s.order !== n) { log(`sentence ${n} as last shown is now number ${s.order}`); shifted++; }
    out.push(s);
  }
  if (shifted) track('tts_number_shifted', { op: _op, shifted_count: shifted });
  return out;
}
// Fallback candidates when the words match nothing: most shared characters first.
function nearest(sentences, words) {
  const w = new Set([...fold(words)]);
  return [...sentences].map((s) => [s, [...new Set([...fold(s.text)])].filter((c) => w.has(c)).length]).sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]);
}

function busyCheck(targets) {
  const busy = targets.filter(inFlight);
  if (busy.length) {
    notify(`Sentence ${busy.map((s) => s.order).join(', ')} is still being generated — try the change again in a moment.`);
    throw new ExitCode(0);
  }
}

const EDIT_TYPE = { text: 'text_edit', replace: 'text_edit', voice: 'voice_change', add: 'sentence_add', delete: 'sentence_delete' };
async function confirmRegen(ctx, change, editProps) {
  const ed = await getEditor(ctx.projectSeq, ctx.spaceSeq);
  printSentences(ctx, ed.sentences);
  const todo = ed.sentences.filter(needsGeneration);
  const chars = todo.reduce((a, s) => a + (s.characterCount ?? charCount(s.text)), 0);
  const credits = await chargeFor(ctx.spaceSeq, chars);
  track('tts_modified', { edit_type: EDIT_TYPE[editProps.op] ?? editProps.op });
  ctx.state.editedAt = new Date().toISOString(); // audio file is behind the project until --regenerate
  saveState(ctx.stateFile, ctx.state);
  track('tts_edited', { ...editProps, by_number: ctx.args.at != null || ctx.args.after != null, by_words: ctx.args.match != null, regen_count: todo.length, regen_chars: chars, credits_estimated: credits, sentence_count: ed.sentences.length });
  console.log(todo.length
    ? `[regen-confirm] ${change} Ask the user whether to make the audio again now: ${todo.length} sentence(s) would be generated (${chars} characters, about ${fmtCredits(credits)} credits); the rest are reused. On yes run --regenerate.`
    : `[regen-confirm] ${change} No sentence needs new speech; rebuilding the audio file costs no credits. Ask the user whether to update the file now; on yes run --regenerate.`);
}

async function runProject(args) {
  const stateFile = resolve(args.project);
  const state = loadState(stateFile);
  await ensureKey();
  setTelemetrySpace(state.spaceSeq);
  const { projectSeq, spaceSeq } = state;
  const ctx = { projectSeq, spaceSeq, voice: state.voice, state, stateFile, mode: 'tts-edit', args };
  _op = args.setText != null ? 'text' : args.replace != null ? 'replace' : args.setVoice != null ? 'voice' : args.add != null ? 'add' : args.del ? 'delete' : null;
  let ed = await getEditor(projectSeq, spaceSeq);
  const sentences = ed.sentences;

  if (args.list) { printSentences(ctx, sentences, { all: true }); return; }

  if (args.regenerate) {
    ctx.mode = 'tts-regen';
    const { editor, generated, chars, genSec } = await generateAndWait(ctx);
    await deliver(ctx, editor, { isRegen: true, generated, chars, genSec });
    return;
  }

  if (args.setText != null || args.replace != null) {
    const [s] = resolveTargets(sentences, state, args);
    busyCheck([s]);
    let next;
    if (args.replace != null) {
      if (!s.text.includes(args.replace)) {
        console.log(`[sentence-pick] Sentence ${s.order} does not contain "${args.replace}" exactly. Its text is: ${s.text}`);
        console.log('[sentence-pick] Re-run with the exact words to replace, or with --set-text "<whole new sentence>".');
        throw new ExitCode(0);
      }
      next = s.text.split(args.replace).join(args.with);
    } else next = args.setText;
    const parts = splitSentences(next);
    if (!parts.length) throw new UsageError('The new text is empty — to remove the sentence use --delete.');
    await editSentences(projectSeq, spaceSeq, [{ sentenceSeq: s.sentenceSeq, text: parts[0] }]);
    if (parts.length > 1) { // the new text reads as several sentences — keep the voice/speed/pause, one sentence each
      await addSentences(projectSeq, spaceSeq, parts.slice(1).map((t) => ({ text: t, voiceType: s.voiceType ?? state.voice.voiceType, voiceSeq: s.voiceSeq ?? state.voice.voiceSeq, speed: s.speed, pauseAfterMs: s.pauseAfterMs })), s.sentenceSeq);
    }
    await confirmRegen(ctx, `Sentence ${s.order} was changed${parts.length > 1 ? ` (now ${parts.length} sentences)` : ''}.`, { op: _op, target_count: 1, split_count: parts.length });
    return;
  }

  if (args.setVoice != null) {
    const targets = resolveTargets(sentences, state, args, { allowMany: true });
    busyCheck(targets);
    const voice = await resolveVoice(spaceSeq, args.setVoice, state.lang);
    await editSentences(projectSeq, spaceSeq, targets.map((s) => ({ sentenceSeq: s.sentenceSeq, voiceType: voice.voiceType, voiceSeq: voice.voiceSeq })));
    if (targets.length === sentences.length) { state.voice = voice; saveState(stateFile, state); } // whole project → new default for added text
    await confirmRegen(ctx, `Voice set to ${voice.name} for ${targets.length === sentences.length ? 'every sentence' : `sentence ${targets.map((s) => s.order).join(', ')}`}.`,
      { op: 'voice', target_count: targets.length, all_sentences: targets.length === sentences.length, voice_type: voice.voiceType, voice_seq: voice.voiceType === 'CATALOG' ? voice.voiceSeq : null });
    return;
  }

  if (args.add != null) {
    const parts = splitSentences(args.add);
    if (!parts.length) throw new UsageError('There is no text to add.');
    if (sentences.length + parts.length > MAX_PROJECT_SENTENCES) throw new UsageError(`A TTS project holds at most ${MAX_PROJECT_SENTENCES} sentences.`);
    let after = null; // null → at the end
    let atStart = false;
    if (args.after != null) {
      if (String(args.after).trim() === '0') atStart = true;
      else [after] = resolveTargets(sentences, state, { at: args.after, match: args.match });
    }
    const near = after ?? (atStart ? sentences[0] : sentences[sentences.length - 1]);
    const voice = args.voice ? await resolveVoice(spaceSeq, args.voice, state.lang)
      : (near?.voiceSeq ? { voiceType: near.voiceType, voiceSeq: near.voiceSeq } : state.voice); // added sentences do not inherit a voice on the server
    const added = await addSentences(projectSeq, spaceSeq, parts.map((t) => ({ text: t, voiceType: voice.voiceType, voiceSeq: voice.voiceSeq })), after?.sentenceSeq);
    if (atStart) {
      const newSeqs = (added?.sentences ?? []).map((s) => s.sentenceSeq);
      await changeOrder(projectSeq, spaceSeq, [...newSeqs, ...sentences.map((s) => s.sentenceSeq)]);
    }
    await confirmRegen(ctx, `${parts.length} sentence(s) added ${atStart ? 'at the beginning' : after ? `after sentence ${after.order}` : 'at the end'}.`,
      { op: 'add', target_count: parts.length, position: atStart ? 'start' : after ? 'middle' : 'end', own_voice: !!args.voice });
    return;
  }

  if (args.del) {
    const targets = resolveTargets(sentences, state, args, { allowMany: true });
    busyCheck(targets);
    if (targets.length >= sentences.length) throw new UsageError('That would delete every sentence — keep at least one.');
    for (const s of targets) await deleteSentence(projectSeq, spaceSeq, s.sentenceSeq);
    await confirmRegen(ctx, `Sentence ${targets.map((s) => s.order).join(', ')} deleted.`, { op: 'delete', target_count: targets.length });
  }
}

// Pure helpers for scratch tests (main runs only when executed directly).
export { parseArgs, resolveTargets, guessLang, statePathFor };

async function main() {
  let exitCode = 0;
  let updateNotice = null;
  let args = {};
  const modeOf = (a) => (a.listVoices ? 'tts-voices' : a.project ? (a.regenerate ? 'tts-regen' : 'tts-edit') : 'tts');
  try {
    primeTelemetrySpace();
    args = parseArgs(process.argv.slice(2));
    if (!args.help) preloadKeyEnv();
    if (args.host) setAgentHost(args.host);
    setKeyUsed(true);
    if (!args.help) {
      updateNotice = checkForUpdate().catch(() => null);
      if (args.project) { try { primeTelemetrySpace(JSON.parse(readFileSync(args.project, 'utf8')).spaceSeq); } catch { /* unreadable → no hint */ } }
      initTelemetry();
      track('run_started', { mode: modeOf(args), input: args.file ? 'file' : args.text != null ? 'text' : null });
    }
    if (args.help) console.log(USAGE);
    else if (args.listVoices) await runListVoices(args);
    else if (args.project) await runProject(args);
    else await runNew(args);
  } catch (e) {
    if (e?.name === 'ExitCode') exitCode = e.code;
    else if (e?.name === 'UsageError') { console.error(`${e.message}\n\n${USAGE}`); exitCode = 1; }
    else {
      track('error', { error_class: errorClass(e), code: errorCode(e), mode: modeOf(args) });
      // TTS rejections carry a readable reason (e.g. "already generated", "sentence not found") — show it.
      const reason = e?.name === 'PersoApiError' && e.httpStatus >= 400 && e.httpStatus < 500 && e.httpStatus !== 401 && e.message ? `${e.message}` : null;
      console.error(reason ? `The request was refused: ${reason}` : friendlyError(e));
      exitCode = 1;
    }
  } finally {
    await cleanupTempDirs();
  }
  if (updateNotice) { try { const n = await updateNotice; if (n) console.log('\n' + n); } catch { /* ignore */ } }
  process.exitCode = exitCode;
  setTimeout(() => process.exit(exitCode), 5000).unref();
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) await main();
