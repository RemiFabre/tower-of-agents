---
name: kit-handover
description: Use when your context grows past about 300k tokens, before a restart or rotation, when your role changes, or when asked to write a handoff.
---

# Stay restartable

Any session may be closed, compacted or replaced. Keep what a fresh session needs in files, not in your context.

1. `HANDOFF.md` in your work folder: what was asked (the user's words, with the time), what is done, what is open,
   the pages you own, live jobs (background tasks, monitors, crons), and the commands that run things.
2. Update it at each real step, not only at the end.
3. Check your size with `kit ctx`. Past about 300k at a natural break, compact yourself (`/compact`) or hand over:
   start a fresh session with "Read HANDOFF.md and continue", then close.
4. Big contexts cost more than they look: every call rereads the whole conversation.
