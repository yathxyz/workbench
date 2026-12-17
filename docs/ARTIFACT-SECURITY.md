# Artifact security

An artifact card, its full-size view, and each open editor tab run the same stored artifact in separate opaque sandboxed frames.
Each artifact document sits inside a host-controlled embedding document. None can read its parent or create a popup; all use the same capability bridge. An editor tab does not start its frame until first selected.

## Executable content

- Script and style bodies may be inline, including files stored in the artifact's own version. For an external dependency, use a literal `<script src="…" integrity="…">` or `<link rel="stylesheet" href="…" integrity="…">`.
- The sole allowed CDN is `https://cdn.jsdelivr.net`. Use an exact npm version and file path, e.g. `/npm/package@1.2.3-rc.1/dist/main.js`, and one canonical SHA-256, SHA-384 or SHA-512 SRI digest of the bytes. Scoped packages and exact build metadata are supported. Tags, ranges, query strings, redirects and bare package URLs are not pins.
- Before a Workbench publisher sends its PUT, the host checks the entire proposed document without running it, including nested template contents. Unsupported declarative shadow roots and external script scheduling that would change on inlining are refused. The existing head stays intact if admission fails.
- When fetching a pin the **host browser**, not the frame or daemon, uses the exact URL with CORS, without credentials, a referrer or redirects. Admission checks the script or stylesheet media type, full digest and UTF-8 bytes before materialising them. An error names the offending dependency. The host does not reinterpret arbitrary MIME types as executable code.
- **Artifact: publish from this page** offers to fetch missing pins. **Fetch pins** reads each distinct eligible URL once. Review the exact URL and SHA-384 digest, then explicitly approve or deny publication. Approval uses those retained bytes. The review offers the pinned HTML for reuse without editing the source page or changing a fragment into a standalone document. A stale snapshot, dismissal or disconnection cannot approve a publication.
- Approved dependencies are stored by digest in the immutable artifact version, not just in the publishing browser's cache. At most eight pins, 1 MiB decoded per pin, 8 MiB decoded in total; the artifact size limit is 32 MiB. The server verifies submitted digests and limits without contacting a CDN. URL and digest remain part of the authored revision.
- The host rechecks each stored dependency against the declared pin and inlines the verified bytes. A new device with Workbench access does not need CDN access to render that publication. Legacy or directly imported documents lacking stored bytes, and unsaved blocks, can still need the exact CDN URL or a verified local cache entry. Entire boards and API responses are not cached for offline use. Pin verification needs HTTPS or a browser-trusted local context; offline publication is not queued.
- The frame permits inline script and style but no external script or stylesheet origins (not even the CDN). `connect-src 'none'` blocks Fetch and WebSocket; `webrtc 'block'` requests the browser's separate WebRTC restriction. Libraries must be self-contained. Workbench capabilities still go through their individual grants.

## Authority and consent

- A grant belongs to this device, public mount, server-provisioned board scope, immutable artifact ID, full SHA-256 revision and declared capability. The card, view and tabs share that decision, not their ports. Board JSON is not authority. Neither old short-version approvals nor old unpartitioned device approvals are imported.
- New content needs consent again. A content change invalidates pending decisions immediately, even if an edit restores the earlier bytes before the prompt is answered. Block code with ill-formed UTF-16 is rejected before hashing or execution. A block without a secure SHA-256 implementation cannot receive a grant.
- Only permission discovery may run without a grant. It describes the caller's own permissions and never advertises an undeclared capability as granted. Calls and subscriptions require authorization before the host performs the operation, including computing a subscription snapshot. The host checks revision and authority again before sending an asynchronous request or returning its data, including partial results and error text.
- A request makes a fixed host **Permissions** control available. It cannot open the modal, move focus to an answer, or open permission management. The owner opens the modal; it focuses Deny, identifies the artifact and revision, describes the requested action, and treats dismissal as denial.
- Use the artifact card's **Manage artifact permissions** button to review individual decisions for its current revision. Both the request and management dialogs are native host controls, not commands, hints or palette choices. Only trusted activation of the displayed **Allow** button can grant a capability. Management opens on **Close**; closing it or pressing Escape leaves decisions unchanged.
- Consent UI separates the artifact ID and requested action from untrusted names and target text. Control and bidirectional formatting characters are shown as escapes, not interpreted as instructions for displaying the prompt.

