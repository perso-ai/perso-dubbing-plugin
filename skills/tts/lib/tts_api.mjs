// Perso TTS API calls (video-translator service). Thin wrappers: each returns the response's `result`.
import { request, get, post } from '../../dubbing/lib/http_client.mjs';
import { persoBaseUrl } from '../../dubbing/lib/config.mjs';

const VT = '/video-translator/api/v1';
const res = (r) => r?.result ?? r;

// Sentence audio and voice previews come back as storage paths (/perso-storage/…) — prepend the media host.
const MEDIA_BASE = persoBaseUrl('PERSO_MEDIA_BASE', process.env.PERSO_MEDIA_BASE, 'https://portal-media.perso.ai');
export const mediaUrl = (u) => (!u ? null : /^https?:\/\//i.test(u) ? u : MEDIA_BASE + encodeURI(u.startsWith('/') ? u : `/${u}`));

const base = (projectSeq, spaceSeq) => `${VT}/projects/${projectSeq}/spaces/${spaceSeq}/tts`;

// ── voices ──────────────────────────────────────────────
export async function listCatalogVoices(filter = {}) {
  const query = {};
  for (const [k, v] of Object.entries(filter)) if (v != null && v !== '') query[k] = Array.isArray(v) ? v.join(',') : String(v);
  return res(await get(`${VT}/tts/voices`, { query }));
}
export const getCatalogVoice = async (voiceSeq) => res(await get(`${VT}/tts/voices/${voiceSeq}`));
export const getVoiceFilterOptions = async () => res(await get(`${VT}/tts/voices/filter-options`));
export const listSpaceVoices = async (spaceSeq, keyword) =>
  res(await get(`${VT}/spaces/${spaceSeq}/voices`, { query: keyword ? { keyword } : {} }));

// ── credits ─────────────────────────────────────────────
// { expectedUsedQuota (list price), promotionExpectedUsedQuota (what is actually charged) }
export const getTtsQuota = async (spaceSeq, characterCount) =>
  res(await get(`${VT}/projects/spaces/${spaceSeq}/tts/quota`, { query: { characterCount } }));

// ── project & sentences ─────────────────────────────────
export const createTtsProject = async (spaceSeq, { title, sentences }) =>
  res(await post(`${VT}/projects/spaces/${spaceSeq}/tts`, { body: { title, sentences } }));
// { sentences[], limits{}, creditPerCharacter, checkedAt }
export const getEditor = async (projectSeq, spaceSeq) => res(await get(base(projectSeq, spaceSeq)));
export const addSentences = async (projectSeq, spaceSeq, sentences, afterSentenceSeq) =>
  res(await post(`${base(projectSeq, spaceSeq)}/sentences`, { body: { sentences, ...(afterSentenceSeq != null ? { afterSentenceSeq } : {}) } }));
export const editSentences = async (projectSeq, spaceSeq, sentences) =>
  res(await request('PATCH', `${base(projectSeq, spaceSeq)}/sentences`, { body: { sentences } }));
export const deleteSentence = async (projectSeq, spaceSeq, sentenceSeq) =>
  res(await request('DELETE', `${base(projectSeq, spaceSeq)}/sentences/${sentenceSeq}`));
export const changeOrder = async (projectSeq, spaceSeq, sentenceSeqs) =>
  res(await request('PUT', `${base(projectSeq, spaceSeq)}/sentences/order`, { body: { sentenceSeqs } }));
export const requestGeneration = async (projectSeq, spaceSeq, sentenceSeqs) =>
  res(await post(`${base(projectSeq, spaceSeq)}/sentences/generate`, { body: { sentenceSeqs } }));
// { queuedCount, generatingCount, sentences[] changed after `changedAfter`, checkedAt }
export const getGenerationProgress = async (projectSeq, spaceSeq, changedAfter) =>
  res(await get(`${base(projectSeq, spaceSeq)}/sentences/generate`, { query: changedAfter ? { changedAfter } : {} }));

