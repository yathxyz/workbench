import { BARS, NET, netKick, SESS, WAKE } from '../board/connection';
import { boardAdopt, boardChanged, changeCount, DESK, dirty, OVL, RING, SAVE, serialize, unsaved, viewKey, WIN, winLoad } from '../board/persistence';
import { INFO } from '../board/rpc';
import { agentsDetached, ATTN_SIG, attnFocus, attnItems, attnSeen, reviveAll, shellLogs, shellRef, statusCounts,
  statusRender } from '../board/shell-tools';
import { AGENT_TOOLS, findNode, inkBox } from '../board/tools';
import { focusMove, neighbour, optimise } from '../canvas/arrangement';
import { applyCam, camArea, fitAll, lastLod, LOD, s2w, screenAspect, termLines, WHEEL, zoomAt } from '../canvas/camera';
import { activate, badgeOf, fitChrome, fitChromeAll, frameResized, nodeResized, renderTree, RESIZING, termTheme } from '../canvas/cards';
import { renderInk } from '../canvas/ink';
import { FTOUCH, pickShell, setTool, shellDefault, space, TAP } from '../canvas/input';
import { ASPECTS, aspectSize, containerAt, FLIP, foldCycle, foldToggle, footprint, kidsOf, moveTree, packFold,
  packFolder, PHI, placeAny, SEP, separate, separateAll, setMode, settle, stashed, tileAspect, tileAspectCycle,
  tileFolder, unfold } from '../canvas/layout';
import { addNode, jumpNode, jumpRef, pipeFrom, removeNode, selectionOf, spawnChild } from '../canvas/nodes';
import { adopt, findFolder, jumpFolder, pickChip, pickClear, PICKED, pickInRect, pickToggle, removeSelection,
  SEL, sketchFromSelection } from '../canvas/selection';
import { removeUndo } from '../canvas/removal';
import { addShape } from '../canvas/shapes';
import { retag, setTags, TAG_FILTER, tagFilter, tagsOf } from '../canvas/tags';
import { AcpBackend, elicitForm, lineDiff, newAgentCard } from '../cards/agent';
import { artHead, artMount, artPublish, dbLoad, HOSTS, htmlBlocks, newArtifact, tearOutBlock } from '../cards/artifact';
import { newSketch, newWeb, sketchClear, sketchCopy, sketchInk, sketchPng, sketchSvg, webUrlOk } from '../cards/create';
import { clipRecall, copyItems, imagesOnCanvas, imgUrl, pasteData, pasteItems, pasteText } from '../cards/images';
import { MAIL_CSP, mountMailPane, prepareMailHtml, stripMailHtml } from '../cards/mail';
import { mailLink, mismatchWarning, textHosts } from '../cards/mail-links';
import { newArtifactFromFile, pdfFind, pdfFromPath, pdfGo, pdfPeek, pdfQuote, pdfSel, pdfsOnCanvas, pdfText, pdfUrl,
  pdfWhere, peekGo } from '../cards/pdf';
import { MOTION } from './dom';
import { activeId, BOARD_ETAG, BOOTED, FR, live, S } from './state';
import { frAdopt, frFileOpen, frFocus, frOpenToday, frSchedule, frUpdate, frWhenBuf } from '../pages/edwin';
import { findPage, openPage } from '../pages/links';
import { pageAnchors, pageEdit, pagePoint, pageSetText, pageState, pageTextById } from '../pages/text-doc';
import { attnBad, attnNext, columnsShow, deskAt, deskBack, deskColumnOf, deskColumns, deskDelete, deskGo, deskLayout,
  deskList, deskOff, deskOpenFolder, deskPin, deskPinned, deskPlace, deskPromote, deskQuery, deskQueryParse,
  deskQuerySet, deskQueryTick, deskRevert, deskSaveState, deskSend, deskSticky, deskTile } from '../places/desks';
import { fsDrop, fsExpand, fsFrameFor, fsIdent, fsMv, fsSplit, ghostOpen, hostByName, HOSTCONN, HOSTLIST, hostOf,
  hostRes, hostRetry, perspEdgesRebuild, setModeCascade } from '../places/filesystem';
import { cardInput, FOCUS, focusClose, focusHide, focusOpen, typeInto } from '../places/focus';
import { deskDescribe, deskItems, OVW, ovwOpen } from '../places/overview';
import { PERSP, perspCur, perspRebuild, perspSet, perspSwitch } from '../places/perspectives';
import { ovlSend, ovlToggle, ringOpen } from '../places/ring';
import { WS, wsEnter, wsFill, wsGo, wsLeave, wsTop } from '../places/workspace';
import { ARR, arrangeOpen, folderMode, HINTS, hintsClose, hintsOpen, LEADER, leaderOpen, leaveCard, setLeader } from '../shell/actions';
import { MODE, setTheme, sideTab, toggleDockTerm } from '../shell/chrome';
import { keyContext, keyInterior } from '../shell/keyboard';
import { MESH, meshFlat, meshOpen, meshRows, OBS } from '../views/agents';
import { ED } from '../views/editor';
import { G, graphSelect } from '../views/graph';
import { addrOf, addrToKey, backlinkCount, backlinksOfTitle, goAddr, hashSync, journalCurrentDay, journalDays,
  journalOpen, journalStep, keyToAddr, linkEntities, linkPerspFrom, LINKS, linksLoad, linkTargets, noteKids, noteOpen,
  NOTES, notesLoad, noteTree, parseAddr, renderRanger, resolveAddr, RG, rgEntries, rgFsList, rgGo, rgParent,
  rgPreview } from '../views/navigator';