## Foreground actions

- Hidden panes cannot request foreground actions. An artifact tab is visible only when selected in a visible editor group. Switching away from a tab or full-size artifact view retains its frame but dismisses its pending navigation and cancels outstanding foreground calls. A visible but unfocused pane may request navigation with a grant. Keyboard handoff requires a focused host document whose active element is the visible iframe.
- The argument-free leader message can only hand control from that frame to the host leader menu, once per user-visible close. In the editor layout, the originating group stays active for the user's next command. The message is not proof of a keystroke and does not carry a host key or command. The user drives the menu.
- The embedding document's `frame-src 'none'` blocks network document destinations independently of what the child writes. The sandbox has no popup or top-navigation permission. A link can offer a fixed host control, not open a window or a consent dialog. To leave Workbench the owner reviews the full HTTP(S) address, then activates a native host confirmation. No command, key binding, named invocation or palette choice can confirm. Dismissal opens nothing. The new tab has no opener or referrer.
- An artifact's `open` is navigation, not an editing, layout or session capability. Only Graph can open directly. All other destinations, including another artifact, require a separate host **View request** decision before they open or execute.
- The host validates the descriptor's shape before authorization and resolves the destination only after authorization. A valid, authorized submission gets a receipt, not a lookup result or the owner's decision. It does not disclose file existence, readability or contents. Pending navigation requests expire and are cleared on withdrawal of authority.
- Submitting a request cannot edit a file, create or migrate a buffer, change the board layout, attach a session viewer, resize a terminal or mark output read. If opening a destination requires any of those effects, the owner must choose to open it.

## Admission and storage

- The host validates and bounds call envelopes and payloads before queuing them. Pending decisions coalesce only for the same artifact, revision and capability. Outstanding calls, subscriptions and retained arguments are bounded; watches have their own capacity. Failures, cancellation and timeouts release their reservations.
- Artifact and DB requests require server-valid IDs (1–64 ASCII letters, digits, underscores or hyphens) before route construction. These reads and writes never follow redirects. An imported card with an invalid ID is not run.
- Artifact documents must be bounded JSON. Limits apply to the merged document and the aggregate artifact store before mutation. Rejection leaves the last savable value intact; an underscore-prefixed document key is user data, not a runtime field.

## Mail frames

- An HTML mail part (`web/cards/mail.ts`) is hostile markup and runs no script. It uses the artifact embedding document (`frame-src 'none'`) around an inner frame with an empty `sandbox` and `MAIL_CSP`, which allows inline style and `data:` images and fonts and no network at all.
- The host parses the mail only in an inert template document, including template contents, and removes every `link`, `meta http-equiv`, `base` and nested frame (`iframe`, `frame`, `frameset`, `object`, `embed`, `portal`, `fencedframe`), every SVG `set` or `animate` of `href` or `xlink:href`, every `href` and `xlink:href` on any element in any namespace, and every `action` and `formaction`. It removes nothing else; the sandbox and policy stop scripts, handlers, remote images, CSS loads, forms and refresh. Every link target (except on `link` and `base`) is collected before anything is removed and returned to the host in document order, `href` before `xlink:href`.
- A part over 2,097,152 code units or an ill-formed string is refused. The frame gets the exact string that was checked: the stripped tree with the policy head, serialised. It is refused unless parsing it inertly and serialising again gives the same string and a second strip changes nothing but the policy head.
- Only prepared mail can be mounted. UI check 7812 mounts the pane directly with a loopback receiver: no request reaches it, with or without the strip.

## Known limits

- The suite’s Chromium 153.0.8010.12 reports `webrtc` as an unrecognized CSP directive. Its loopback receiver observed STUN traffic from the sandbox despite `webrtc 'block'`. Do not rely on zero network egress in this build. Workbench does not substitute a JavaScript shim. Firefox and WebKit were not exercised by this suite.

- Integrity identifies bytes; it does not vouch for a library. Authoring a pin or reading a legacy pin without stored bytes can disclose its URL to the CDN. Artifact pins do not pin the application shell.
- The visibility check does not account for occlusion or clipping.
- Request timing can still be observed through `busy` at admission.
- Host work before admission is not fully bounded: parsing the source document and reparsing its owning block still cost work even if loading is refused.
- Artifact documents are still stored inside the size-limited board file; per-artifact limits do not reserve space for other board edits.
