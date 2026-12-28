// The board's data model, shared by the page (app.ts) and the browser suites (tests/): types only.
// Ambient (no import or export at the top level): every name here is global to web/ and tests/. app.ts's classes
// (PtyBackend, AcpBackend, TextDoc, Rpc ...) live inside its wrapper function, so the shapes other code relies on are
// written here as interfaces those classes can `implements`. Names avoid lib.dom's globals (Node, Text, Range ...).

// ---- JSON and small helpers

/* Any value JSON can carry (artifact db documents, ACP payloads, tool results). */
type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };
/* A JSON object. */
type JsonObject = { [k: string]: JsonValue };
/* A card rectangle as a perspective snapshot stores it: [x, y, w, h]. */
type BoardRect = [number, number, number, number];
/* The camera: world offset and zoom (S.cam, S.views[name], G.cam). */
interface Cam { x: number; y: number; z: number }
/* A point in world or screen space. */
interface BoardPoint { x: number; y: number }
/* A width and height (prePack, fit). */
interface BoardSize { w: number; h: number }

// ---- the persisted board: S (app.ts line 29)

/* Every node kind on the board (the `kind` tag of BoardNode). */
type NodeKind = 'term' | 'buffer' | 'ref' | 'acp' | 'frame' | 'artifact' | 'web' | 'sketch' | 'image' | 'pdf' | 'ghost';

/* The persisted board from /api/board (v 5; a reset writes {"v":0}). Only runtime records reserve _-prefixed fields. */
interface Board {
  v: number;
  boardId?: string;                    // stored board generation; the server supplies the configured-board scope separately
  nodes: Record<string, BoardNode>;
  edges: Edge[];
  strokes: Stroke[];
  shapes: Shape[];
  views: Record<string, Cam>;          // saved camera bookmarks by name
  cam: Cam;
  fresh?: boolean;                     // a board just seeded, not yet touched
  // view keys: stripped on save (VIEW_KEYS), kept per device in BoardViewState
  focusTabs?: string[];
  persp?: PerspName;
  manual?: PerspSnapshot;              // the manual layout, saved while a derived perspective shows
  // UI state
  treeW?: number;
  tree?: boolean;                      // the outline sidebar is open
  treeClosed?: Record<string, boolean>;
  paneW?: number;
  meshW?: number;
  side?: boolean;                      // the side pane is open
  sideTab?: 'term';
  docks?: Record<string, boolean>;
  theme?: BoardTheme;
  view?: ViewName;
  edPage?: string;                     // the page the editor view shows
  rgBookmarks?: Record<string, string>; // navigator bookmarks: letter -> key
  noOverlap?: boolean;
  leader?: LeaderName;
  modeToastShown?: boolean;
  dockTerm?: TermNode;                 // the dock terminal (id 'dock'); never in nodes
}

/* The colour scheme setting. */
type BoardTheme = 'light' | 'dark' | 'auto';
/* The registered top-level views, in the same vocabulary as the standalone key table. */
type ViewName = 'canvas' | 'ranger' | 'graph' | 'editor' | 'editor-layout' | 'image' | 'outline' | 'tasks' | 'records' | 'review' | 'agents' | `artifact:${string}`;
/* A leader key name (LEADERS, line 7721). */
type LeaderName = 'C-SPC' | 'C-M-SPC' | 'F1';
/* A perspective: the manual layout or one derived from the host (PERSP). */
type PerspName = 'manual' | 'process' | 'fs' | 'tag' | 'journal' | 'link';

/* Fields every node has, whatever its kind. */
interface BoardNodeBase {
  id: string;
  kind: NodeKind;
  name: string;
  x: number; y: number; w: number; h: number;
  in?: string | null;                  // the folder (frame) holding it
  order?: number;                      // position among its folder's items
  tags?: string[];
  hostUrl?: string;                    // the host it runs on ('' or absent: the serving daemon)
  adopted?: boolean;                   // borrowed session, not one started by this card
  prePack?: BoardSize;                 // its size before a pack folder resized it
  preTile?: { w: number; h: number; dx?: number; dy?: number };
  tile?: TileSlot | null;
  tfact?: number;                      // its share of a tile split
  spawnFrom?: string;                  // the node it was spawned from
  agg?: string;                        // the aggregator folder that holds its spawns
  snap?: string;                       // a page's cached first lines
  _spawn?: unknown;                    // transient spawn hints; never saved
  _pk?: BoardPoint & BoardSize;        // transient pack bookkeeping; never saved
}
/* Where a card sits in a tile folder's split. */
interface TileSlot { axis: 'x' | 'y' | null; avail: number; first?: boolean }