import { FSRS, renderReview, RV, rvGrade, rvReveal } from '../views/review';
import { openView, setView } from '../views/switch';


export function registerDebug(): void {
  window.__canvas = { OBS, MESH, meshRows, meshFlat, meshOpen, s2w, clipRecall, pasteData, pasteItems, pasteText, imagesOnCanvas, copyItems, imgUrl, typeInto, cardInput, setTool, SEL, PICKED, pickInRect, pickClear, pickToggle, removeSelection, removeUndo, sketchFromSelection, renderInk, inkBox, addShape, applyCam, wsFill, ASPECTS, aspectSize, tileAspect, tileAspectCycle, screenAspect, camArea, fitChrome, fitChromeAll, zoomAt, WS, wsEnter, wsLeave, findNode, graphSelect, jumpFolder, RESIZING, nodeResized, frameResized, tileFolder, packFolder, PHI, findPage, openPage, LINKS, linksLoad, linkEntities, linkTargets, backlinkCount, backlinksOfTitle, noteTree, noteKids, journalDays, journalOpen, journalStep, journalCurrentDay, linkPerspFrom, attnItems, statusCounts, statusRender, shellRef, shellLogs, hostByName, termLines, rgParent, addrOf, parseAddr, keyToAddr, addrToKey, goAddr, resolveAddr, rgEntries, rgGo, rgPreview, RG, notesLoad, get NOTES() { return NOTES; }, hashSync, fsIdent, fsExpand, ghostOpen, fsFrameFor, fsDrop, perspEdgesRebuild, HOSTCONN, get HOSTLIST() { return HOSTLIST; }, hostOf, hostRes, hostRetry, rgFsList, fsSplit, PERSP, perspSet, perspCur, perspRebuild, setModeCascade, folderMode, fitAll, separateAll, separate, SEP, footprint, moveTree, placeAny, foldToggle, foldCycle, packFold, unfold, FOCUS, LEADER, setLeader, wsGo, wsTop, focusOpen, focusClose, focusHide, optimise, neighbour, leaderOpen, renderTree, addNode, spawnChild, tagsOf, setTags, retag, tagFilter, get TAG_FILTER() { return TAG_FILTER; }, newWeb, newSketch, newArtifactFromFile, sketchClear, RV, renderReview, rvGrade, rvReveal, FSRS, newArtifact, artPublish, htmlBlocks, tearOutBlock, boardAdopt, HOSTS, get INFO() { return INFO; }, MODE, renderRanger, setTheme, sideTab, toggleDockTerm, get S() { return S; }, live, setView, G, ED, adopt, setMode, containerAt, kidsOf, stashed, findFolder, AGENT_TOOLS, jumpNode, removeNode, SAVE, NET, SESS, BARS, WAKE, get BOARD_ETAG() { return BOARD_ETAG; }, get BOOTED() { return BOOTED; }, unsaved, pageText: pageTextById, pageState, pageAnchors, pagePoint, pageEdit, pageSetText, FR, frFocus, frSchedule, frUpdate, frAdopt, frWhenBuf, frOpenToday, frFileOpen, fsMv, noteOpen, dirty, boardChanged, changeCount, netKick, termTheme, pickShell, shellDefault, webUrlOk, AcpBackend, newAgentCard, lineDiff, elicitForm };  // for tests and debugging
  Object.assign(window.__canvas, { reviveAll, agentsDetached, ATTN_SIG, attnFocus, attnSeen, MODE, artHead, artMount, dbLoad, keyContext, keyInterior, leaveCard, hintsOpen, hintsClose, HINTS, ARR, arrangeOpen, focusMove });
  Object.defineProperty(window.__canvas, 'activeId', { get: () => activeId });   // Object.assign would copy a getter's value once
  Object.defineProperty(window.__canvas, 'spaceHeld', { get: () => space });
  Object.assign(window.__canvas, { openView });
  Object.assign(window.__canvas, { mail: { MAIL_CSP, mountMailPane, prepareMailHtml, stripMailHtml, mailLink, mismatchWarning, textHosts } });   // mounted directly by its UI check
  Object.assign(window.__canvas, { DESK, deskGo, deskSend, deskList, deskAt, deskPin, deskDelete, deskOff, deskPinned, serialize, activate, viewKey, winLoad,
    OVL, RING, OVW, deskTile, deskPromote, deskSticky, deskLayout, deskOpenFolder, attnNext, attnBad, ovlToggle, ovlSend, ovwOpen, ringOpen, deskItems,
    deskPlace, deskBack, deskColumns, columnsShow, deskColumnOf, deskRevert, deskSaveState, deskDescribe, WIN, perspSwitch,
    deskQuery, deskQueryParse, deskQuerySet, deskQueryTick, MOTION, LOD, WHEEL, FLIP, TAP, FTOUCH, settle });
  Object.defineProperty(window.__canvas, 'lastLod', { get: () => lastLod });
  Object.assign(window.__canvas, { pickChip, pdfFromPath, pdfsOnCanvas, pdfText, pdfSel, pdfQuote, pdfFind, pdfGo, pdfWhere, pdfPeek, peekGo, pdfUrl, jumpRef, selectionOf, pipeFrom, sketchSvg, sketchPng, sketchCopy, sketchInk, badgeOf });
}
