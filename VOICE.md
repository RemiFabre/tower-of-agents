# Voice: talk to the secretary, hear the notes (separate, optional)

Not in this version of the repository, but the most comfortable way to use the setup: you talk instead of typing,
away from the screen, and the notes come back as speech. This page says what it gives and what it takes.

## What it gives
- **Dictate from anywhere in the house.** A double press on the earbud starts a recording; when you stop, the
  transcript goes to the secretary, which routes it like a typed request. Your dictated words count as your own turn
  in the session that receives them, so a spoken "go" is a real go.
- **Notes you can hear.** The notes queue (the Voice notes panel of the Tower) can be read aloud, each agent in its own
  voice: one press plays the next note, another pauses. Most of the time you will still read them; hearing them is for
  when you are away from the screen.
- **Urgent things only.** Silence means success: the secretary speaks on its own only for a problem or a decision.

## The headset
Open earbuds you can keep on all day, with buttons a Mac can read: the setup was built and tested with the
[Shokz OpenFit 2+](https://shokz.com/products/openfit2plus). A small macOS app registers as the "Now Playing" app so
the presses reach it (single, double, triple press), and the earbud microphone records the dictation.

## The pieces
1. The button app and a gesture router (press patterns to actions).
2. A recorder and a local speech-to-text model, so your speech never leaves the Mac.
3. A delivery script that types the transcript into the target session, verbatim, under a line saying it was
   dictated.
4. A local text-to-speech voice for the notes.

## Until it is in the repository
- macOS Dictation (press the microphone key) works in the secretary's terminal: dictate, then press Enter.
- `say "$(cat ~/tower-of-agents/secretary/runtime/secretary/inbox/<note>.txt)"` reads a note aloud with the system voice.

Privacy: dictations are private by nature. Keep recordings and transcripts out of any repository (the original
setup blocks them with a commit hook).
