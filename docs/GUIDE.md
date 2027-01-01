# Tower of Agents in pictures

A tour of what you see once the kit is installed. The pictures come from a test install with made-up sessions and
pages. The red numbers on each picture match the numbered lines under it.

## 1. The Tower: every session on one screen

Open http://localhost:7788. Each strip is one Claude Code session running on this Mac.

![The Tower, with its sessions](img/tower.png)

1. **Go to secretary.** Brings the secretary's terminal forward. You type what you want there; it starts the right
   session, or passes the request to the one already on it.
2. **A session.** Its title, its folder, its state (idle, working, waiting on you) and the last line it wrote. You
   rarely need to open its terminal.
3. **Pages.** Everything the sessions wrote for you. The count turns red when a page waits on you.
4. **Your plan's limits.** How much of the 5-hour window and of the week is used, and the pace: at 88 % pace, the
   week's quota runs out before it resets.
5. **Notes.** Short messages from the sessions, when something needs your attention.
6. **Close a session.** It asks first if the session is in the middle of something.

## 2. The Pages list

Agents answer on pages, not in terminals. The Pages button opens this list: unread pages first.

![The Pages list](img/pages.png)

1. **Unread.** Red ("Important") means the page waits on you; gray ("New") means something new to read.
2. **Mark read** without opening it.
3. **Projects.** Show only one project's pages.
4. **Search** across every page.

## 3. A page

Each page starts with where things stand, then what waits on you.

![A page with a box to tick](img/page.png)

1. **Where it stands**, in one line: "Needs you", "Working", "Ready since" or "Done at".
2. **Waits on you.** Tick the box once it is done, or answer in the page; the session that owns the page is told. On
   later visits, the page marks what changed since you last read it and folds what you already read.

## 4. Notes

![The notes panel](img/notes.png)

1. **A note:** which session sent it, when, and what it says.
2. **Open its page.**
3. **Go to the session** that sent it.
4. **Clear what's outdated:** the secretary marks read the notes that are no longer current, with a reason for each.

## A day with it

1. Tell the secretary what you want, in one or two sentences.
2. It starts a session with a written brief (`kit spawn`), or passes the request to the session already on it.
3. The session works, answers on its page, and ends each turn with a short `Spoken:` summary. A `Notify:` line, used
   only when it needs you, becomes a note.
4. You read the red and gray pages, tick what you decided, and get on with your day.