/* A shell card runs a PTY on the hub. */
interface TermNode extends BoardNodeBase {
  kind: 'term';
  backend: 'pty';
  cmd?: string; cwd?: string; env?: Record<string, string>; shell?: string;
  _attach?: string;                    // transient Agents pane spawn; never a board card
  _fg?: string;                        // live foreground command, never saved
  _cwdLive?: string;                   // live cwd reported by the PTY, never saved
  sessionAttachment?: BoardSessionAttachment | null;
}
/* A page (kind 'buffer'): its file in edwind (buf), edited in Edwin frames; a page not yet migrated, or on a board without edwind, keeps its Markdown in text. */
interface PageNode extends BoardNodeBase {
  kind: 'buffer';
  text?: string;
  anchors?: PageAnchor[];
  buf?: string;                        // its edwind buffer id, e.g. notes/x.md
  reopenExisting?: true;               // undo restores the card, not a missing file
  artifactOf?: string;                 // the artifact card it is the source of
}
/* A named position in a page. */
interface PageAnchor { id: string; label?: string | null; pos: number; quote?: string; prefix?: string }
/* A reference card: an excerpt pinned from another node. */
interface RefNode extends BoardNodeBase {
  kind: 'ref';
  text: string;
  src: { node: string; aid?: string; line?: number; lines?: number; page?: number; prefix?: string; suffix?: string };   // page, prefix, suffix: a quote from a PDF (W3C TextQuoteSelector)
  srcLabel: string;
}
/* An ACP agent card: a session of an agent the hub runs. */
interface AcpNode extends BoardNodeBase {
  kind: 'acp';
  agent: string;
  cwd: string;
  sessionAttachment?: BoardSessionAttachment | null;
}
/* An undone removal binds the card to this incarnation; null means none was identified. */
interface BoardSessionAttachment {
  epoch: number;
  host: string;                        // ACP source or serving host (empty for a routed PTY)
  hostUrl?: string;                    // identity check only; never used to open a transport
}
/* A folder (kind 'frame'): holds items through their `in`; derived folders come from a perspective. */
interface FrameNode extends BoardNodeBase {
  kind: 'frame';
  mode: FrameMode;
  shape: 'folder' | 'box' | 'round';
  packed?: boolean; prevMode?: FrameMode; openW?: number; openH?: number;
  fit?: BoardSize; packScale?: number; mfact?: number; aspect?: string | number;
  owner?: string;                      // the shell a spawn-lineage folder belongs to
  host?: FolderHost;                   // a host folder's host
  derived?: FrameDerived;
  tag?: string;                        // tag folders
  fsHost?: string; fsPath?: string; fsListed?: boolean;      // fs folders
  mount?: boolean | string; linkTitle?: string;
  suspended?: boolean; buried?: boolean | number;
}
/* How a folder lays out its items. */
type FrameMode = 'free' | 'pack' | 'tile' | 'stack';
/* Which perspective made a derived folder. */
type FrameDerived = Exclude<PerspName, 'manual'>;
/* The host a host folder stands for (a copy of a Host). */
interface FolderHost { name?: string; url?: string; token?: string }
/* An artifact card: a sandboxed HTML page with capabilities and a small database. */
interface ArtifactNode extends BoardNodeBase {
  kind: 'artifact';
  html?: string; head?: string;
  versions?: ArtifactVersion[];
  url?: string;
  capabilities: Record<string, object>;
  db: { docs: Record<string, unknown> };
  file?: string; fileMtime?: number;   // an artifact opened from a file
  block?: { page: string; id: string }; // a block torn out of a page
  meta?: unknown;
  _poll?: number | null; _dbT?: number; _dbErr?: number;
}
/* One published version of an artifact. */
interface ArtifactVersion { sha: string; at: string }
/* A web card: an iframe on a URL. */
interface WebNode extends BoardNodeBase { kind: 'web'; url: string }
/* A sketch card: ink only, its strokes carry its id as owner. */
interface SketchNode extends BoardNodeBase { kind: 'sketch' }
/* Image cards show a stored blob or an image embedded in a saved board. */
interface ImageNode extends BoardNodeBase {
  kind: 'image';
  blob?: string;                       // sha256 of the stored image
  src?: string; mime?: string; iw?: number; ih?: number;
  at?: { node: string; page: number; y: number };   // a peek: the PDF card, page (from 1) and point (PDF units from the top) it shows
}
/* A PDF card (F-A40): a file on the serving host (`path`), stored bytes (`blob`) or an existing inline PDF (`src`). */
interface PdfNode extends BoardNodeBase {
  kind: 'pdf';
  path?: string; blob?: string; src?: string;
  pos?: { page: number; y: number };   // the reading position, shared like a bookmark: page from 1, fraction of it scrolled past
  pages?: number;                      // the page count, once known
}
/* A ghost: a perspective's stand-in for a file, page, or another copy of a card. */
interface GhostNode extends BoardNodeBase {
  kind: 'ghost';
  ghost: true;
  order: number;
  alias?: string;                      // the real node it mirrors
  meta?: string;
  path?: string; dir?: boolean; link?: string | null; host?: string; // host: a host url, not a FolderHost
  mount?: boolean | string; nlink?: number; ino?: number; dev?: number; hardlink?: string; // hardlink: the ghost of the same inode's first name
  journalDay?: string; noteId?: string; linkTitle?: string;
}
/* Any node on the board: a union tagged on `kind`. */
type BoardNode = TermNode | PageNode | RefNode | AcpNode | FrameNode | ArtifactNode | WebNode | SketchNode | ImageNode | PdfNode | GhostNode;
/* The node type for one kind, e.g. NodeOfKind<'frame'> is FrameNode. */
type NodeOfKind<K extends NodeKind> = Extract<BoardNode, { kind: K }>;
/* What addNode takes: a kind and any of that kind's fields (the rest get defaults). */
type BoardNodeInit = { [K in NodeKind]: Partial<NodeOfKind<K>> & { kind: K } }[NodeKind];

/* A link between two nodes. Perspective edges (persp: true) are rebuilt, never saved. */
interface Edge { id: string; from: string; to: string; type: EdgeType; persp?: boolean }
/* What an edge means. */
type EdgeType = 'spawn' | 'pipe' | 'ref' | 'symlink' | 'hardlink';
/* An ink stroke: perfect-freehand points [x, y, pressure]. */
interface Stroke { id: string; color: string; size: number; sim: boolean; owner: string | null; aid?: string; pts: [number, number, number][]; _d?: string }
/* The drawn shapes (v19). */
type ShapeType = 'rect' | 'diamond' | 'ellipse' | 'arrow' | 'text';
/* A drawn shape: a box (rect, diamond, ellipse, text) or an arrow, which has its ends and the cards they are bound to. */
type Shape = BoxShape | ArrowShape;
interface ShapeBase {
  id: string; color: string; seed: number;
  text?: string; in?: string | null;
  x1?: number; y1?: number; x2?: number; y2?: number;
  a?: ShapeBinding | null; b?: ShapeBinding | null;
}
interface BoxShape extends ShapeBase { type: Exclude<ShapeType, 'arrow'>; x: number; y: number; w: number; h: number }
/* An arrow drawn by hand keeps the box it was started with; one made by a tool or the seed has only its ends. */
interface ArrowShape extends ShapeBase { type: 'arrow'; x?: number; y?: number; w?: number; h?: number }
/* An arrow end bound to a card, at an offset from its corner. */
interface ShapeBinding { id: string; dx: number; dy: number }

// ---- perspectives and per-device view state

/* A saved arrangement: each node's folder, rectangle and order, plus the folders themselves (S.manual). */
interface PerspSnapshot {
  in: Record<string, string | null>;
  pos: Record<string, BoardRect>;
  order: Record<string, number>;
  frames: Record<string, FrameNode>;
}
/* A place the ring remembers: 'view:X', 'tab:ID' or 'persp:X'. */
type PlaceKey = string;
/* Device view settings for one board. */
interface BoardViewState {
  view?: ViewName;
  focusTabs: string[]; persp: PerspName; perspCams: Partial<Record<PerspName, Cam>>;
  ring: PlaceKey[]; overlay: string[];
}

