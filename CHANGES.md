# Changes

## Unreleased

- Review now takes its flashcards, decks and reviews from Brain, through edwind, and from nowhere else. The sample deck is gone: with no cards the view says Brain has none, and when edwind reports Brain unconfigured or out of reach it says so. Decks are Brain's (a card may be in several, or in none), "open record" opens the card in Records, and grades made while Brain cannot take them wait in the browser, shown as "N reviews waiting to send", until it can. In deck commands and `list_due`, `:all` and `:none` name the built-in filters, so decks titled `all`, `none` or `no deck` can be chosen. Reviews in the notes directory's `.reviews` logs are not migrated, and the assistant's `create_flashcard` tool is removed.
- Workbench now uses Edwin’s native mount-aware console. At the root, existing layouts and browser storage keys are unchanged. Under a path prefix, the console uses separate storage for each mount: layouts, Browser files, history, device labels, and recovery data from the old console are not migrated. Save or export important work before upgrading a prefixed deployment; pending edits from the old console are not carried over.
