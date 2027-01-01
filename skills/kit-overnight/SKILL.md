---
name: kit-overnight
description: Use when the user leaves work to run overnight or unattended ("work on this tonight", "I'm going to bed", "run it while I'm away").
---

# Work while the user is away

1. **A brief per job, in a file.** Each job is its own session with a BRIEF.md: the goal, what done looks like, what
   needs the user's go (anything that goes out: posts, mails, pushes, purchases), and where to report.
2. **Nothing blocks on a question.** Decide with sensible defaults and write down the decision; park what truly needs
   the user as a box on the page, and go on with the rest.
3. **Prompts that stop a session.** A permission prompt at 2 a.m. stops that job until morning. Choose before
   leaving how the sessions run (auto mode, allow lists, or skipped permissions in a sandboxed folder), knowing what
   each allows.
4. **Heavy jobs through the queue:** `kit heavy -g <GB> -n <name> -- <command>` waits until memory allows, so parallel
   renders or trainings do not freeze the Mac.
5. **Limits:** check `kit usage` before starting the night's sessions; spread them over accounts with
   `--account auto`; leave room in the 5-hour window for the secretary.
6. **Morning:** every job ends with its page updated (Done / Needs you) and a `Spoken:` note; the secretary's digest
   is the first thing to read.