// ---- live: the runtime side of each card (const live, line 30; mountNode line 2139, mountFrame line 1527)

/* What a card's runtime holds: its DOM, its terminal or editor, its backend, timers and caches. Keyed by node id, plus 'dock' and 'plans'. */
interface LiveEntry {
  // DOM
  el: HTMLElement;
  hdr?: HTMLElement | null;            // null for the dock
  body?: HTMLElement;
  lod?: HTMLElement;                   // the zoomed-out stand-in
  ink?: SVGSVGElement; inkLines?: SVGElement;
  backlinks?: HTMLElement & { _sig?: string };
  revive?: HTMLButtonElement;
  logEl?: HTMLElement;
  ta?: HTMLTextAreaElement;
  notice?: HTMLElement;
  urlInput?: HTMLInputElement;
  note?: HTMLElement;
  img?: HTMLImageElement;
  pdf?: PdfLive;                       // a PDF card's document and pages
  // runtime objects
  term?: XtermTerminal;
  fit?: XtermFitAddon;
  ro?: ResizeObserver;
  backend?: CardBackend;
  viewerVisible?: () => boolean;        // mounted borrowed viewer; not proof of session identity
  frame?: HTMLIFrameElement | EdwinFrame | null; // an iframe on artifact and web cards, an Edwin frame on pages
  // artifact bridge
  port?: MessagePort | null;
  hello?: boolean;
  blockCode?: string;
  // Edwin pages
  host?: HTMLElement;                  // the element the Edwin frame mounts in
  snap?: HTMLElement;                  // the snapshot shown before the replica opens
  off?: HTMLElement;
  chips?: HTMLElement;
  buf?: EdwinBuffer | null;
  open?: Promise<EdwinBuffer | null> | null;
  overlayQueued?: boolean;
  // agent cards
  busy?: boolean;
  ctl?: AbortController | null;
  // timers
  fitNow?: () => void;
  fitT?: number; busyT?: number; helloT?: number;
  // caches
  _doc?: { ver: number; doc: BoardTextDoc };
  _blocks?: { ver: number; blocks: unknown[] };
}
/* A PDF card's runtime: the document, a box per page, and the scroller that holds them. */
interface PdfLive {
  doc: PdfJsDocument | null;
  load: Promise<PdfJsDocument | null> | null;
  task?: PdfJsLoadingTask | null;      // pdf.js's loading task: destroying it lets go of the document and its worker
  err: string;
  errBitmap?: number;                  // the page whose bitmap retry can clear this error
  scroll: HTMLElement;                 // the card body's scroller (.pdf-pages), which takes the keyboard
  pages: PdfPageLive[];
  w: number;                           // the page width in CSS px the boxes were laid out for
  texts: (string | null)[];            // each page's text, once read
  posT?: number;                       // the reading position's save timer
}
interface PdfPageLive {
  i: number;                           // from 0
  page: PdfJsPage | null;
  el: HTMLElement;
  pw: number; ph: number;              // the page's size in PDF units
  canvas: HTMLCanvasElement | null; r: number;   // the drawn bitmap and its pixels per PDF unit
  task: PdfJsRenderTask | null; taskR?: number;  // the bitmap being drawn and its pixels per PDF unit
  textReady?: Promise<void>;           // the text layer, once its spans are in
  textTask?: PdfJsTextTask | null;      // null once the current layer settles
  text: HTMLElement | null; links: HTMLElement | null; used: number;
}
// pdf.js (vendor/pdfjs/pdf.min.mjs, loaded on demand): the part of its API the pdf card uses.
interface PdfJsLib {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(src: { url?: string; data?: Uint8Array; enableXfa?: boolean; stopAtErrors?: boolean; cMapUrl?: string; cMapPacked?: boolean }): PdfJsLoadingTask;
  TextLayer: new (o: { textContentSource: unknown; container: HTMLElement; viewport: PdfJsViewport }) => PdfJsTextTask;
  version: string;
}
interface PdfJsLoadingTask { promise: Promise<PdfJsDocument>; destroy(): Promise<void> }
interface PdfJsTextTask { render(): Promise<void>; cancel(): void }
interface PdfJsDocument {
  numPages: number;
  getPage(n: number): Promise<PdfJsPage>;
  getDestination(name: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
  getMetadata(): Promise<{ info?: { Title?: string } }>;
}
interface PdfJsPage {
  getViewport(o: { scale: number }): PdfJsViewport;
  render(o: { canvasContext: CanvasRenderingContext2D; viewport: PdfJsViewport }): PdfJsRenderTask;
  getTextContent(): Promise<{ items: { str?: string; hasEOL?: boolean }[] }>;
  streamTextContent(): unknown;
  getAnnotations(): Promise<{ subtype: string; rect: number[]; dest?: unknown; url?: string }[]>;
}
interface PdfJsViewport { width: number; height: number; scale: number; convertToViewportPoint(x: number, y: number): number[] }
interface PdfJsRenderTask { promise: Promise<void>; cancel(): void }
/* xterm's Terminal, from the vendored bundle. */
type XtermTerminal = InstanceType<Vendor['Terminal']>;
/* xterm's FitAddon, from the vendored bundle. */
type XtermFitAddon = InstanceType<Vendor['FitAddon']>;
/* A page's text state (pageState): a TextDoc over the replica text, or over the node's text on a read-only page. */
type PageViewState = { doc: BoardTextDoc };
/* A line-indexed view of a string (class TextDoc, line 6191). */
interface BoardTextDoc {
  text: string; length: number;
  readonly starts: number[]; readonly lines: number;
  line(k: number): BoardTextLine;
  lineAt(pos: number): BoardTextLine;
  sliceString(a: number, b?: number): string;
  toString(): string;
}
/* One line of a BoardTextDoc. */
interface BoardTextLine { from: number; to: number; text: string; number: number }

// ---- backends (PtyBackend, AcpBackend)

/* What a card's backend offers; code calls the optional members after checking for them. The classes `implements` it. */
interface CardBackend {
  input(d: string): void;
  resize?(cols: number, rows: number): void;
  dispose?(): void;
  refresh?(): void;
  end?(): void;
  endEpoch?(): number | undefined;   // a live incarnation this presentation may end
  readonly processVersion?: string | number;  // changes when this presentation observes a process replacement
  wake?(): void;
  reconnect?(): void;
  goneElsewhere?(epoch: number): void;
  maybeSeen?(): void;
  readonly dead?: boolean;
  readonly parked?: boolean;
  exitReason?: PtyExitReason | null;
  ws?: WebSocket | null;
  waitHub?: boolean;
  host?: HostBinding;
  epoch?: number | null;
  // AcpBackend
  sum?: SessionSummary | null;
  session?: AcpSessionInfo | null;
  text?(max?: number): string;
  restart?(): void;
  revive?(): void;
  stateText?(): string;
  cancel?(): void;
  setMode?(modeId: string): void;
}
/* Something WAKE (line 314) pokes when the hub or network comes back: a backend or a socket. */
interface Wakeable { wake(): void; waitHub?: boolean }
/* The reconnect state a socket wrapper keeps. */
interface ReconnectState { ws: WebSocket | null; tries: number; timer: number | null | undefined; waitHub?: boolean }

// ---- hosts and connection state

/* A host from hosts.json: another canvasd the board reaches (HOSTS line 5063). */
interface Host { name: string; url: string; token?: string; sample?: boolean }
/* null is the serving daemon; a named binding without a URL is not the serving daemon. */
type HostBinding = Host | { name: string; url: null } | null;
/* A host's connection state (HOSTCONN, line 8107). */
interface HostConn { rpc?: unknown; down?: boolean; since?: number; home?: string }
/* The network state (NET, line 313). */
interface NetState {
  state: 'up' | 'down' | 'offline' | 'signed_out' | 'forbidden';
  hub: Extract<HubMsg, { t: 'hub' }> | null; tries: number; probing: Promise<void> | null; since: number; timer: number | null | undefined;
}
/* The hub's status as /rpc reports it. */
type HubStatus = 'up' | 'down' | 'incompatible';
/* The save state (SAVE, line 211). */
interface SaveState {
  busy: boolean; again: boolean; paused: null | 'auth' | 'conflict' | 'reset';
  pending: boolean; err: number; theirs: string | null; lastJson: string | null;   // err: failed PUTs in a row; theirs: the other side's ETag
  recheck: string | null; retryT: number | null | undefined; leaving: boolean; dbQueue: Set<ArtifactNode>;   // recheck: an ETag to look at after the PUT (empty string forces a check)
}
/* Why a boot fetch failed (bootFetch). */
interface BootError { kind: 'net' | 'signed_out' | 'forbidden' | 'http' | 'not_json' | 'format'; status?: number; v?: number | string }
/* What /api/info says about the serving daemon (INFO, line 4956). */
interface DaemonInfo {
  host: string; home: string;
  board?: string;                      // the configured board file, not its mutable ETag
  edit?: boolean; mesh?: boolean; brain?: boolean; attach?: boolean; editUp?: boolean; sample?: boolean; models?: unknown; notes?: string; notesExists?: boolean;
  state?: string; artifactOrigin?: string;
  agents?: { name: string; label: string }[];
  shells?: string[]; defaultShell?: string;
  hub?: { status: HubStatus; version?: string; build?: string; proto?: number; startedAt?: number; stale?: boolean };
}

// ---- sessions: what the hub knows (SESS line 366)

/* A session's state, from the hub's summary; only an observed session is in 'background'. */
type SessionState = 'idle' | 'running' | 'waiting_permission' | 'waiting_input' | 'background' | 'done' | 'error' | 'exited' | 'detached';
/* What an event of an observed session was (§3.8.3). */
type ObsKind = 'start' | 'prompt' | 'tool_start' | 'tool_end' | 'tool_fail' | 'permission' | 'permission_done'
  | 'question' | 'turn_end' | 'subagent_start' | 'subagent_end' | 'note' | 'end';
/* A session some host's harness reports to wb-web's API (§3.8.3), as /rpc carries it (OBS[id]). */
interface ObservedSession {
  id: string; key: string; host: string; harness: string; sessionId: string;
  parent: string | null;               // lineage parent: an observed id or a joined hub sid
  forkedFrom?: { observed: string; node: string; summary: string };   // the entry of another session it started from
  agentType: string | null;
  wbSession: string | null;            // the hub session it runs in (its WB_SESSION)
  attach: { kind: 'claude'; id: string } | { kind: 'tmux'; socket: string; pane: number } | null;
  pid: number | null; transcriptPath: string | null;
  cwd: string | null; projectRoot: string | null; project: string;
  repoRoot?: string | null; repo?: string | null; worktree?: string | null; branch?: string | null;
  worksIn?: { repo: string; repoRoot: string };   // where a worker works, by the folders its calls name
  model: string | null; permissionMode: string | null;
  task?: string;
  number?: string; spoken?: string;    // its short permanent number, 12a1, and as one says it
  title: string; state: SessionState;
  startedAt: number; lastAt: number; endedAt: number | null;
  endReason: null | 'session_end' | 'process_gone' | 'silent' | 'replaced' | 'parent_ended';
  tool: { name: string; input: string | null } | null;
  doing?: string;                      // the headline of its turn's newest call, kept between two calls
  pending: { kind: 'permission' | 'question'; tool: string | null; input: string | null; message: string | null; at: number } | null;
  // what its last stop, at `at`, left running; `since` is the first stop that named the task
  background: { at: number; agentsOnly: boolean; total: number; tasks: { type: string; description: string | null; since: number }[] } | null;
  lastPrompt: string | null; lastMessage: string | null;
  counts: { events: number; prompts: number; tools: number; toolFailures: number; subagents: number };
  tail: { at: number; kind: ObsKind; text: string }[];
  status?: RowStatus | null;
  leads?: string; lost?: boolean;      // the project it leads; it ended without a closing record and its owner has not seen it
}
/* The one state a list says of a session, worked out by the server. `for` are the sessions it
   waits for; a state that is not known here shows as its own word. */
interface RowStatus {
  state: 'needs_you' | 'stalled' | 'unsaid' | 'turn_ended' | 'queued' | 'working' | 'waiting' | 'done' | 'idle' | 'ended' | (string & {});
  since: number; reason?: string; for?: string[]; place?: number;
  left?: boolean;                      // beside unsaid, turn_ended, done and idle: something it left still runs
}
/* One row of the Agents view: an observed session joined to a same-host hub session,
   or a hub agent session that no harness reports. */
interface MeshRow {
  id: string; host: string; harness: string; project: string; repo: string; title: string;
  number?: string; spoken?: string;
  task: string | null;
  repoRoot: string | null; worktree: string | null; branch: string | null; parent: string | null;
  state: SessionState; since: number; at: number; live: boolean;
  obs: ObservedSession | null; sess: SessionSummary | null; card: BoardNode | null; kids: MeshRow[];
  status: RowStatus;
  holds: boolean;                      // something below it runs, so it is shown also when it has ended
}
/* How a PTY ended. */
type PtyExitReason = 'exited' | 'killed' | 'hub_restart' | 'spawn_failed';
/* The hub's facts about one session, PTY or ACP (SESS[sid]). */
interface SessionSummary {
  sid: string; kind: 'pty' | 'acp'; host: string;
  title?: string;                      // what every list calls it: the server decides
  number?: string; spoken?: string;    // agent sessions only
  createdAt: number; updatedAt: number; alive: boolean; viewers: number; cwd: string | null;
  parent?: string | null;
  projectRoot?: string | null; project?: string | null;
  repoRoot?: string | null; repo?: string | null; worktree?: string | null; branch?: string | null;
  fault: { code: string; message: string } | null;
  state: SessionState;
  pty?: {
    argv: string[]; pid?: number;
    fg?: { comm: string; pgid: number; leader: boolean };
    exit?: { code: number | null; signal: string | null; reason: PtyExitReason; at: number };
  };
  acp?: {
    agent: string; agentSessionId: string | null; revivable: boolean;
    activity: 'none' | 'setup' | 'turn';
    pending: { req: number | string; kind: string; title: string; ts: number }[];
    last: { seq: number; ts: number; outcome: string | null; error: { code?: string; message: string } | null } | null;
    headSeq: number; seenSeq: number; title: string | null; modeId: string | null;
    task?: string; workerClone?: boolean;
  };
}
/* What an ACP agent told the hub about itself and the session (info.session). */
interface AcpSessionInfo {
  protocolVersion?: number | null; agentInfo?: JsonValue | null; agentCapabilities?: JsonValue | null;
  promptCapabilities?: JsonValue | null; authMethods?: JsonValue[] | null;
  modes?: { currentModeId?: string; availableModes?: { id: string; name: string; description?: string }[] } | null;
  configOptions?: JsonValue;
  availableCommands?: JsonValue[] | null; plan?: JsonValue | null; usage?: JsonValue | null;
}
/* A session summary with the agent's own details (the info in /acp hello and info). */
type AcpInfo = SessionSummary & { session?: AcpSessionInfo | null };
/* One event of an ACP session's journal. */
type JournalEvent = { seq: number; ts: number } & (
  | { e: 'spawn'; pid: number; via: string }
  | { e: 'session'; via: string; sessionId: string; modes?: JsonValue; configOptions?: JsonValue }
  | { e: 'setup_error'; code: string; message: string; rpc?: JsonValue }
  | { e: 'authenticate'; methodId: string }
  | { e: 'prompt'; prompt: readonly JsonValue[]; submissionId?: string }
  | { e: 'update'; update: JsonObject; sessionId?: string }
  | { e: 'turn_end'; stopReason: string }
  | { e: 'turn_error'; code: string; message: string; rpc?: JsonValue }
  | { e: 'permission'; toolCall: JsonObject; options: JsonObject[] }
  | { e: 'permission_resolved'; req: number | string; outcome: JsonValue; by: string }
  | { e: 'elicitation'; request: JsonObject }
  | { e: 'elicitation_resolved'; req: number | string; response: JsonValue; by: string }
  | { e: 'elicitation_complete'; elicitationId: string }
  | { e: 'mode'; modeId: string }
  | { e: 'config'; configOptions: JsonValue }
  | { e: 'task'; task: string | null }
  | { e: 'notice'; level: string; text: string }
  | { e: 'exit'; code: number | null; signal: string | null; reason: string }
);

// ---- wire messages: /pty

/* Browser to daemon on /pty. */
type PtyClientMsg =
  | { t: 'open'; id: string; cmd?: string; attach?: string; parent?: string | null; cwd?: string; cols: number; rows: number; env?: Record<string, string>; spawn?: boolean; shell?: string; expectedEpoch?: number; resume?: { stream: number; out: number } }
  | { t: 'in'; d: string }
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'kill'; session?: boolean; epoch?: number };   // no session: forget the card, keep nothing
/* Daemon to browser on /pty. */
type PtyServerMsg =
  | { t: 'hello'; new: boolean; resumed: boolean; stream?: number; out?: number; epoch: number; cwd?: string; replay?: string }
  | { t: 'out'; d: string; out?: number }
  | { t: 'fg'; comm: string; cwd?: string }
  | { t: 'exit'; code: number | null; signal: string | null; reason: PtyExitReason }
  | { t: 'gone'; epoch: number }
  | { t: 'error'; error: string; code?: string };

