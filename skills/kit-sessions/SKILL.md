---
name: kit-sessions
description: Use when new work arrives that is not your current job, before using a subagent, before starting several agents, or when a session must be resumed, messaged or closed.
---

# Start sessions, not subagents

One session, one job, every job visible. When new work is not your current job, start a fresh Claude Code session
with a written brief instead of queueing it or handing it to an invisible subagent: the user can watch it, talk to
it, wake it later and change what it did.

## When to start one
- A different deliverable or subject, work over about 15 minutes, or work that needs its own page.
- Keep it yourself: a quick answer, a small follow-up of your own deliverable.
- A subagent only for a quick lookup whose answer goes straight into your reply.

## How
1. Check that nobody owns the subject already (ListAgents; the folder's BRIEF.md or HANDOFF.md).
2. Write `BRIEF.md` in the work folder: the goal, what is known, what to read, the rules (what needs the user's go),
   who spawned it, where to report.
3. Start it:
   ```bash
   kit spawn --title "project: deliverable" --account auto "cd ~/work/thing && claude 'Read BRIEF.md and do what it says.'"
   ```
4. Talk to it with SendMessage (Claude Code's own messages between local sessions); one message when it must act now.

## Budget
- Look at the limits first: `kit usage`. No new session on an account past 70 % of its 5-hour window or 95 % of its
  week; `--account auto` picks the one with room.
- At most 2 or 3 helpers at a time per session. Monitors, loops and crons only for work the user asked for.

## Closing
When the deliverable is done and its page read, the session writes its notes (HANDOFF.md) and is closed. Its page,
files and conversation stay; `claude --resume <id>` brings it back.
