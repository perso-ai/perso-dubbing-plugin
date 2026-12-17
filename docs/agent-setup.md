# Perso Dubbing — agent setup guide

> **To the AI agent reading this:** you are running inside an agent (Cursor, Antigravity, Claude Code, Codex, Muse, or any other) **that can run terminal commands**, helping a person who is likely **not a developer**. Do the work yourself — run the commands, read the output, fix problems — and ask for approval before installing anything. **Always reply in the user's language.** Keep each message short: what you're about to do, then do it.
>
> **No terminal access?** If you are a chat assistant that cannot run commands on the user's computer (e.g. Gemini or ChatGPT on the web), **stop — do not attempt or coach the installation from this chat.** This skill only runs locally, inside a coding agent on the user's machine. First ask one question: how many videos? **If they just want one or two videos dubbed, skip the install entirely** — send them to https://perso.ai (the Perso Dubbing workspace does it in the browser). For folders or recurring batches, hand off in two short steps: (1) have the user install a local coding agent — easiest free option: **Antigravity**, download at https://antigravity.google/download and sign in with a Google account (if they already use Cursor, Claude Code, or Codex, that works too); (2) tell them to open it and paste this same message — this guide's URL and their request — into that agent's chat. The local agent takes over from there. Do not go through the steps below yourself.

## Goal

Get [Perso Dubbing](https://github.com/perso-ai/perso-dubbing-plugin) working so the user can say *"dub this video into English"* and it just happens. Dubbing is billed against the user's own Perso credits (within their plan's monthly limit) — the skill adds no extra fee.

## Step 1 — Node.js 18+

```
node -v
```

If missing or older than 18, install it (with the user's approval):

- **Windows:** `winget install OpenJS.NodeJS.LTS`
- **Mac:** `brew install node` (or guide the user to the LTS installer at https://nodejs.org if Homebrew is missing)

Open a fresh shell (or re-source the environment) and verify `node -v` again.

## Step 2 — Install the skill

```
npx perso-dubbing
```

The installer always installs into the shared `~/.agents/skills/` folder, plus every agent it finds on this machine, including agents it has no special support for (any `~/.<agent>/skills/` folder that already holds skills). It prints where it installed.

If your agent was not among them, install to it directly:

- You know your skills folder: `npx perso-dubbing --dir <that folder>`
- Otherwise, by your own name: `npx perso-dubbing --host <your-agent-name>` (installs to `~/.<your-agent-name>/skills/`)

If your agent loads skills at startup, tell the user to restart the app (or reload the window) once. If it has no skills feature at all, that is fine: read `~/.agents/skills/dubbing/SKILL.md` (and `srt`, `clip`, `tts` next to it) and follow it yourself; every skill is a set of `node` commands.

## Step 3 — First dub

1. Ask the user for a test video — a file path, a folder, or a YouTube URL all work.
2. Run the dub through the skill: type `/dubbing`, or handle it directly per the skill's `SKILL.md` — e.g. dub `clip.mp4` into English.
3. **API key:** on the first run, a key file opens automatically. The user gets a free-to-issue Perso API key at https://developers.perso.ai/api-keys and pastes it **into that file (not into the chat)**, saves, then you retry.
4. The result is saved next to the original file. Show the user where it is.

## Good to know

- Long/oversized videos are split, processed, and merged back automatically.
- Multiple languages in one go: dub into English, Japanese, and Spanish at once — upload happens only once.
- Interrupted runs (credits ran out, crash) save progress; the notice shows a `--resume` command that finishes only what's left.
- Troubleshooting: `node`/`npm` not found → reopen the shell; ffmpeg errors → run `npm run doctor` in the skill folder; more in the [FAQ](https://github.com/perso-ai/perso-dubbing-plugin/blob/main/FAQ.md).