// ---- wire messages: /acp

/* Browser to hub on /acp (each may carry a request id). */
type AcpClientMsg = { rid?: number } & (
  | { t: 'open'; id: string; since: number; epoch?: number; agent?: string; cwd?: string }
  | { t: 'prompt'; blocks: readonly JsonObject[]; epoch?: number; submissionId?: string }
  | { t: 'cancel'; epoch?: number }
  | { t: 'permission'; req: number | string; epoch: number; outcome: JsonValue }
  | { t: 'elicitation'; req: number | string; epoch: number; response: JsonValue }
  | { t: 'set_mode'; modeId: string; epoch?: number }
  | { t: 'set_config_option'; epoch: number; configId: string; value: string | boolean }
  | { t: 'seen'; seq: number }
  | { t: 'revive'; epoch?: number }
  | { t: 'authenticate'; methodId: string; epoch?: number }
  | { t: 'kill'; forget: boolean; idle?: boolean; epoch?: number }
);
/* Hub to browser on /acp. */
type AcpServerMsg =
  | { t: 'hello'; status: 'new' | 'attached'; acpIncarnationActions?: boolean; info: AcpInfo; head: number; from: number; reset: boolean }
  | { t: 'ev'; ev: JournalEvent }
  | { t: 'replayed'; head: number; truncated: boolean }
  | { t: 'info'; info: AcpInfo }
  | { t: 'error'; error: string; code: string; rid?: number }
  | { t: 'gone'; epoch: number };

