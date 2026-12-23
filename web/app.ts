/* Workbench: the board page. One pannable world of cards (shells, pages, refs, ACP agents, folders, artifacts, web,
   sketch, image and PDF cards; a folder holds items through `in`).
   Edges: spawn (tree lineage), pipe (dataflow), ref (pinned excerpt).
   Served by wb-web, cards run in wb-hub and pages are Edwin frames when edwind is configured. */
import { boot } from './board/boot';
import { registerConnection } from './board/connection';
import { registerBoardRecovery } from './board/persistence';
import { registerShellTools } from './board/shell-tools';
import { registerTools } from './board/tools';
import { registerCamera, registerCamera2 } from './canvas/camera';
import { registerCards } from './canvas/cards';
import { registerInput } from './canvas/input';
import { registerLayout, registerLayout2 } from './canvas/layout';
import { registerShapes } from './canvas/shapes';
import { registerTags } from './canvas/tags';
import { registerArtifact } from './cards/artifact';
import { registerImages } from './cards/images';
import { registerPdf } from './cards/pdf';
import { registerDebug } from './core/debug';
import { registerDom } from './core/dom';
import { registerReadonly } from './pages/readonly';
import { registerFilesystem, registerFilesystem2 } from './places/filesystem';
import { registerFocus } from './places/focus';
import { registerPerspectives } from './places/perspectives';
import { registerActions } from './shell/actions';
import { registerChrome, registerChrome2 } from './shell/chrome';
import { registerKeyboard } from './shell/keyboard';
import { registerKeymap } from './shell/keymap';
import { registerPalette } from './shell/palette';
import { registerNavigator2 } from './views/navigator';
import { registerReview } from './views/review';
import { registerViews } from './views/switch';
import { registerTasks } from './views/tasks';

registerDom();
registerCamera();
registerConnection();
registerBoardRecovery();
registerLayout();
registerCards();
registerCamera2();
registerInput();
registerPalette();
registerKeyboard();
registerShapes();
registerTools();
registerChrome();
registerViews();
registerTasks();
registerArtifact();
registerReview();
registerChrome2();
registerReadonly();
registerImages();
registerPdf();
registerTags();
registerFocus();
registerActions();
registerKeymap();
registerLayout2();
registerFilesystem();
registerPerspectives();
registerFilesystem2();
registerNavigator2();
registerShellTools();
registerDebug();

boot();
