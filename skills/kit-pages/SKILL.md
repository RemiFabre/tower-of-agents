---
name: kit-pages
description: Use when answering the user, publishing a result, report, plan or question, or updating a page you own. The user reads pages, not terminals.
---

# Answer on pages

The user reads your work on local pages listed in the Session Tower, not in your terminal. Every answer, result or
question for the user goes on your page in the same turn.

## Rules
1. **One subject per page**, its name in the title. About 500 words showing; fold the rest in `<details>`, or start a
   second page linked both ways.
2. **Conclusion first.** Under the `<h1>`, one line that says where things stand: "Done: ...", "Working: ..., ready
   around 21:50", or "Needs you: <one thing>". Keep it true at every pass.
3. **Each part is a `<section id="s-...">` with an `<h2>`.** Change one section at a time; never reread the whole page.
4. **What waits on the user is a box at the top**, one per decision, ticked by you as soon as you know it is done.
5. **Label each publish:** `New: <what>` when there is something to read, `Important: <what>` when it waits on the
   user, `Quiet: <what>` for anything else (progress, fixes, "done, nothing waits on you").
6. **Never open the page in a browser.** The Tower shows it.
7. Times carry their day: `<time datetime="2027-01-01T18:31">1 Jan 18:31</time>` (the page server shows "today").
8. Keep the page's HTML in your project folder so it can be rebuilt.

## Commands
```bash
kit lp publish page.html --name my-page --label "New: the first results"
kit lp outline my-page                      # sections, what the user read, open boxes: read this, not the page
kit lp section my-page s-results --html new-section.html --label "New: results of run 2"
kit lp section my-page s-answer --html answer.html --top
kit lp needs my-page add "OK the plan, or edit it in the box" --link '#s-plan'
kit lp needs my-page done <id>
kit lp archive my-page s-old-phase          # take what is over off the page
```
Boxes the user types in (`<textarea id="...">`) save themselves; read them with `kit lp list my-page fields`.