// ---- wire messages: /rpc (class Rpc line 4960, RPC line 5022, RPC_EVENTS line 377)

/* Hub to browser on /rpc: hub state, the session feed, board and notes changes, commands, and model-sampling streams. */
type HubMsg =
  | { t: 'hub'; status: HubStatus; version?: string; startedAt?: number; stale?: boolean; build?: string; webBuild?: string }
  | { t: 'sessions'; sessions: SessionSummary[] }
  | { t: 'session'; session: SessionSummary }
  | { t: 'gone'; sid: string; epoch: number }
  | { t: 'board'; etag: string }
  | { t: 'observed'; sessions: ObservedSession[] }
  | { t: 'observed_put'; session: ObservedSession }
  | { t: 'observed_gone'; oid: string; key: string }   // oid: a top-level id is a call's reply
  | { t: 'notes'; gen: number }
  | { t: 'cmd'; id: string; tool: string; input: AgentToolInput }
  | { t: 'text'; id: string; text: string }
  | { t: 'tool'; id: string; callId: string; name: string; input: AgentToolInput }
  | { t: 'done'; id: string; text: string; truncated?: boolean; modelTierApplied?: string; modelApplied?: string }
  | { t: 'error'; id: string; code: string; message: string; text?: string }
  | { t: 'ok'; id: string; value: unknown };
