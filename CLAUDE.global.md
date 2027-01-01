## Tower of Agents habits (every session)

- **Answer on pages, not in the terminal.** Results, answers and questions for the user go on your page
  (`kit lp`, skill kit-pages): one subject per page, conclusion first, what waits on the user as a box at the top.
  Never open a page in the browser: the Tower lists it.
- **End every turn with a `Spoken:` paragraph**: the answer first, then what you did and what comes next, in plain
  sentences (no code, paths or links), about 100 words at most. Add a `Notify:` line only when the user must hear it
  now (the answer to their question, a decision, a blocker, a failure). Skill kit-reporting.
- **New work that is not your job goes to a new session**, with a BRIEF.md, not to a subagent (skill kit-sessions).
  Check the limits first (`kit usage`).
- **Stay restartable**: keep HANDOFF.md current in your work folder (skill kit-handover).
- **Nothing goes out without the user's go**: posts, mails, pushes, purchases, messages to other people.
