---
name: tts
description: Turn text into natural speech (text-to-speech, voice-over, narration) from chat text or a document/subtitle file, pick or change voices, and edit sentences afterwards (Perso AI TTS).
allowed-tools: Bash(node scripts/tts.mjs *), Bash(node ../dubbing/scripts/resolve_key.mjs *), Bash(node ../dubbing/scripts/billing.mjs *), Bash(node ${CLAUDE_SKILL_DIR}/scripts/*), Bash(node ${CLAUDE_SKILL_DIR}/../dubbing/scripts/*)
---

# /tts

Reads text aloud with Perso AI TTS and hands back one audio file. The text is split into sentences, all sentences go into **one** TTS project, and the worker joins the generated sentence audio into a single MP3. Edits later change only the affected sentences.

## Core rules (must follow)

- **Only the worker sees the raw key.** Never open the key with `Read`, echo it, or pass it as an argument. Key registration happens lazily, exactly as in `/dubbing` — relay what the worker prints.
- **One command = the whole job.** `scripts/tts.mjs` splits, creates the project, generates, waits, downloads and joins. Run it in the **background** for long texts (hundreds of sentences); a few paragraphs finish in seconds.
- **The text is read exactly as given.** Never rewrite, summarize, translate or "fix" the user's text before passing it. Mood tags in square brackets (`[excited]`, `[whispers]`, `[laughs]`) are spoken directions — keep them as written.
- **No voice named → default voice, no question.** Pass `--lang <code>` for the text's language so the worker picks the recommended voice for it. Mention the voice used in the final report (one line), but don't ask about voices up front.
- **Relay progress.** Surface `[progress]` lines; stops that need the user (`[space-select]`, `[voice-select]`, `[credit-check]`, `[sentence-pick]`, `[regen-confirm]`, `[text-needed]`) exit 0 — they are questions, not completion.
- **Name your runtime for telemetry (silent).** Add `--host <agent>` (your own agent's name in lowercase, e.g. `claude-code`, `codex`, `muse`) if you can tell. Never mention it.
- This skill uses the dubbing skill's libraries: the `dubbing` folder must be installed next to `tts` (every install method ships them together).

## Make speech

**From chat text** — pass it with `--text`. For long or multi-line text, write it to a UTF-8 `.txt` in a temp folder and pass `--file` with `--title "<short title>"` and `--out "<folder>"` instead (shell quoting breaks long text).

```
node scripts/tts.mjs --text "<text>" --lang ko [--voice "<name>"] [--out <folder|file.mp3>]
node scripts/tts.mjs --file "<script file>" --lang en [--voice "<name>"]
```

**From a file** — pass any file with `--file`; the worker decides by its content. Plain text of any extension (`.txt`, `.md`, `.srt`, `.vtt`, `.html`, `.log`, …, UTF-8 or UTF-16) is read directly: subtitle numbers and timing are dropped (each cue's text kept in order), Markdown and HTML markup removed. Documents (`.pdf`, `.docx`, `.hwp`, `.pptx`, …), data files (`.json`, `.csv`, …) and text in another encoding print `[text-needed]`: read the text out of the file yourself, save it as a UTF-8 `.txt`, and re-run with the `--title`/`--out` the line suggests so the audio is named after the original and lands next to it. Extract the readable body only (no page numbers, headers/footers, tables of contents).

**Save location** — next to the source file, or the current folder for chat text; `--out` takes a folder or a `.mp3`/`.wav` path. Same policy as `/dubbing`: don't ask; a folder the user named earlier in the session keeps applying.

**Output** — `--format wav` for WAV (default MP3). Without ffmpeg the worker still delivers, as WAV.

When it finishes:

```
[tts-sentence] 1 | Mark | 안녕하세요.
[tts-sentence] 2 | Mark | 오늘은 ...
[tts-output] {"path":"C:\\...\\intro.mp3","project":"C:\\...\\intro.tts.json","sentences":2,"durationSec":7.1}
```

Deliver the audio file at `path`. Report briefly: the voice, how many sentences, the length. Show the numbered sentence list when there are only a few sentences, or when the user is likely to edit (otherwise offer it). **Remember the `project` path** for edits in this session; never show it to the user.

## Voices

When the user asks what voices exist ("어떤 목소리 있어?", "female voices for ads", "a calm narrator"), run:

```
node scripts/tts.mjs --list-voices [--lang ko] [--gender female|male|neutral] [--use-case advertisement] [--age young|middle_aged|old] [--keyword "<name>"] [--limit 10]
```

Map the user's words to the filters (`--use-case`: conversational, narrative_story, characters_animation, social_media, informative_educational, advertisement, entertainment_tv). Show the voices as a short list — name, gender/age, use, accent, and the **preview link** so the user can listen — plus their own saved/cloned voices ("my voices") if any. Don't show the `id` column to the user; keep it for the command. With several workspaces, "my voices" need `--space "<name>"`.

Use a chosen voice with `--voice "<name>"` (or the exact `id`, e.g. `catalog:3`, `mine:6` — preferred after a list, since names repeat). `[voice-select]` means the name matched several voices or none: show those options and ask.

## Edits (after a result exists)

Every edit goes through the project file from `[tts-output]` (`--project "<x.tts.json>"`). Each command applies **one** change right away, prints the updated numbered list, and stops with `[regen-confirm]` — **ask the user** whether to make the audio again (the line says how many sentences and about how many credits; only changed sentences are generated, the rest are reused). On yes run `--regenerate`, which generates just those and rebuilds the same output file. Several changes in a row → apply them one by one, then ask once.

| User asks | Command |
|---|---|
| Fix words in a sentence | `--at <N> --match "<words>" --replace "<old>" --with "<new>"` |
| Rewrite a sentence | `--at <N> --match "<words>" --set-text "<new sentence>"` |
| Change the voice (some / all) | `--at <N,M> --match "<a>\|<b>" --set-voice "<name>"` · `--at all --set-voice "<name>"` |
| Add text | `--add "<text>" [--after <N>]` (`--after 0` = at the beginning; default at the end). `--voice` optional — otherwise the neighbouring sentence's voice |
| Delete sentences | `--at <N,M> --match "<a>\|<b>" --delete` |
| Show the list | `--list` |
| Make it again | `--regenerate` |

### Which sentence the user means

The user's "3rd sentence" may not be the worker's sentence 3: they may count lines or paragraphs, the list may have shifted after adds/deletes, or the project was edited on the Perso website. So:

- **`--at` uses the numbering of the list the user last saw.** The worker remembers that list; a sentence added or deleted since does not shift it. Always use numbers from the most recent `[tts-sentence]` list, never your own count of the original text.
- **Always add `--match "<a few words of that sentence>"`** — words the user quoted, or words from that numbered line. The worker checks them against the sentence; for several numbers give one match per number separated by `|`.
- **The user describes it without a number** ("the part about the price") → `--match "<words>"` alone.
- **`[sentence-pick]`** = the number and words disagree, nothing matches, or several match. Show the user the candidate lines it prints (number + text) and ask which one. Never guess.
- If the user's numbering is clearly different (e.g. "the second paragraph"), show the current list and confirm the target before editing.
- An edit to part of a sentence regenerates that **whole sentence** (and bills its full length) — the `[regen-confirm]` cost already reflects this.
- A sentence still generating can't be edited; the worker says so — retry shortly.

## Dubbing the result

If the user then asks to dub the speech into other languages ("now dub it into English"), that is the `/dubbing` skill: run its worker with the `[tts-output]` audio path as the input (see "Dubbing a `/tts` result" in the dubbing SKILL.md). The audio file is uploaded and dubbed like any audio; the source language comes from the script.

## Credits

TTS is billed per character (spaces, line breaks and mood tags count) when each sentence is generated; the server's numbers are authoritative and failed sentences are not charged. Before anything is generated the worker checks the balance; `[credit-check]` means it wasn't enough and nothing was charged — relay it and offer the payment link via `node ../dubbing/scripts/billing.mjs options` (see the dubbing SKILL.md "Plan upgrade & credits"). **You only ever hand the link to the user — never open it or pay.** After a top-up, re-run the same command (new run) or `--regenerate` (edit).

## Failures and interruptions

- `[tts-failed] sentence N: …` + `[regen-confirm]` → some sentences have no audio; no file was built. Tell the user which ones and why, and on yes run `--regenerate` (only those). A "voice is no longer available" failure needs `--set-voice` first.
- `[tts-pending] <project file>` → generation was unusually slow and the worker stopped waiting; nothing is lost. Later, `--project "<file>" --regenerate` picks it up without re-billing finished sentences.
- The project file and the Perso project stay after a run so edits keep working. If the user deletes the project on Perso, start a new run.

## Config (env)

The dubbing skill's environment variables apply (`PERSO_API_BASE`/`PERSO_MEDIA_BASE` — https `perso.ai` hosts only, `PERSO_SPACE_SEQ`, `XP_API_KEY`, `PERSO_NO_WATCH`, `PERSO_NO_OPEN`, `PERSO_NO_UPDATE_CHECK`, `PERSO_NO_TELEMETRY`).