/* Browser to hub on /rpc. */
type HubClientMsg =
  | { t: 'active'; ago: number }
  | { t: 'cmd_result'; id: string; result?: unknown; error?: string }
  | { t: 'sample'; id: string; input: unknown; modelTier?: string; model?: string; effort?: string; images?: { media_type: string; data: string }[]; tools?: AgentToolSpec[] }
  | { t: 'tool_result'; id: string; callId: string; result: unknown }
  | { t: 'tool_error'; id: string; callId: string; message: string }
  | { t: 'cancel'; id: string }
  | { t: 'limits'; id: string };
/* A finished model sample. */
interface SampleResult { text: string; truncated?: boolean; modelTierApplied?: string; modelApplied?: string }
/* Options for a model sample: streaming callbacks and a cancel signal. */
interface SampleOpts { onText?: (text: string) => void; onTool?: (call: { callId: string; name: string; input: AgentToolInput }) => unknown; signal?: AbortSignal; [k: string]: unknown }

// ---- the artifact bridge: a MessagePort per sandbox document (card or view)

/* Host to artifact page. */
type ArtHostMsg =
  | { t: 'hello'; contract: string; served: string[]; keys: { leader?: string } | null; canvasTouch: boolean }
  | { t: 'keys'; keys: { leader?: string } | null }   // the leader key changed
  | { t: 'ok'; id: string; value: unknown }
  | { t: 'err'; id: string; error: { code: string; message: string; [extra: string]: unknown } }
  | { t: 'ev'; id: string; event: string; data: unknown }
  | { t: 'pinch'; on: boolean };   // the board pinches with a finger in this frame: the page scrolls nothing meanwhile
/* A finger in an artifact frame, in the frame's own CSS pixels. */
interface ArtTouch { id: number; x: number; y: number }
/* Artifact page to host (web/bridge.ts sends these; ids are the bridge's strings). */
type ArtPageMsg =
  | { t: 'call'; id: string; cap: string; method: string; args: unknown }   // args: one object, its shape per capability
  | { t: 'cancel'; id: string }
  | { t: 'leader' }
  | { t: 'link'; href: string }
  | { t: 'touch'; phase: 'start' | 'move' | 'end'; touches: ArtTouch[] }   // every finger down in the frame, after this event
  | { t: 'tool_result'; id: string; callId: string; result: string }
  | { t: 'tool_error'; id: string; callId: string; message: string };
/* The window message an artifact iframe sends to open its port. */
interface ArtHelloMsg { wb: 'hello' }
/* What PUT /api/artifact answers. */
interface ArtPublishResult { version: number | string; meta: { versions: ArtifactVersion[] }; url: string }

// ---- agent tools, the palette and bars

/* A tool's input: JSON arguments by name. Each tool may annotate its own fields (run is a method, so that type-checks). */
type AgentToolInput = Record<string, unknown>;
/* A tool as the model sees it. */
interface AgentToolSpec { name: string; description: string; inputSchema: JsonObject }
/* A tool the board offers agents and the hub's cmd messages (AGENT_TOOLS, line 3612). */
interface AgentTool extends AgentToolSpec {
  run(input: AgentToolInput, ctx?: { signal?: AbortSignal }): unknown;
}
/* A command row names an Edwin command. Data rows carry a scoped choice action. */
interface PaletteItem {
  k?: string;                          // its kind or group (a picker's plain choices have none)
  l: string;                           // its label
  number?: string;                     // an agent's; empty when it has none yet
  s?: string;                          // a secondary line
  facts?: string;                      // what else a search matches, for less than the label
  name?: string; argument?: string | number; place?: BoardPoint | null;
  run?: () => unknown;
  score?: number;                      // added to its match
  keepOpen?: boolean;
  idx?: number[];                      // the label's characters fuzzy() matched
}
/* A bar across the top of the board (BARS, line 354): text and its buttons, each a handler or a URL. */
interface BoardBar { text: string; actions: [string, (() => unknown) | string][] }

// ---- notes, review

/* A row of the notes index (/api/nodes; NOTES line 8559). */
interface NoteRow {
  id: string; path: string; title: string; kind: string; // 'file' or 'heading', and others from the index
  level?: number; tags: string[]; body: string; line: number;
}
/* One review as second-brain keeps it: the client's UUID, the card's second-brain id, the grade (-2 bury, -1 suspend, 0 undo the
 * card's previous review, 1-4 again to easy), when it was made, how long it took and the answer mode. cursor is
 * second-brain's place for it in the order second-brain received it; a review not yet in second-brain has none. */
interface ReviewLine {
  id: string; card: string; grade: number; reviewed_at: string; duration_ms?: number; mode?: string; cursor?: string; received_at?: string;
}

// ---- the navigator (RG line 3990) and addresses

