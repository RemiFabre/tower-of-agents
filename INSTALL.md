# Installing Tower of Agents (written for a Claude Code agent)

You are installing this kit for the user on their Mac. Follow the steps in order, check each one, and tell the user
plainly what worked and what did not. Every server listens on 127.0.0.1. Outside calls: the Tower reads the plan's usage
from Anthropic's API with the user's own sign-in (what `/usage` does), and the page server fetches Google Fonts once
when a page asks for them.

## 0. Before you start
- macOS, Claude Code installed and signed in: `claude --version`, `claude auth status`.
- Node 18 or later, tmux and Python 3: `node -v`, `tmux -V`, `python3 -V` (missing: `brew install node tmux`).
- The kit is cloned at `~/tower-of-agents` (the scripts expect that place): `git clone <repo url> ~/tower-of-agents`.
- Read `README.md` (what the kit is) and tell the user, before running anything, what `install.sh` changes (step 1).

## 1. What install.sh changes
- `~/.claude/settings.json`, after a dated backup next to it: five hooks (Stop, UserPromptSubmit, Notification,
  SessionStart on compact, PostCompact) and the status line, only if there is none yet. Existing hooks stay.
- `~/.claude/CLAUDE.md`: the kit's habits (`CLAUDE.global.md`), appended between `<!-- tower-of-agents begin -->` and
  `<!-- tower-of-agents end -->`. These apply to every session: pages, the `Spoken:` paragraph, sessions over subagents.
- `~/.claude/skills/kit-*`: five skills, as links into the kit.
- `~/.local/bin/kit` (and `~/.local/bin/claude`, linked to your claude if it is not there already).
- State folders inside the kit (ignored by git): keep-warm off, new sessions windowless, one account named `main`.
- Then it starts the Tower (http://localhost:7788) and the page server (http://127.0.0.1:7795) in a tmux session.

## 2. Install
```bash
cd ~/tower-of-agents && ./install.sh
```
Check both servers answer:
```bash
curl -s -o /dev/null -w 'tower %{http_code}\n' http://127.0.0.1:7788/
curl -s -o /dev/null -w 'pages %{http_code}\n' http://127.0.0.1:7795/
```
If `kit` is not found, `~/.local/bin` is not on the PATH: add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc`.

## 3. Check each piece (about 10 minutes)
1. **Pages.** Write a small HTML page (an `<h1>`, one `<section id="s-test"><h2>Test</h2><p>Hello</p></section>`),
   then `kit lp publish <file> --name kit-test --label "New: test page"` and `kit lp outline kit-test`.
2. **Tower.** Ask the user to open http://localhost:7788: the Pages button (top right) shows 1, and opens the list with
   "kit-test" as unread. `docs/GUIDE.md` shows every part of the Tower in pictures: point the user to it.
3. **A session.** `mkdir -p ~/kit-test && kit spawn --title "kit: test" "cd ~/kit-test && claude 'Say hello in one line, then end with a Spoken: paragraph.'"`.
   It prints `tmux=<name>`. The first start in a folder stops at Claude Code's folder trust question: answer it in
   its terminal (`kit attach <name>` in a terminal window; close that window when done, the session keeps running). Then check that the Tower lists the session and that
   `kit ledger` shows its turn.
4. **The secretary.** `kit secretary`. The first time, Claude Code asks 2 questions in the secretary's terminal: trust
   its folder, and accept that it runs with permissions skipped (section 4). These are the user's to answer: open the
   terminal with `kit attach <its tmux name>` (shown by `kit status`) and let the user answer; until then the Tower says
   the secretary is missing. Then the user types requests into that terminal. Its instructions: `secretary/secretary/CLAUDE.md`.
   Remote Control (reaching it from the Claude app) is off; `KIT_REMOTE_CONTROL=1 kit secretary` turns it on.
5. **Limits.** After any turn, `kit usage` prints the 5-hour and weekly figures.
6. **Notes.** `kit note --from test "This is a test note."`: it shows under Voice notes in the Tower.
Clean up: close the test session from the Tower (the × on its row), `kit lp retire kit-test`, `rm -r ~/kit-test`.

## 4. Tell the user about permissions
- The secretary starts with `--dangerously-skip-permissions`, so it can run the kit's scripts without stopping.
  To change that, edit the `claude` line in `secretary/scripts/mac/secretary/start_secretary.sh`.
- Claude Code asks once, the first time a session runs with skipped permissions, to accept that mode; the user
  answers it. Sessions you start in a new folder also ask once to trust the folder.
- Sessions started with `kit spawn` run the command you give them: add `--dangerously-skip-permissions`, or an
  allow list, only with the user's agreement. A session that stops on a permission prompt at night waits until morning.
- With iTerm windows (not the default), macOS asks once to let the terminal control iTerm and System Events.

## 5. Optional
- **More accounts:** `kit account add <id>` (the user signs in with that account in the browser; the token goes to
  the Keychain), then `kit spawn --account auto ...` picks the account with the most room.
- **Keep-warm** (a tiny prompt typed into idle sessions before their prompt cache expires): off. Read your plan's
  terms first; `~/tower-of-agents/tower/bin/tower keepwarm on` switches it on.
- **Regions** of the Map of pages: edit `tower/regions.json`.

## 6. Voice (separate)
See `VOICE.md`: talking to the secretary through an earbud and hearing the notes. Not installed by this script.

## 7. When something fails
- Tower: `tower/logs/server.log`. Page server: `~/tower-of-agents/tower/bin/tower-service log pages`.
- Hooks and notes: `secretary/runtime/secretary/secretary.log`.
- Ports 7788 or 7795 taken: set `TOWER_PORT`, `TOWER_SITE_PORT` and `LP_SERVER` before `kit start`.

## 8. Uninstall
`~/tower-of-agents/uninstall.sh` takes out the hooks, status line, skills and habits, and stops the servers. Pages and notes
stay in the kit's state folders until the folder is deleted.
