# Changes

## Unreleased

- Workbench now uses Edwin’s native mount-aware console. At the root, existing layouts and browser storage keys are unchanged. Under a path prefix, the console uses separate storage for each mount: layouts, Browser files, history, device labels, and recovery data from the old console are not migrated. Save or export important work before upgrading a prefixed deployment; pending edits from the old console are not carried over.