/* An entry in the navigator: a board item, file, note, relation or attention item. */
interface RgEntry {
  key: string; name: string; kind: string; dir: boolean;
  n?: BoardNode; fsroot?: boolean; host?: Host | null;
  size?: number; mtime?: number; meta?: string;
  link?: string | null | RgLinkRef;    // a symlink's target, or what a link view's entry names
  ino?: number; dev?: number; nlink?: number; mount?: boolean | string;
  note?: NoteRow;
  go?: () => unknown;                  // what Enter does, when not the default
  attn?: 'bad' | '';
}
/* A link view's entry (link:TITLE): the title, and the page or note it resolves to, if any. */
interface RgLinkRef { title: string; page?: PageNode; note?: NoteRow }
/* A parsed address 'kind:[@host]path' (parseAddr, line 8500). */
interface BoardAddr { kind: string; host: string | null; path: string }
/* A row of /api/ls. */
interface LsEntry { name: string; dir: boolean; size: number; mtime: number; link: string | null; mount?: boolean | string; nlink?: number; ino?: number; dev?: number; path?: string }

/* The status line's counts (statusCounts). */
interface StatusCounts { hosts: number; down: number; agents: number; waiting: number; mesh: number; meshWaiting: number; due: number | null }

// ---- clipboard

/* A card as a copy carries it (what ClipItems.cards holds): where it stood, its tags and the fields COPY_FIELDS keeps for its kind. */
interface ClipCardFields {
  id?: string; kind: NodeKind; name: string; x: number; y: number; w: number; h: number; tags?: string[];
  text?: string; url?: string; srcLabel?: string; blob?: string; src?: string | RefNode['src']; mime?: string; iw?: number; ih?: number;
  [field: string]: unknown;
}
/* A copied card: the fields it carries and its id on the board it came from. */
interface CopiedCard extends ClipCardFields { id: string }
/* What copyItems puts on the clipboard and pasteItems reads back (its cards as copies). */
interface ClipItems { v: 1; cards: CopiedCard[]; strokes: Stroke[]; shapes: Shape[]; edges: Edge[] }

// ---- Edwin, the page editor runtime (window.Ed, window.L; FR line 5764)

interface EdwinMarker {
  readonly buffer: EdwinBuffer | null;
  readonly pos: number | null;
  release(): void;
}

