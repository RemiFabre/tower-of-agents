---
name: kit-reporting
description: Use when ending any turn, answering a question of the user, or about to ask the user something or say "done".
---

# End every turn with a note

The Stop hook reads the end of your last message. The secretary decides what reaches the user as a note.

1. Answer on your page first (kit-pages).
2. End the message with a paragraph starting `Spoken:`: the answer in the first sentence, then what you did and
   what comes next. Plain sentences, no code, paths, links or tables, about 100 words at most.
3. Add a line `Notify: <one sentence>` only when the user must hear it now: the answer to a question they asked, a
   decision only they can take, a blocker, a failure or a risk. Never for routine progress or "done".
4. Never claim "fixed" or "works" without having seen it work; say what you did not check.
