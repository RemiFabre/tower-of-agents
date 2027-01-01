# Tower of Agents: many Claude Code sessions on a Mac

A working setup for running many Claude Code sessions at once, overnight included, and keeping up with them
without reading terminals. It grew out of a few hundred hours of daily use; this is a simplified copy of it.

Status: beta. Tested on macOS with Claude Code and Node 18+. Every server listens on 127.0.0.1 only and refuses
requests from other websites. Outside calls: every few minutes the Tower reads your plan's usage from Anthropic's API
with your own sign-in (the call behind Claude Code's `/usage`); and when a page uses Google Fonts, the page server
fetches them once and keeps a local copy.

## The ideas

1. **One secretary.** A dedicated Claude Code session is your single interface. You tell it what you want; it
   routes the request to the right session (or starts one), follows up, tests, and keeps the notes you read short.
2. **Agents start agents, as full sessions.** Not subagents: real, named, visible sessions you can talk to, wake up,
   resume and close. Each job gets its own session and a written brief, so it can be restarted from its files.
3. **Several accounts, if you have them.** A session can run on another subscription through a long-lived token kept
   in the Keychain; new sessions go to the account with the most room.
4. **Token introspection.** A status line script records the 5-hour and weekly limits after every turn, so agents
   (and you) know how many sessions can run in parallel before hitting a wall.
5. **Pages instead of terminals.** Agents answer on local web pages, one page per subject, each tied to the session
   that owns it. The Tower lists them as unread or important; boxes at the top of a page say what waits on you.
6. **Notes you read.** Each turn ends with a short `Spoken:` paragraph. A hook queues the ones that matter; the
   secretary triages them into a digest you can skim in a minute, or have read aloud.

## What is in the repo

| Folder | What it is |
|---|---|
| `tower/` | The Session Tower: a local web page (Python, no dependencies) listing every session, its state, context size, account and pages, the notes queue and the limits. |
| `secretary/` | The secretary's instructions and scripts: hooks, attention ledger, notes queue, start and rotation. |
| `pages/` | The page server (Node, no dependencies) and `lp`, the command agents use to publish and update pages. |
| `tools/` | Account picker, context size, a memory-aware queue for heavy jobs. |
| `skills/` | Claude Code skills that teach agents the habits above. |
| `docs/GUIDE.md` | The Tower, the pages and the notes, in annotated pictures. Start here. |
| `INSTALL.md` | Step-by-step install, written to be followed by your own Claude Code agent. |
| `VOICE.md` | The voice part (dictation from an earbud, notes read aloud): separate, not in this version yet. |

New here? [The picture guide](docs/GUIDE.md) shows what you will see.

## Install

Give `INSTALL.md` to a Claude Code session and ask it to install the kit; it checks each step. The short version:
clone into `~/tower-of-agents`, run `./install.sh`, start the secretary with `~/tower-of-agents/bin/kit secretary`.

## What it does not do

Some code paths for features that are not in this version (voice input, a second machine) are still there, inactive.

No voice input in this version (you type to the secretary); `VOICE.md` describes the voice part and the headset. No cloud service: pages and notes stay on your Mac.
Remote Control is off: set `KIT_REMOTE_CONTROL=1` before `kit secretary` to reach the secretary from the Claude app.
Keep-warm (typing a tiny prompt into idle sessions to keep their prompt cache) exists in the Tower but is off by
default: read your subscription's terms before switching it on.

## Licence

MIT, see `LICENSE`.