/* An Edwin buffer: text, point and mark, and its sync state. */
interface EdwinBuffer {
  id: string; name: string; text: string; mode: string;
  file: string | null;
  pt: number; mark: number | null; markActive: boolean;
  rope: { length: number; slice(from: number, to: number): string; indexOf(needle: string, from?: number): number; lastIndexOf(needle: string, from?: number): number; lineStart(line: number): number };
  marker(pos: number, type: 'before' | 'after'): EdwinMarker;
  shared: boolean; sver: number; ver: number; modified: boolean;
  brainNote?: unknown;
  meta: { anchors?: PageAnchor[]; fileFormat?: { encoding: string; binary: boolean } | null; [k: string]: unknown };
  inflight?: unknown; queue?: unknown[]; sync?: { g?: number; owner?: string };
}
/* An Edwin window inside a frame. */
interface EdwinWindow { buffer: EdwinBuffer; view: HTMLElement; start: number }
/* An Edwin frame mounted in a page card (contentWindow and src are never set: they tell it from an iframe). */
interface EdwinFrame {
  buffer: EdwinBuffer; focused: boolean; root: HTMLElement; wroot: unknown; sel: EdwinWindow; mini: unknown; prompt: string | null;
  recenter: string | null;
  destroy(): void; point(): number; setPoint(p: number): void; lineTop(pos: number): number | null;
  showBuffer(b: EdwinBuffer): EdwinBuffer;
  posFromPoint(x: number, y: number): number | null;
  focus(): void; blur(): void;
  contentWindow?: never; src?: never;
}
interface EdwinFrameEvent { type: string; frame: EdwinFrame | null; buffer: EdwinBuffer | null }
/* The Edwin runtime's API (window.Ed). */
interface EdwinApi {
  newFileBuffer(label: string): EdwinBuffer; // Not in the list of buffers.
  turnOnVisitedMode(buffer: EdwinBuffer): void;
  Store: { list(): string[]; get(name: string): string | null; set(name: string, value: string): boolean; del(name: string): void };
  E: { frame: EdwinFrame | null; frames: EdwinFrame[]; buffers: EdwinBuffer[]; current: EdwinBuffer | null; corfu: unknown; sel: EdwinWindow | null; pasteText: string | null; prompt: unknown; thisCommand: unknown; pendingKeys: string; isearch: unknown };
  sync: {
    on(ev: string, fn: (...args: any[]) => void): void; // any: each event passes its own payload
    open(id: string, opts?: { create?: boolean }): Promise<EdwinBuffer>;
    close(b: EdwinBuffer): void;
    call(req: ({ cmd: string; args: unknown[] } | { form: string; cmd?: never }) & { buf?: string | null; ctx: object }): Promise<any>; // any: each edwind command answers its own shape
    anchorAdd(buf: string, pos: number, label: string | null, aid: string): Promise<unknown>;
    anchorRemove(buf: string, aid: string): Promise<unknown>;
    save(b: EdwinBuffer): Promise<{ error?: { condition: string; report: string } }>;
    exportPending(): unknown[] | { buffers: unknown[]; writer: string; resume: string; guardHigh: number };
    buffers: Map<string, EdwinBuffer>; state: string; started: boolean;
  };
  hooks: {
    recentFiles?: () => string[];
    visited?: (buffer: EdwinBuffer, file: string, fresh: boolean) => void;
    wrote?: (buffer: EdwinBuffer, file: string) => void;
    openPage?: (name: string) => unknown;
    leaveFrame?: (f: EdwinFrame) => unknown;
    linkNames?: () => { name: string; ann: string }[];
    applied?: (b: EdwinBuffer, ops: unknown[], origin: string) => unknown;
    wireWindow?: (w: EdwinWindow) => void;
    renderOverlay?: (f?: EdwinFrame) => void;
    keepWindowStart?: (w: EdwinWindow, selected: boolean) => boolean;
    postCommand?: (cmd: unknown, b: EdwinBuffer, failed: boolean) => void;
    syncBufferState?: (msg: { t: string; buf?: string }) => void;
    beforeUserInit?: () => void;   // run by Ed.boot between the shipped Scheme files and the user's init.scm
    stateMaps?: (buffer: EdwinBuffer) => EdwinKeymap[];
  };
  Keymap: new (name?: string | null) => EdwinKeymap;
  defineKey(map: EdwinKeymap, keys: string, binding: unknown): unknown;
  lookupIn(map: EdwinKeymap, parts: string[]): unknown;
  lookupWith(maps: EdwinKeymap[], keys: string): unknown;
  activeMaps(buffer?: EdwinBuffer | null): EdwinKeymap[];
  browserFilePath(name: string, buffer?: EdwinBuffer): string | null;
  whereIs(cmd: unknown, maps?: EdwinKeymap[]): string[];
  keyName(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'> &
    Partial<Pick<KeyboardEvent, 'code' | 'isComposing' | 'getModifierState'>>): string | null;
  kbd(sequence: string): string;
  PREFIX: symbol;
  runCommand(command: unknown, keys?: string): Promise<void>;
  message(text: string): void;
  readKeySeq(prompt: string): Promise<string>;
  readMini(prompt: string, initial: string, complete: () => string[], opts: { require: boolean }): Promise<string>;
  makeFrame(host: HTMLElement, opts: { buffer: EdwinBuffer; kind: string; fontSize: number }): EdwinFrame;
  boot(opts: { served: boolean }): void;
  bootServed(opts: { sources: Record<string, string>; transport: () => WebSocket & { readonly owner: string }; device: string; pending?: unknown }): Promise<unknown>;
  setLeaderKey(name: string): void;
  onFrameEvent(fn: (ev: EdwinFrameEvent) => void): () => void;
  onSelectedBufferChange?(frame: EdwinFrame, changed: () => void): () => void;
  withFrame<R>(f: EdwinFrame, fn: () => R): R;
  runCallback<R>(fn: () => R): R | undefined;
  clearUndo(b: EdwinBuffer): void;
  retireOwnedBuffer?(b: EdwinBuffer, stillOwned: () => boolean): void;
  undoStep(b: EdwinBuffer): unknown;
  applyOps(b: EdwinBuffer, ops: unknown[], origin: string): void;
  // Optional on a host serving an older Edwin. Workbench never mutates Edwin's fold cache.
  setBufferFolds?(b: EdwinBuffer, ranges: { s: number; e: number }[]): void;
  getBufferFolds?(b: EdwinBuffer): { s: number; e: number }[];
  leaves(root: unknown): EdwinWindow[];
  vLineNo(buf: EdwinBuffer, position: number): number;
  vLineStart(buf: EdwinBuffer, shownLine: number): number;
  windowRows(w: EdwinWindow): number;
  selectFrame(f: EdwinFrame): void;
  scheduleRender(): void;
  selectWindow(w: EdwinWindow): void;
  windowAt(x: number, y: number): EdwinWindow | null;
  feedKey(key: string): void;
  posFromPoint(x: number, y: number, w: EdwinWindow): number | null;
}
/* The page side of Edwin frames (FR, line 5764): runtime and socket state, which frame is which card, and per-card bookkeeping. */
interface EdwinFrState {
  on: boolean; ready: boolean; online: boolean; tried: boolean;
  state: string | null;                // the sync socket's state ('connecting', 'online' ...)
  Ed: EdwinApi | null; L: EdwinLisp | null;
  booting: Promise<EdwinApi> | null; failed: unknown;
  byFrame: WeakMap<EdwinFrame, string>; // frame -> node id
  lastSeen: Map<string, number>; offAt: Map<string, number>;
  pending: Map<string, Promise<unknown>>;
  claimed: Set<string>;
  anchorCache: Record<string, PageAnchor[]>;
  localAnchors: Record<string, { buf: string; pos: number; label?: string; mark?: EdwinMarker }>;   // mark: its place in the replica, through the edits made since
  perf: number[];
  waiters: ((v?: unknown) => void)[];
  downers: Set<() => void>;              // frUnlessDown's waits, ended when edwind is known down
  snapT: Map<string, ReturnType<typeof setTimeout>>; snapMine: Set<string>;
  moved: Map<string, { to: string; dir: boolean; reused?: boolean }>;   // reused: another file has the old name now
  hold: Map<string, { buf: string; from: string; p: Promise<unknown>; done: (v?: unknown) => void }>;
}
/* An Edwin keymap: key name -> a command designator (a symbol or a procedure) or a prefix keymap. */
interface EdwinKeymap { name: string | null; map: Map<string, unknown>; parent: EdwinKeymap | null }
/* Edwin's Scheme bridge (window.L). */
interface EdwinLisp {
  call(name: string, args?: unknown[]): any; // any: Scheme procedures return their own shapes
  apply(proc: unknown, args?: unknown[]): unknown;
  get(name: string): unknown;
  D(name: string, args: string, doc: string, fn: (args: unknown[]) => unknown): unknown;
  set(name: string, v: unknown): unknown;
  intern(name: string): { name: string };
  Sym: new (...a: never[]) => { name: string };
  Pair: new (...a: never[]) => { car: unknown; cdr: unknown };
  cons(car: unknown, cdr: unknown): unknown;
  listOf(values: readonly unknown[]): unknown;
  NIL: object;
  signal(kind: string, message: string): never;
  evalText(text: string): unknown;
  resetOps(): void;
  fnOrNull(binding: unknown): { doc?: string; interactive?: unknown; where?: string } | null;
  commandNames(): string[];
  isCommand(binding: unknown): boolean;
  prop(binding: unknown, name: string): unknown;
  put(binding: unknown, name: string, value: unknown): unknown;
  cmdName(x: unknown): string;
  CMD(name: string, spec: string | (() => Promise<unknown[]>), args: string, doc: string, fn: (args: unknown[]) => unknown): unknown;
}

/* The Edwin runtime puts these on window when its scripts load; the page reads them only after frBoot has loaded them. */
interface Window {
  SCHEME_MODE?: 'gen';
  EdHistory: { nodes(b: EdwinBuffer): { id: number; parent: number | null }[] };
  EdHost: {
    private?: boolean;
    sources?: Record<string, string>;
    storage: { get(key: string): string | null; set(key: string, value: string): boolean; remove(key: string): void; keys(): string[] };
  };
  Ed: EdwinApi;
  EdPool: {
    JOB_LIMIT: number;
    map<Item, Result>(name: string, items: Item[], options: { buffersFor(item: Item): EdwinBuffer[]; args: unknown; chunk: number; priority: 'ui'; fallback: 'local'; timeout: number }): Promise<Result[]>;
  };
  L: EdwinLisp;
  Notes: { idAtPoint(buffer: EdwinBuffer): string | null };
}
