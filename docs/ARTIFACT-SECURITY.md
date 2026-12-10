# Artifact security

An artifact card, its full-size view, and each open editor tab run the same stored artifact in separate opaque sandboxed frames.
None can read the parent document; all use the same capability bridge. An editor tab does not start its frame until first selected.

## Authority and consent

- A grant belongs to this device, this board, one immutable artifact ID, one content revision and one declared capability. The card, view and tabs share that decision, not their ports. Board JSON is not authority: grants found in a loaded or adopted board are discarded, not imported.
- New content needs consent again. A content change invalidates pending decisions immediately, even if an edit restores the earlier bytes before the prompt is answered. Block code with ill-formed UTF-16 is rejected before hashing or execution.
- Only permission discovery may run without a grant. It describes the caller's own permissions and never advertises an undeclared capability as granted. Calls and subscriptions require authorization before the host performs the operation, including computing a subscription snapshot. The host checks revision and authority again before sending an asynchronous request or returning its data, including partial results and error text.
- A request makes a fixed host **Permissions** control available. It cannot open the modal, move focus to an answer, or open permission management. The owner opens the modal; it focuses Deny, identifies the artifact and revision, describes the requested action, and treats dismissal as denial.
- Use the artifact card's **Manage artifact permissions** button to review individual decisions for its current revision. Both the request and management dialogs are native host controls, not commands, hints or palette choices. Only trusted activation of the displayed **Allow** button can grant a capability. Management opens on **Close**; closing it or pressing Escape leaves decisions unchanged.
- Consent UI separates the artifact ID and requested action from untrusted names and target text. Control and bidirectional formatting characters are shown as escapes, not interpreted as instructions for displaying the prompt.

## Foreground actions

- Hidden panes cannot request foreground actions. An artifact tab is visible only when selected in a visible editor group. Switching away from a tab or full-size artifact view retains its frame but dismisses its pending navigation and cancels outstanding foreground calls. A visible but unfocused pane may request navigation with a grant. Keyboard handoff requires a focused host document whose active element is the visible iframe.
- The argument-free leader message can only hand control from that frame to the host leader menu, once per user-visible close. In the editor layout, the originating group stays active for the user's next command. The message is not proof of a keystroke and does not carry a host key or command. The user drives the menu.
- An artifact's `open` is navigation, not an editing, layout or session capability. Only Graph can open directly. All other destinations, including another artifact, require a separate host **View request** decision before they open or execute.
- The host validates the descriptor's shape before authorization and resolves the destination only after authorization. A valid, authorized submission gets a receipt, not a lookup result or the owner's decision. It does not disclose file existence, readability or contents. Pending navigation requests expire and are cleared on withdrawal of authority.
- Submitting a request cannot edit a file, create or migrate a buffer, change the board layout, attach a session viewer, resize a terminal or mark output read. If opening a destination requires any of those effects, the owner must choose to open it.

## Admission and storage

- The host validates and bounds call envelopes and payloads before queuing them. Pending decisions coalesce only for the same artifact, revision and capability. Outstanding calls, subscriptions and retained arguments are bounded; watches have their own capacity. Failures, cancellation and timeouts release their reservations.
- Artifact documents must be bounded JSON. Limits apply to the merged document and the aggregate artifact store before mutation. Rejection leaves the last savable value intact; an underscore-prefixed document key is user data, not a runtime field.

## Known limits

- External scripts are not pinned: an artifact revision does not cover changes to those scripts.
- The visibility check does not account for occlusion or clipping.
- Request timing can still be observed through `busy` at admission.
- Host work before admission is not fully bounded, including inline file expansion and block reparsing.
- Artifact documents are still stored inside the size-limited board file; per-artifact limits do not reserve space for other board edits.
