// Craft Status UI: the window's chrome and tabs. Downloads renders the snapshot pushed
// by the Rust status poller; the PR tab, with its issue lists, is pr-app.ts. main.ts picks
// the Tauri API, or a browser stand-in, and calls `start`.

import {
  PARITY_FIGURES, figurePct, formatPct, parityTip, parityUrl,
  AUDIENCES, BASIS_BADGE, GAP_KINDS, NO_GAP_FILTER, PARITY_COLUMNS, PARITY_WARN_DAYS, allGaps, areaStrip, areasByDrag,
  audienceFigure, betaUnknownWhy, blocksLabel, cellValue, changedAt, checklistSummary, daysSince, dimScore, dimsByDrag, docUrl,
  figureSrc, gapKinds, gapTotal, hasParity, heatMeans, heatOf, hoursText, isParityApp, kindSums, nextGapSort, parityBadge,
  parityNextSort, parityOrder, partText, reviewAgeDays, scoreText, sourceUrl, stageOf, sumText, whyMissing,
  ALL_TIME, COLUMNS, RECENT, WINDOWS, MANUAL, windowById, value, orderedEntries, nextSort, dropIndex,
  freshness, ago, formatRatio, totals, tokenStatus, isRefreshing, isThirdParty, formatNum, displayValue, changedCells,
  mainCiFailing, mainCiText, mainCiTip, mainCiUrl,
  REPO_KINDS, isRepoHidden, toggleKind, manualOrder, reorderVisible, checkedAfterFetch, isStale,
  SETTING_FIELDS, getSetting, withSetting, normalizeRepo, repoProblem, settingsProblems, relaunchChanges, tokenSourceNote,
  NOT_READ_YET, PEOPLE_COLUMNS, ROLE_LABELS, roleHeading, peopleRows, personFigures, personRepos, nextPeopleSort, repoItems,
  stateBreakdown, stateLabel, stateTip, countText, fromTextTip, durationText, waitsOn, heldCount, cachedText, recordsAge,
  RANK_MODES, RANK_COLUMNS, TYPES, PRODUCT, rankRows, nextRankSort, rankSortFor, linesText, guessTip, batchText,
  BATCH_TIP, UNVERIFIED_TIP, DIRECT_MISSING_TIP, RELEASE_TIP, TIME_NOTE, workLead, repoFigures, prRefs,
  MINE_COLUMNS, heldTip, mineRows, mineValue, myLogin, nextMineSort, replyTip, waitsText,
  searchWords, matchesSearch, personSearchFields, personMatches, matchText, peopleGroups, groupTotals, GROUP_TOTALS_TIP,
  rankRowsOf, rankTotal, RANK_TOTALS_TIP,
  TRACK_COLUMNS, TRACK_HINT, eventLabel, eventText, levelLabel, levelTip, pctText, peopleModeIn, peopleModeOf, trackBar, trackRows,
} from './model.ts';
import type {
  Column, Config, Meta, ParityField, RepoEntry, RepoStats, SettingField, Settings, Snapshot, Sort, Value,
  DetailRow, Flow, Given, Item, MainChecks, PeopleView, PersonDetail, PersonFigures, PersonResponse, PersonRow, Rank, RankColumn, RankMode, RankRow,
  RepoFigures, RepoFlow, RepoPeople,
  StateTime, WorkState, MineRow, PeopleMode, TrackEvent, TrackRecord, TrackRow,
  Area, Audience, Canonical, Cell, Checklist, Counts, Dim, DocFile, Figure, Gap, GapFilter, Hours, Link, Parity, Src, StageStep,
} from './model.ts';
import { startPrs } from './pr-app.ts';
import type { Route } from './pr-app.ts';
import { $, DAY, classes, el, headingLabel, load, localTime, save } from './dom.ts';
import type { Api } from './dom.ts';

export type { Api } from './dom.ts';

type View = 'repos' | 'prs' | 'parity' | 'people' | 'mine' | 'settings';

/** What triggered a render: a snapshot from the host, the clock, or the user. */
type Reason = 'data' | 'clock' | 'user';

/** A button of a row in the Settings view's repo list. */
type RepoAction = 'up' | 'down' | 'remove';
/** The repo-list button that takes the keyboard focus after the list is drawn again. */
interface RepoFocus { row: number; action: RepoAction }

/** The Parity tab's two sub-views. */
type ParityView = 'apps' | 'gaps';

interface State {
  snap: Snapshot | null;
  meta: Meta;
  view: View;
  sort: Sort;
  order: string[];
  window: string;
  /** The ids of the REPO_KINDS toggled off. */
  hiddenKinds: string[];
  /** The People tab's view from the host; null until the records are read. */
  people: PeopleView | null;
  peopleWindow: string;
  /** The People tab's repo filter; '' for every repo. */
  peopleRepo: string;
  peopleSort: Sort;
  /** The people whose caret is open. */
  peopleOpen: Set<string>;
  /** The People tab's sub-view: open work by state, the rankings, or the Track record (drawn only while the view carries one). */
  peopleMode: PeopleMode;
  /** The Track record rows whose caret is open, as `repo|person`. */
  trackOpen: Set<string>;
  rankMode: RankMode;
  rankSort: Sort;
  /** The people whose caret is open in the rankings. */
  rankOpen: Set<string>;
  /** Directory rows opened to their modules, as `person|directory`. */
  dirOpen: Set<string>;
  /** The repos whose caret is open in the Repos table. */
  repoOpen: Set<string>;
  mineSort: Sort;
  /** My PRs shows only those whose blocker is on you or that wait for your reply. */
  mineNeedsOnly: boolean;
  /** The People tab's search, as typed; not kept across launches. */
  peopleQuery: string;
  /** The People tab shows one section per repo. */
  peopleGroup: boolean;
  /** The repo sections collapsed in the grouped People tab. */
  groupClosed: Set<string>;
  parityView: ParityView;
  paritySort: Sort;
  audience: Audience;
  gapFilter: GapFilter;
  /** The All gaps sort; null for the default order. */
  gapSort: Sort | null;
  /** The app selected in the Parity tab, and whether its detail pane is open. */
  paritySel: string | null;
  detailOpen: boolean;
  detailBetaOnly: boolean;
}

/** The views a tab button, a shortcut or the saved view can open. */
const TABS: readonly View[] = ['repos', 'prs', 'parity', 'people', 'mine'];
/** The view a tab button, a shortcut or the saved view names; the Repos table for anything else. */
const viewOf = (v: string | null | undefined): View => TABS.find((t) => t === v) ?? 'repos';

// ───────────────────────────── formatting ─────────────────────────────

const clock = (t: number): string => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const num = formatNum;
const gh = (repo: string, path = ''): string => `https://github.com/${repo}${path}`;
const shortName = (repo: string): string => repo.split('/').pop() ?? repo;
const shortSha = (sha: string | null) => sha?.slice(0, 7);
const isElement = (n: Node): n is Element => n.nodeType === n.ELEMENT_NODE;

function setTitle(n: Element, title: string | null): void {
  if (title === null) n.removeAttribute('title'); else n.setAttribute('title', title);
}

/** Puts `node` in `td` unless `td` already holds an equal node. When the two
 * differ only in the outer element's `title`, the node in `td` stays and
 * takes the new title. */
function setCell(td: HTMLTableCellElement, node: Node): void {
  const old = td.childNodes.length === 1 ? td.firstChild! : null;
  if (old && isElement(old) && isElement(node)) {
    // A Repos row's caret is added after the cell is drawn; the new node
    // carries it, so the cell compares equal and a replaced cell keeps it.
    const caret = old.querySelector(':scope > .caret');
    if (caret && !node.querySelector(':scope > .caret')) node.prepend(caret.cloneNode(true));
    const title = node.getAttribute('title');
    setTitle(node, old.getAttribute('title'));
    if (old.isEqualNode(node)) { setTitle(old, title); return; }
    setTitle(node, title);
    if (caret) node.querySelector(':scope > .caret')!.replaceWith(caret);
  } else if (old?.isEqualNode(node)) return;
  td.replaceChildren(node);
}

/** The Repo cell's tooltip: the last attempt's error, no access, or when the data was fetched. */
function repoTip(entry: RepoEntry): string {
  if (entry.error) return `Last attempt failed: ${entry.error}`;
  if (entry.inaccessible) return 'Not accessible (private, or not found)';
  return entry.fetched_at ? `Fetched ${localTime(entry.fetched_at)}` : 'Not fetched yet';
}

/** A date column's cell; `oldest_open_pr_at` is marked `old` past 14 days. */
function dateCell(key: string, v: Value, text: string, now: number): HTMLElement {
  if (!v) return el('span', { class: 'muted' }, text);
  const old = key === 'oldest_open_pr_at' && now - Date.parse(String(v)) > 14 * DAY;
  return el('span', { title: localTime(String(v)), class: old ? 'old' : '' }, text);
}

/** A footer cell's text: the count of `shown` under the first column, totals under count columns (all-time-only ones in the All time window), and the ratio of the totals under a ratio column, with `~` when a repo in it has an estimated count. */
function footText(c: Column, i: number, shown: readonly RepoEntry[], t: Record<string, number>, window: string): string {
  if (i === 0) return `${shown.length} repos`;
  if ((c.kind !== 'num' && c.kind !== 'ratio') || (c.allTimeOnly === true && window !== ALL_TIME)) return '';
  const n = t[c.key];
  if (c.kind === 'ratio') {
    // A table with no repo that has a release comparison has no backlog total.
    if (n === undefined) return '';
    const approximate = shown.some((e) => value(e, c.key, window) !== null && e.stats?.since_build?.basis !== 'exact');
    return `${approximate ? '~' : ''}${formatRatio(n)}`;
  }
  return num(Math.round(n ?? 0));
}

// ───────────────────────────── people text ─────────────────────────────
// The lines, cells and hints of the People tab, My PRs and the Repos
// table's carets that need none of the UI's state.

/** How long an item has been in its state: "3h in state", or for an item not read yet when GitHub last saw it change. */
function stateAge(i: Item, now: number): string {
  if (!i.work.since) return 'time in state unknown';
  const a = ago(i.work.since, now);
  if (i.work.state !== NOT_READ_YET) return `${a} in state`;
  return a === 'now' ? 'updated just now' : `updated ${a} ago`;
}

/** The time a state's items have spent in it, for a person's breakdown. */
function stateAgeNote(s: StateTime): string {
  if (s.state === NOT_READ_YET) return 'their work state comes when the app reads them';
  if (s.medianSecs === null) return 'time in this state unknown';
  return `median ${durationText(s.medianSecs)}, longest ${durationText(s.maxSecs)} in this state`;
}

/** Gives the focus back to the element under `scope` whose `data-focus` key is `focused`. */
function refocus(scope: string, focused: string | undefined): void {
  if (focused) [...document.querySelectorAll<HTMLElement>(`${scope} [data-focus]`)].find((n) => n.dataset.focus === focused)?.focus();
}

/** The hint under the People tab's toolbar for sub-view `mode`. */
function peopleHint(mode: PeopleMode): string {
  if (mode === 'track') return TRACK_HINT;
  if (mode === 'rankings') return '? marks a type set by a fallback rule, * an unverified count. Hover a header for what it counts.';
  return 'Dotted states were read from comment text, not from GitHub fields; ? marks low confidence. Hover a state for its rule and sentence.';
}

/** A section of a detail: a heading and what follows it. */
const detailSection = (title: string, ...kids: (Node | string | null | false)[]): HTMLElement => el('div', {}, el('h4', {}, title), ...kids);
/** The muted line a detail section shows when it has nothing. */
const noneLine = (text: string): HTMLElement => el('p', { class: 'muted small' }, text);
/** A line of a detail as a small paragraph. */
const smallLine = (text: string): HTMLElement => el('p', { class: 'small' }, text);
/** `lines` as small paragraphs, or `none` as a muted line when there are none. */
const smallLines = (lines: readonly string[], none: string): HTMLElement[] => (lines.length ? lines.map(smallLine) : [noneLine(none)]);
/** `lines` as small paragraphs, or `none` as one when there are none. */
const smallLinesOr = (lines: readonly string[], none: string): HTMLElement[] => (lines.length ? lines : [none]).map(smallLine);

/** A repo's open pull requests that wait on one role: the count, its share and the count in each state. */
function roleLine(g: RepoFigures['byRole'][number]): string {
  const states = g.states.map((s) => `${stateLabel(s.state)} ${s.count}`).join(', ');
  return `${roleHeading(g.role)}: ${num(g.count)} (${Math.round(g.share * 100)}%). ${states}.`;
}

/** `rec` as "label count" pairs with the counts formatted; the label defaults to the key with spaces for underscores. */
const repoParts = (rec: Record<string, number>, label: (k: string) => string = (k) => k.replaceAll('_', ' ')): string =>
  Object.entries(rec).map(([k, n]) => `${label(k)} ${num(n)}`).join(', ');

/** The checks on a repo's main: their rollup and the failing ones, or that they have not been read. */
function mainChecksLine(main: MainChecks | null): string {
  if (!main) return 'The checks on main have not been read yet.';
  const rollup = main.rollup ? main.rollup.toLowerCase() : 'none reported';
  const failing = main.failing.length ? `, failing ${main.failing.join(', ')}` : '';
  return `Checks on main: ${rollup}${failing}.`;
}

/** Where a repo's pull requests went in the window: merges and by whom, closes, the median times, and merge methods and mergers. */
function repoFlowLines(fl: RepoFlow): string[] {
  const by = fl.merged ? ` (${repoParts(fl.merged_by)})` : '';
  return [
    `Merged ${num(fl.merged)}${by}, landed elsewhere ${num(fl.landed_elsewhere)}.`,
    Object.keys(fl.closed).length ? `Closed without merging: ${repoParts(fl.closed, stateLabel)}.` : '',
    `Median ${durationText(fl.median_merge_secs) || 'unknown'} to merge, ${durationText(fl.median_response_secs) || 'unknown'} to the first maintainer response.`,
    fl.merged ? `Merge method: ${repoParts(fl.methods, (k) => k)}. Mergers: ${repoParts(fl.mergers, (k) => k)}.` : '',
  ].filter(Boolean);
}

/** A person's responses: how they answer maintainer requests and how maintainers first respond to them. */
function responseLines(r: PersonResponse, now: number): string[] {
  const their = r.their_answered
    ? `They answered ${num(r.their_answered)} maintainer requests in a median of ${durationText(r.their_median_secs)}.`
    : 'They have no answered maintainer requests.';
  const first = r.m_answered
    ? `Maintainers first responded to ${num(r.m_answered)} of their pull requests in a median of ${durationText(r.m_median_secs)}.`
    : 'No maintainer has responded to their pull requests yet.';
  return [
    their,
    r.unanswered ? `${num(r.unanswered)} requests are unanswered; the oldest was made ${ago(r.oldest_unanswered, now)} ago.` : '',
    first,
    r.awaiting_first ? `${num(r.awaiting_first)} await a first response; the oldest has waited ${ago(r.oldest_awaiting, now)}.` : '',
  ].filter(Boolean);
}

/** The reviews a person gave, with a maintainer's requests, holds, merges and closes. */
function givenLines(g: Given, maintainer: boolean): string[] {
  return [
    `${num(g.comments)} comments and ${num(g.reviews)} reviews on ${num(g.prs)} pull requests: ${num(g.approved)} approvals, ${num(g.changes_requested)} change requests.`,
    maintainer ? `${num(g.requests)} requests, ${num(g.holds)} holds, ${num(g.merges)} merges and ${num(g.closes)} closes.` : '',
  ].filter(Boolean);
}

/** The name of a detail table row: a module under its directory, or a row with an empty caret (`blank`) that lines it up with the directories that open. */
function detailName(name: string, sub: boolean, blank: boolean): HTMLElement {
  return el('span', { class: sub ? 'module' : '' }, blank ? el('span', { class: 'tw', 'aria-hidden': 'true' }) : null, name);
}

/** A count, muted when it is zero. */
const plainCount = (n: number): HTMLElement => el('span', { class: n ? '' : 'zero' }, num(n));

/** A ranking's lines cell, flagged with a note when stacked or cut-short pull requests make the count incomplete. */
function rankLines(r: Rank): HTMLElement {
  const notes = [
    r.stacked ? `${r.stacked} merged pull requests credit no lines: every commit was counted in an earlier one (stacked).` : '',
    r.truncated ? `${r.truncated} merged pull requests have a commit, file or review list the fetch cut short. A commit list not read in full credits every line to the author; a file list not read in full counts its unread lines as product lines.` : '',
  ].filter(Boolean).join('\n');
  return el('span', { class: notes ? 'flagged' : '', title: notes || null }, linesText(r.added, r.removed));
}

/** A ranking cell for a `type:` column, with a ? when a fallback rule set some of the count, or for any other numeric column. */
function rankOther(key: string, r: Rank): HTMLElement {
  if (key.startsWith('type:')) {
    const t = key.slice(5);
    const n = r.types[t] ?? 0;
    const g = r.guessed[t] ?? 0;
    return el('span', {}, plainCount(n), g ? el('span', { class: 'q', title: guessTip(t, n, g) }, '?') : null);
  }
  const v = (r as unknown as Record<string, unknown>)[key];
  return plainCount(typeof v === 'number' ? v : 0);
}

/** `rec` as "label count" pairs. */
const countParts = (rec: Record<string, number>, label: (k: string) => string): string => Object.entries(rec).map(([k, n]) => `${label(k)} ${n}`).join(', ');

/** Where a person's pull requests went: merged and by whom, landed elsewhere, closed, and the time to merge. */
function personFlowLines(fl: Flow): string[] {
  const by = fl.merged ? ` (${countParts(fl.merged_by, (k) => k.replaceAll('_', ' '))})` : '';
  return [
    `Merged ${num(fl.merged)}${by}, landed elsewhere ${num(fl.landed_elsewhere)}.`,
    Object.keys(fl.closed).length ? `Closed without merging: ${countParts(fl.closed, stateLabel)}.` : '',
    fl.median_merge_secs === null ? '' : `Median ${durationText(fl.median_merge_secs)} to merge, ${durationText(fl.median_ready_secs)} from ready.`,
  ].filter(Boolean);
}

/** The App cell's tooltip for a repo with parity numbers, or one not read or not accessible. */
function appReadTip(e: RepoEntry, p: Parity | null | undefined): string {
  if (e.inaccessible) return 'Not accessible';
  return p ? `Read at ${p.commit?.slice(0, 7) ?? 'HEAD'}` : 'Not read yet';
}

/** One line of the Stage chip's tooltip: the next stage, its points and its hours. */
function stepText(st: StageStep): string {
  const points = st.points === null ? '' : `, ${st.points} points`;
  const hours = st.hours ? `, ${hoursText(st.hours)}` : '';
  return `next: ${st.stage}${points}${hours}`;
}

/** A parity document's dates in the Freshness strip; without a date line, why, and its last commit time. */
function fileDates(f: DocFile): string {
  if (f.why) {
    const when = f.commit_date ? `: ${localTime(f.commit_date)}` : '';
    return `${f.why}${when}`;
  }
  return [f.reviewed && `reviewed ${f.reviewed}`, f.updated && `updated ${f.updated}`, f.generated && `generated ${f.generated}`].filter(Boolean).join(' · ');
}

/** A dimension's tooltip: its name, the one table it is in, and whether it is part of the row above. */
function dimTip(d: Dim): string {
  const lines = [d.name];
  if (d.only_in) lines.push(`Only in the ${d.only_in === 'w' ? 'weight' : 'By-dimension'} table`);
  if (d.child) lines.push('Part of the row above; left out of the sums');
  return lines.join('\n');
}

/** A checklist tier's tooltip: its rows by status. */
function tierTip(x: Counts): string {
  const parts = [`${x.done} done`];
  if (x.ahead) parts.push(`${x.ahead} ahead`);
  parts.push(`${x.partial} partial`, `${x.missing} missing`, `${x.excluded} out of scope`);
  if (x.unrecognized) parts.push(`${x.unrecognized} unrecognized`);
  if (x.not_measured) parts.push(`${x.not_measured} not measured`);
  return parts.join(', ');
}

/** The heading of the detail pane's areas table, saying when it is sorted by hours and why. */
function areasHeading(byHours: boolean, why: string | null): string {
  if (!byHours) return 'Areas';
  return why ? `Areas (sorted by hours: ${why})` : 'Areas (sorted by hours)';
}

/** The toolbar's refresh arrow, as an element (SVG needs its namespace). */
function refreshIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3');
  svg.append(path);
  return svg;
}

const FOCUSABLE = 'a[href], button, [tabindex="0"]';

/** Names a focusable element across rebuilds: its row, its column and its place in the cell. */
function focusKey(n: Element): string {
  const cell = n.closest('td');
  const row = n.closest('tr');
  if (!cell || !row) return '';
  return `${row.dataset.repo} ${cell.cellIndex} ${[...cell.querySelectorAll(FOCUSABLE)].indexOf(n)}`;
}

/** Whether any of `n` shows inside the scrolling `main` that holds it. */
function inView(n: Element): boolean {
  const box = n.closest('main')?.getBoundingClientRect();
  const r = n.getBoundingClientRect();
  return !!box && r.bottom > box.top && r.top < box.bottom && r.right > box.left && r.left < box.right;
}

/**
 * Starts the UI in the current document. Call once; returns a function that stops
 * its clocks. `prRoute` opens the PR tab at that view.
 */
export function start(api: Api, prRoute?: Route): () => void {
  const state: State = {
    snap: null,
    meta: {},
    view: prRoute ? 'prs' : viewOf(new URLSearchParams(location.search).get('view') ?? load<string>('view', 'repos')),
    sort: load<Sort>('sort', { key: 'urgency', dir: 'desc' }),
    order: load<string[]>('order', []),
    window: windowById(load('window', '')).id,
    hiddenKinds: load<string[]>('hiddenKinds', []),
    people: null,
    peopleWindow: windowById(load('peopleWindow', '7d')).id,
    peopleRepo: '',
    peopleSort: load<Sort>('peopleSort', { key: 'on_them', dir: 'desc' }),
    peopleOpen: new Set(),
    peopleMode: peopleModeIn(load<string>('peopleMode', 'work')),
    trackOpen: new Set(),
    rankMode: RANK_MODES.find((m) => m.id === load<string>('rankMode', 'merged'))?.id ?? 'merged',
    rankSort: load<Sort>('rankSort', { key: 'merged', dir: 'desc' }),
    rankOpen: new Set(),
    dirOpen: new Set(),
    repoOpen: new Set(),
    mineSort: load<Sort>('mineSort', { key: 'blocker', dir: 'asc' }),
    mineNeedsOnly: load('mineNeedsOnly', false),
    peopleQuery: '',
    peopleGroup: load('peopleGroup', false),
    groupClosed: new Set(load<string[]>('groupClosed', [])),
    parityView: load<string>('parityView', 'apps') === 'gaps' ? 'gaps' : 'apps',
    paritySort: load<Sort>('paritySort', { key: 'ready', dir: 'desc' }),
    audience: AUDIENCES.find((a) => a.id === load<string>('audience', 'full'))?.id ?? 'full',
    gapFilter: { ...NO_GAP_FILTER, ...load<Partial<GapFilter>>('gapFilter', {}) },
    gapSort: load<Sort | null>('gapSort', null),
    paritySel: null,
    detailOpen: false,
    detailBetaOnly: false,
  };

  /** A Breadth or Ready cell shows the percentage, or a dash whose tooltip
   * gives the reason, with an amber dot when the row exists but did not
   * parse. A click opens docs/target-app-parity.md on GitHub, or the
   * figure's row in ROADMAP.md when the repo has no such document. */
  function parityCell(entry: RepoEntry, field: ParityField): HTMLElement {
    const p = entry.parity;
    const pct = figurePct(p?.[field]);
    const text = pct === null ? '—' : formatPct(pct);
    const title = parityTip(p, field);
    if (!p) return el('span', { class: 'muted', title }, text);
    const f = p[field];
    const url = parityUrl(entry.repo, p, f);
    const cls = f.state === 'ok' ? '' : 'muted';
    const shown = url ? link(text, url, cls) : el('span', { class: 'muted' }, text);
    return el('span', { class: 'parity', title }, f.state === 'unreadable' && el('span', { class: 'warn-dot', 'aria-hidden': 'true' }), shown);
  }

  function openUrl(url: string, ev?: Event): void {
    ev?.preventDefault();
    ev?.stopPropagation();
    api.invoke('open_url', { url }).catch((e: unknown) => console.warn(e));
  }

  // A real anchor, so Tab reaches it and Enter opens it; the host opens the URL and the webview stays put.
  // A middle click opens it through the host too. A right click shows no webview menu, so its Open Link
  // item cannot load the page in the app window. `label` names a link whose text is only a number.
  const link = (text: string, url: string, cls = '', label?: string): HTMLElement =>
    el('a', {
      class: `link ${cls}`, href: url, draggable: 'false', 'aria-label': label, dataset: { url },
      onclick: (e: Event) => openUrl(url, e),
      onauxclick: (e: Event) => ((e as MouseEvent).button === 1 ? openUrl(url, e) : e.preventDefault()),
      oncontextmenu: (e: Event) => e.preventDefault(),
    }, text);

  /** The marker of a row the poller added, with Keep and Hide, which write the config file. */
  function addedControls(entry: RepoEntry): HTMLElement {
    const action = (label: string, cmd: string, title: string) => el('button', {
      class: 'added-action',
      title,
      // Stop the press from starting a row drag or opening the urgent view.
      onpointerdown: (e: Event) => e.stopPropagation(),
      onclick: (e: Event) => {
        e.stopPropagation();
        (e.currentTarget as HTMLButtonElement).disabled = true;
        api.invoke(cmd, { repo: entry.repo }).catch((err: unknown) => console.warn(err));
      },
    }, label);
    return el('span', { class: 'added' },
      el('span', { class: 'added-mark', title: 'Added because you have an open pull request here' }, 'added'),
      action('Keep', 'keep_repo', `Keep ${shortName(entry.repo)}: add it to repos in the config file`),
      action('Hide', 'hide_repo', `Hide ${shortName(entry.repo)}: add it to hidden_auto_repos in the config file, so it isn’t added again`));
  }

  /** The repo's app icon; repos without one (libraries) get a lettered tile, unfetched ones a blank. */
  function appIcon(entry: Pick<RepoEntry, 'repo'> & Partial<RepoEntry>): HTMLElement {
    if (entry.icon) return el('img', { class: 'app-icon', src: entry.icon, alt: '' });
    if (!entry.stats) return el('span', { class: 'app-icon pending', 'aria-hidden': 'true' });
    return el('span', { class: 'app-icon none', 'aria-hidden': 'true' }, shortName(entry.repo).charAt(0).toUpperCase());
  }

  /** A "3P" tag for repos outside our own GitHub org; null for ours. */
  const thirdPartyTag = (repo: string): HTMLElement | null =>
    isThirdParty(repo) ? el('span', { class: 'third-party', title: `Third-party app (${repo.split('/')[0]})` }, '3P') : null;

  /** Cell content for a column; its text is `displayValue`'s, which the highlight compares. */
  function cell(entry: RepoEntry, col: Column, now: number): Node {
    const v = value(entry, col.key, state.window);
    const text = displayValue(entry, col.key, state.window, now);
    const parity = PARITY_FIGURES[col.key];
    if (parity && !entry.inaccessible) return parityCell(entry, parity);
    if (col.key === 'name') {
      return el('span', { class: 'repo', title: repoTip(entry) }, el('span', { class: 'dot' }), appIcon(entry), link(text, gh(entry.repo)), thirdPartyTag(entry.repo),
        entry.auto ? addedControls(entry) : null);
    }
    if (col.key === 'category') return el('span', { class: v ? 'category' : 'muted' }, text);
    if (col.key === 'main_ci' && !entry.inaccessible) {
      const ci = entry.main_ci;
      const failing = mainCiFailing(ci);
      const title = mainCiTip(ci, localTime, entry.main_ci_error);
      if (failing === null) return el('span', { class: 'muted', title }, text);
      return el('span', { class: failing ? 'ci-fail' : 'ci-ok', title }, link(text, mainCiUrl(entry.repo, ci)));
    }
    if (!entry.stats) return entry.inaccessible ? document.createTextNode(text) : el('span', { class: 'muted' }, text);
    return statsCell(entry, entry.stats, col, v, text, now);
  }

  /** A column's cell for a repo that has stats; `text` is the cell's shown text. */
  function statsCell(entry: RepoEntry, s: RepoStats, col: Column, v: Value, text: string, now: number): Node {
    switch (col.key) {
      case 'urgency': {
        const a = Math.min(1, Number(v) / 350) * 0.45;
        return el('span', { class: 'urgency', style: `background: rgb(var(--hot-rgb) / ${a.toFixed(2)})` }, text);
      }
      case 'downloads_total':
        if (v === null) return el('span', { class: 'muted', title: 'Only known for All time: choose it in the dropdown above' }, text);
        return document.createTextNode(text);
      case 'critical_issues': return el('span', { class: v ? 'crit' : 'zero' }, text);
      case 'open_prs': return link(text, gh(entry.repo, '/pulls'), '', `${text} open pull requests in ${entry.repo}`);
      case 'open_issues': return link(text, gh(entry.repo, '/issues'), '', `${text} open issues in ${entry.repo}`);
      case 'recent_commits': case 'recent_prs': case 'recent_merged': case 'recent_issues': case 'recent_people':
        return recentCell(s, v, text, now);
      case 'commits_since_build': return sinceBuildCell(entry.repo, s, v, text);
      case 'pr_backlog':
        if (v === null) return el('span', { class: 'muted' }, text);
        return el('span', {
          class: v ? '' : 'zero',
          title: `${num(s.open_prs)} open PRs, ${num(s.since_build?.commits ?? 0)} unreleased commits`,
        }, text);
      case 'latest_build_rate':
        if (v === null) return el('span', { class: 'muted' }, text);
        return el('span', {
          class: v ? '' : 'zero',
          title: `${num(s.latest_build_downloads)} downloads of ${s.latest_build}, out ${ago(s.latest_build_at, Date.parse(String(entry.fetched_at)))} when counted`,
        }, text);
      case 'latest_build': return latestBuildCell(entry.repo, s, v, text);
    }
    if (col.kind === 'date') return dateCell(col.key, v, text, now);
    return document.createTextNode(text);
  }

  /** A recent-activity cell; in the release window its tooltip names the release the count starts at. */
  function recentCell(s: RepoStats, v: Value, text: string, now: number): HTMLElement {
    if (v === null) {
      const why = state.window === 'release' && !s.latest_build ? 'No release yet' : 'Not fetched yet for this window';
      return el('span', { class: 'muted', title: why }, text);
    }
    let tip: string | null = null;
    if (state.window === 'release') tip = `Since ${s.latest_build}, published ${localTime(s.latest_build_at)} (${ago(s.latest_build_at, now)} ago)`;
    return el('span', { class: v ? 'active' : 'zero', title: tip }, text);
  }

  /** The commits-since-release cell: the count links to the compare view, and the tooltip says how it was counted. */
  function sinceBuildCell(repo: string, s: RepoStats, v: Value, text: string): HTMLElement {
    const lag = s.since_build;
    if (!lag) return el('span', { class: 'muted' }, text);
    const counted = lag.from_sha ? `, counted from ${shortSha(lag.from_sha)}` : '';
    const tip = {
      exact: `${num(v)} commits on main since ${s.latest_build} (${shortSha(lag.from_sha)})`,
      branched: `${s.latest_build}’s commit isn’t on main: ~${num(v)} commits on main since the two split`,
      by_date: `${s.latest_build}’s commit shares no history with main: ~${num(v)} commits on main are newer than it${counted}`,
    }[lag.basis];
    const from = lag.basis === 'by_date' ? lag.from_sha : s.latest_build;
    if (!from) return el('span', { title: tip }, text);
    return el('span', { title: tip }, link(text, gh(repo, `/compare/${encodeURIComponent(from)}...HEAD`), v ? '' : 'zero', tip));
  }

  /** The latest release cell: the tag is a link, and a pre-release adds a PRE badge after it, matching `text`. */
  function latestBuildCell(repo: string, s: RepoStats, v: Value, text: string): HTMLElement {
    if (!v) return el('span', { class: 'muted' }, text);
    return el('span', {}, link(String(v), gh(repo, `/releases/tag/${encodeURIComponent(v)}`)),
      s.latest_build_prerelease ? el('span', { class: 'pre' }, 'PRE') : null);
  }

  /** The Fetched cell: the data's age and the row's refresh button. The cell
   * is built once per row. Later renders change only the age text, its
   * tooltip and `muted` class, and the button's spin and tooltip. */
  function updateFetched(td: HTMLTableCellElement, entry: RepoEntry, now: number): void {
    let box = td.firstElementChild;
    if (!box?.classList.contains('fetched')) {
      box = el('span', { class: 'fetched' }, el('span'), rowRefresh(entry.repo));
      td.replaceChildren(box);
    }
    const age = box.firstElementChild as HTMLElement;
    const text = displayValue(entry, 'fetched', state.window, now);
    if (age.textContent !== text) age.textContent = text;
    const checked = checkedAfterFetch(entry);
    age.title = entry.fetched_at
      ? [`Fetched ${localTime(entry.fetched_at)}`, checked && `Checked ${localTime(checked)}; nothing had changed since the fetch`].filter(Boolean).join('\n')
      : 'Not fetched yet';
    age.classList.toggle('muted', !entry.fetched_at);
    const button = box.lastElementChild as HTMLButtonElement;
    const busy = state.snap ? isRefreshing(state.snap, entry.repo) : false;
    button.classList.toggle('spinning', busy);
    button.title = busy ? 'Refreshing this repo…' : `Refresh only ${shortName(entry.repo)}`;
  }

  /** The tiny button that refetches just this row; `updateFetched` sets its spin and tooltip. */
  function rowRefresh(repo: string): HTMLButtonElement {
    return el('button', {
      class: 'row-refresh',
      'aria-label': `Refresh ${shortName(repo)}`,
      onclick: (e: Event) => {
        e.stopPropagation();
        (e.currentTarget as HTMLElement).classList.add('spinning');
        api.invoke('refresh_repo', { repo }).catch((err: unknown) => console.warn(err));
      },
    }, refreshIcon());
  }

  // ───────────────────────────── rendering ─────────────────────────────

  /** The header rows, built once and updated in place: rebuilding them would
   * destroy the window dropdown, closing it mid-choice whenever a poll or the
   * clock re-renders. */
  let groupRow: HTMLTableRowElement | null = null;
  let colsRow: HTMLTableRowElement | null = null;

  function renderHead(): void {
    if (!groupRow) {
      const row = el('tr', { class: 'groups' });
      let prev: string | null = null;
      for (const c of COLUMNS) {
        if (c.group === prev) { (row.lastChild as HTMLTableCellElement).colSpan += 1; continue; }
        prev = c.group;
        row.append(el('th', { class: c.group ? 'group-start' : '' }, c.group === RECENT ? windowPicker() : c.group));
      }
      colsRow = el('tr', { class: 'cols' }, COLUMNS.map((c) => el('th', {
        onclick: () => {
          state.sort = nextSort(state.sort, c.key);
          save('sort', state.sort);
          render();
        },
      }, c.label)));
      $('thead').replaceChildren(row, colsRow);
      groupRow = row;
    }
    const picker = groupRow.querySelector<HTMLSelectElement>('.window-picker')!;
    if (picker.value !== state.window) picker.value = state.window;
    const verticalHeadings = state.meta.table_headings?.downloads === 'vertical';
    $('table').classList.toggle('vertical-headings', verticalHeadings);
    const cols = colsRow!;
    COLUMNS.forEach((c, i) => {
      const sorted = state.sort.key === c.key;
      const vertical = verticalHeadings && c.kind !== 'text';
      const th = cols.cells[i]!;
      th.title = c.title?.replace('{span}', windowById(state.window).span) ?? `Sort by ${c.label}`;
      th.className = classes(sorted && 'sorted', sorted && state.sort.dir === 'asc' && 'asc', groupStart(i), vertical && 'vertical');
      th.replaceChildren(headingLabel(c.label, vertical) as Node);
    });
  }

  /** The dropdown that heads the recent-activity columns. */
  function windowPicker(): HTMLSelectElement {
    return el('select', {
      class: 'window-picker',
      'aria-label': 'Time window for recent activity',
      title: 'Time window for the activity columns',
      onchange: (e: Event) => { state.window = (e.target as HTMLSelectElement).value; save('window', state.window); render(); },
    }, WINDOWS.map((w) => el('option', { value: w.id }, w.label)));
  }

  function groupStart(i: number): string {
    return i > 0 && COLUMNS[i - 1]!.group !== COLUMNS[i]!.group ? 'group-start' : '';
  }

  /** The repos the toggles beside the tabs leave showing. */
  const shownRepos = (snap: Snapshot): RepoEntry[] =>
    snap.repos.filter((r) => !isRepoHidden(r.repo, r.category, state.hiddenKinds));

  // Rows are kept per repo, and their cells are updated in place. While the
  // pointer is over the rows, a snapshot or the clock leaves their order
  // alone, and the order is applied when the pointer leaves. Sorting, window
  // changes and drops apply it at once.

  const rows = new Map<string, HTMLTableRowElement>();
  let emptyRow: HTMLTableRowElement | null = null;
  let footRow: HTMLTableRowElement | null = null;
  let hovering = false;
  let pendingOrder = false;

  function newRow(repo: string): HTMLTableRowElement {
    const tr: HTMLTableRowElement = el('tr', {
      dataset: { repo },
      title: 'Click for this repo’s PRs and issues · drag to reorder',
      onpointerdown: startRowDrag,
      onclick: () => {
        if (justDragged) return;
        prs.openRepo(tr.dataset.repo ?? '');
        setView('prs');
      },
    }, COLUMNS.map((_, i) => el('td', { class: groupStart(i) })));
    return tr;
  }

  function updateRow(tr: HTMLTableRowElement, entry: RepoEntry, snap: Snapshot, now: number): void {
    const stale = isStale(entry, snap.stale_after_secs, now);
    tr.className = classes(stale && 'stale', entry.error && 'error', snap.fetching === entry.repo && 'fetching');
    COLUMNS.forEach((c, i) => {
      if (c.key === 'fetched') updateFetched(tr.cells[i]!, entry, now);
      else setCell(tr.cells[i]!, cell(entry, c, now));
    });
  }

  /** How long a changed cell stays highlighted. It matches `td.changed`'s animation in style.css. */
  const FLASH_MS = 2500;
  const flashTimers = new WeakMap<HTMLTableCellElement, ReturnType<typeof setTimeout>>();
  const flashStarts = new WeakMap<HTMLTableCellElement, number>();

  /** Highlights a cell for FLASH_MS, restarting the highlight if it is already on. */
  function flash(td: HTMLTableCellElement): void {
    clearTimeout(flashTimers.get(td));
    td.classList.remove('changed');
    td.style.animationDelay = '';
    td.getBoundingClientRect(); // Forcing a reflow makes the animation start again.
    td.classList.add('changed');
    flashStarts.set(td, Date.now());
    flashTimers.set(td, setTimeout(() => {
      td.classList.remove('changed');
      td.style.animationDelay = '';
      flashTimers.delete(td);
    }, FLASH_MS));
  }

  /** The browser starts a cell's animation over when its row moves or the
   * table is shown again. A negative delay continues each highlight in
   * `cells` from where its timer is. Call it only for cells whose animation
   * restarted: on a running animation the delay moves it forward. */
  function resumeFlashes(cells: Iterable<HTMLTableCellElement>): void {
    const now = Date.now();
    for (const td of cells) {
      const start = flashStarts.get(td);
      if (start !== undefined && td.classList.contains('changed')) td.style.animationDelay = `${start - now}ms`;
    }
  }

  /** Highlights the cells whose shown text differs between `prev`'s entries and the snapshot just drawn. */
  function flashChanges(prev: ReadonlyMap<string, RepoEntry>, snap: Snapshot): void {
    // A hidden table shows nothing, and mid-drag render() leaves the cells as they were.
    if (state.view !== 'repos' || drag?.moved) return;
    const now = Date.now();
    for (const entry of snap.repos) {
      const tr = rows.get(entry.repo);
      if (!tr) continue;
      for (const key of changedCells(prev.get(entry.repo), entry, state.window, now)) {
        flash(tr.cells[COLUMNS.findIndex((c) => c.key === key)]!);
      }
    }
  }

  /** Puts `want` in order at the top of `tbody`, moving only rows that are out of place, and removes the rest. */
  function placeRows(tbody: HTMLElement, want: readonly HTMLTableRowElement[]): void {
    let at = tbody.firstElementChild;
    for (const tr of want) {
      if (tr === at) { at = at.nextElementSibling; continue; }
      if (at) at.before(tr);
      else tbody.append(tr);
      resumeFlashes(tr.cells);
    }
    while (at) { const next = at.nextElementSibling; at.remove(); at = next; }
  }

  function renderTable(snap: Snapshot, reason: Reason): void {
    renderHead();
    const tbody = $('tbody');
    // A cell drawn again, or a row moved, loses the keyboard focus.
    const restoreFocus = holdFocus(tbody);
    const shown = shownRepos(snap);
    const entries = orderedEntries(shown, state.sort, state.order, state.window);
    const now = Date.now();
    const configured = new Set(entries.map((e) => e.repo));
    for (const [repo, tr] of rows) if (!configured.has(repo)) { tr.remove(); rows.delete(repo); }
    const want = entries.map((e) => {
      let tr = rows.get(e.repo);
      if (!tr) { tr = newRow(e.repo); rows.set(e.repo, tr); }
      updateRow(tr, e, snap, now);
      return tr;
    });
    if (!want.length) {
      const why = snap.repos.length ? 'Every repo is hidden by the toggles beside the tabs.' : 'No repositories configured. Add some in Settings.';
      emptyRow ??= el('tr', {}, el('td', { colspan: COLUMNS.length, class: 'empty' }));
      emptyRow.cells[0]!.textContent = why;
      tbody.replaceChildren(emptyRow);
      pendingOrder = false;
    } else if (hovering && reason !== 'user') {
      emptyRow?.remove();
      for (const tr of want) if (tr.parentNode !== tbody) tbody.append(tr);
      pendingOrder = want.some((tr, i) => tbody.children[i] !== tr);
    } else {
      placeRows(tbody, want);
      pendingOrder = false;
    }
    restoreFocus();
    const t = totals(shown, state.window);
    const foot = footRow ??= el('tr', {}, COLUMNS.map((c, i) => el('td', {
      class: groupStart(i),
      title: c.key === 'pr_backlog' ? 'Open PRs per unreleased commit for repos with known open PR and unreleased counts' : null,
    })));
    if (foot.parentNode !== $('tfoot')) $('tfoot').replaceChildren(foot);
    COLUMNS.forEach((c, i) => {
      foot.cells[i]!.textContent = footText(c, i, shown, t, state.window);
    });
  }

  /** Notes the focused element in `list`. The returned function, called after `list` is rebuilt,
   * focuses the same element again, or the one now at its position, or the last one, or the
   * refresh button when `list` has none left. When the focused element was in view, the new one
   * is scrolled into view as far as needed; otherwise the scroll position stays. */
  function holdFocus(list: HTMLElement): () => void {
    const active = document.activeElement;
    if (!active || !list.contains(active)) return () => {};
    const index = [...list.querySelectorAll(FOCUSABLE)].indexOf(active);
    const key = focusKey(active);
    const shown = inView(active);
    return () => {
      const after = [...list.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const next = after.find((n) => focusKey(n) === key) ?? after[Math.min(index, after.length - 1)] ?? $('refresh');
      next.focus({ preventScroll: true });
      if (shown) next.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
  }

  // ───────────────────────────── row dragging ─────────────────────────────
  // Pointer events rather than HTML5 drag and drop, which the webview's own
  // file-drop handling can swallow. A press turns into a drag once it moves a
  // few pixels; until then it is an ordinary click. Dropping saves the order on
  // screen and switches the table to it; clicking a column sorts again.

  let drag: { row: HTMLTableRowElement; startY: number; moved: boolean } | null = null;
  let justDragged = false;

  function startRowDrag(e: PointerEvent): void {
    if (e.button !== 0 || (e.target as Element).closest('.link, .row-refresh, .caret')) return;
    drag = { row: e.currentTarget as HTMLTableRowElement, startY: e.clientY, moved: false };
    window.addEventListener('pointermove', moveRowDrag);
    window.addEventListener('pointerup', endRowDrag);
    window.addEventListener('pointercancel', cancelRowDrag);
  }

  function moveRowDrag(e: PointerEvent): void {
    if (!drag) return;
    if (!drag.moved) {
      if (Math.abs(e.clientY - drag.startY) < 5) return;
      drag.moved = true;
      drag.row.classList.add('dragging');
      document.body.classList.add('reordering');
      window.getSelection()?.removeAllRanges();
    }
    const main = $('repos-view');
    const box = main.getBoundingClientRect();
    if (e.clientY < box.top + 50) main.scrollTop -= 12;
    else if (e.clientY > box.bottom - 40) main.scrollTop += 12;

    const tbody = $('tbody');
    const others = [...tbody.children].filter((r) => r !== drag!.row);
    const mids = others.map((r) => { const b = r.getBoundingClientRect(); return b.top + b.height / 2; });
    const next = others[dropIndex(mids, e.clientY)] ?? null;
    if (drag.row.nextSibling !== next) { tbody.insertBefore(drag.row, next); resumeFlashes(drag.row.cells); }
  }

  /** Ends a press; true if it had become a drag. */
  function finishRowDrag(): boolean {
    window.removeEventListener('pointermove', moveRowDrag);
    window.removeEventListener('pointerup', endRowDrag);
    window.removeEventListener('pointercancel', cancelRowDrag);
    document.body.classList.remove('reordering');
    const moved = drag?.moved ?? false;
    drag = null;
    return moved;
  }

  function endRowDrag(): void {
    if (!finishRowDrag()) return;
    // The click that follows this pointerup must not open the repo's page.
    justDragged = true;
    setTimeout(() => { justDragged = false; });
    const dragged = [...$('tbody').children].map((r) => (r as HTMLElement).dataset.repo ?? '').filter(Boolean);
    state.order = reorderVisible(manualOrder(state.snap?.repos ?? [], state.order).map((r) => r.repo), dragged);
    state.sort = { key: MANUAL };
    save('order', state.order);
    save('sort', state.sort);
    render();
  }

  function cancelRowDrag(): void {
    if (finishRowDrag()) render();
  }

  // ───────────────────────────── people ─────────────────────────────
  // The People tab: one row per person, and a caret that opens a row per
  // repo and the person's detail; or the rankings. The data is the view
  // `get_people` and `craft:people` send. The tab is drawn again for a new
  // view, the user's own changes, a changed repo list and when it is shown,
  // and keeps the focused caret. The clock and a snapshot update only the
  // records' age.

  /** What the People tab and a repo's caret say before `get_people` has records; the browser preview never has any. */
  const NO_RECORDS = 'No pull request records yet. The app reads them after each repo’s fetch; the browser preview has none.';

  /** The repos the People picker lists, so a poll leaves an open dropdown alone. */
  let peoplePickerRepos: string | null = null;
  /** Set when the People tab has to be drawn again at the next render. */
  let peopleRedraw = true;
  let peopleScopeKey: string | undefined;
  let peopleRequest = 0;
  let peopleLoading = false;

  function refreshPeopleScope(force = false): void {
    if (state.hiddenKinds.length && !state.snap) return;
    const repos = state.hiddenKinds.length ? shownRepos(state.snap!).map((r) => r.repo) : undefined;
    const key = repos ? JSON.stringify(repos.map((r) => r.toLowerCase())) : '*';
    if (!force && key === peopleScopeKey) return;
    const changed = key !== peopleScopeKey;
    peopleLoading = repos !== undefined || peopleScopeKey !== undefined;
    peopleScopeKey = key;
    const request = ++peopleRequest;
    if (changed) {
      state.people = null;
      personDetails.clear();
      repoDetails.clear();
      generation += 1;
      renderPeopleBadge();
      mineRedraw = true;
      redrawPeople();
    }
    api.invoke<PeopleView | null>('get_people', repos ? { repos } : {})
      .then((v) => {
        if (request !== peopleRequest) return;
        state.people = v;
        peopleLoading = false;
        newPeopleView();
        renderPeopleBadge();
        mineRedraw = true;
        redrawPeople();
      })
      .catch((e: unknown) => {
        console.warn(e);
        if (request !== peopleRequest) return;
        peopleLoading = false;
        redrawPeople();
      });
  }

  /** Draws the People tab again, and the open carets of the Repos table. */
  function redrawPeople(): void {
    peopleRedraw = true;
    repoDetailRedraw = true;
    render();
  }

  /** A state as a chip: dotted when it was read from comment text, with a ? at low confidence. A click opens the matched comment. */
  function stateChip(w: WorkState): HTMLElement {
    const url = w.evidence?.url;
    return el('span', {
      class: classes('wstate', w.guess && 'guess', w.low && 'low', w.state === NOT_READ_YET && 'unread'),
      title: stateTip(w),
      dataset: url ? { url } : {},
      onclick: url ? (e: Event) => openUrl(url, e) : null,
    }, stateLabel(w.state), w.low ? el('span', { class: 'q', 'aria-label': 'low confidence' }, '?') : null);
  }

  /** One state's chip in a person's breakdown, with the part read from comment text. */
  function stateGroupChip(s: StateTime): HTMLElement {
    const tip = s.state === NOT_READ_YET ? stateTip(s.items[0]!.work) : [
      `${stateLabel(s.state)}: ${countText(s.items.length, s.guessed)}`,
      s.guessed ? `${fromTextTip(s.items.length, s.guessed)}; hover an item’s state for its rule and sentence.` : 'Read from GitHub fields.',
      s.low ? `${s.low} at low confidence.` : '',
    ].filter(Boolean).join('\n');
    return el('span', { class: classes('wstate', s.guessed > 0 && 'guess', s.state === NOT_READ_YET && 'unread'), title: tip },
      stateLabel(s.state), s.low ? el('span', { class: 'q', 'aria-label': 'low confidence' }, '?') : null);
  }

  /** A count cell: dotted, with the part read from comment text, when there is one. */
  function countCell(n: number, guessed: number): HTMLElement {
    const plain = n ? '' : 'zero';
    return el('span', {
      class: guessed ? 'guess-count' : plain,
      title: guessed ? fromTextTip(n, guessed) : null,
    }, countText(n, guessed));
  }

  function itemLine(i: Item, now: number, withAuthor = false): HTMLElement {
    return el('div', {},
      link(`#${i.number}`, i.url), ' ', i.title, ' ',
      el('span', { class: 'muted' }, [withAuthor && i.author, shortName(i.repo), stateAge(i, now)].filter(Boolean).join(', ')),
      ' ', stateChip(i.work));
  }

  /** A person's first cell: the caret that opens their repos, or in repo section `group` their detail there, their login and their name. */
  function personCell(p: PersonRow, open: boolean, group: string): HTMLTableCellElement {
    const openKey = group ? `${group}|${p.key}` : p.key;
    const what = group ? `${p.login}’s detail in ${shortName(group)}` : `${p.login} by repo`;
    return el('td', { class: 'person' },
      el('button', {
        class: 'caret',
        'aria-expanded': String(open),
        'aria-label': `${open ? 'Hide' : 'Show'} ${what}`,
        dataset: { focus: `caret:${openKey}` },
        onclick: () => togglePerson(openKey),
      }, open ? '▾' : '▸'),
      link(p.login, `https://github.com/${p.login}`, 'who'),
      p.name ? el('span', { class: 'name', title: p.name }, p.name) : null);
  }

  /** A person's row, or with `repo` one of the per-repo rows under it. `group` is the repo section a grouped row is in. */
  function personRow(f: PersonFigures, p: PersonRow, open: boolean, repo = '', group = ''): HTMLTableRowElement {
    const entry = state.snap?.repos.find((e) => e.repo === repo);
    const first = repo
      ? el('td', { class: 'person' }, appIcon(entry ?? { repo }), ' ', shortName(repo))
      : personCell(p, open, group);
    const others = Object.entries(f.onOthers).map(([role, n]) => `${ROLE_LABELS[role as keyof typeof ROLE_LABELS]} ${n}`).join(', ');
    const plain = (n: number) => el('span', { class: n ? '' : 'zero' }, num(n));
    const cells: Node[] = [
      countCell(f.open, f.openGuessed),
      countCell(f.onThem, f.onThemGuessed),
      el('span', { class: f.onOthersTotal ? '' : 'zero', title: others ? `Waiting on ${others}` : null }, num(f.onOthersTotal)),
      countCell(f.held, f.heldGuessed),
      plain(f.merged),
      plain(f.landed),
      plain(f.closed),
      el('span', {}, durationText(f.mergeMedian)),
      el('span', {}, f.landedRate === null ? '' : `${Math.round(f.landedRate * 100)}%`),
      el('span', { title: f.unanswered ? `${f.unanswered} requests unanswered` : null }, durationText(f.theirResponse), f.unanswered ? el('span', { class: 'old' }, ` · ${f.unanswered} open`) : null),
      el('span', { title: f.awaitingFirst ? `${f.awaitingFirst} awaiting a first response` : null }, durationText(f.responseToThem), f.awaitingFirst ? el('span', { class: 'old' }, ` · ${f.awaitingFirst} waiting`) : null),
      plain(f.reviews),
    ];
    return el('tr', { class: repo ? 'sub' : 'person-row', dataset: { key: p.key, repo, group } }, first, ...cells.map((c) => el('td', {}, c)));
  }

  /** The detail under an open person: open work by state with time in state, work waiting on them, holds, responses, reviews given and flow, in `repo` ('' for every repo). */
  function personDetail(v: PeopleView, p: PersonRow, f: PersonFigures, now: number, repo: string): HTMLElement {
    const items = repoItems(v, repo);
    const own = items.filter((i) => i.author === p.key);
    const theirs = items.filter((i) => i.author !== p.key && waitsOn(i, p.key));
    const holds = own.filter((i) => i.work.hold);
    const parked = own.filter((i) => i.work.state === 'author_declared_hold');
    const responses = f.response ? responseLines(f.response, now) : [];
    const maintainer = p.maintainer_of.length > 0;
    const given = f.given ? givenLines(f.given, maintainer) : [];
    if (maintainer) {
      const answeredQueue = items.filter((i) => i.work.state === 'author_responded_awaiting_maintainer' && waitsOn(i, p.key)).length;
      given.push(`${num(answeredQueue)} authors have answered their requests and wait on them.`);
    }
    const flow = f.flow ? personFlowLines(f.flow) : [];
    const windowLabel = windowById(state.peopleWindow).label.toLowerCase();
    const where = repo ? `Where their work went in ${shortName(repo)}` : 'Where their work went';
    return el('div', { class: 'person-detail' },
      detailSection('Open work by state', ...stateGroups(own, now)),
      detailSection('Waiting on them', theirs.length ? el('div', {}, theirs.map((i) => itemLine(i, now, true))) : noneLine('Nothing else waits on them.')),
      detailSection('Held for the owner',
        holds.length ? el('div', {}, holds.map((i) => holdLine(i, now))) : noneLine('None of their pull requests is held.'),
        parked.length ? el('div', {}, el('div', { class: 'muted small' }, 'Parked by them pending a decision'), parked.map((i) => itemLine(i, now))) : null),
      detailSection('Responses', ...smallLines(responses, 'No pull requests.')),
      detailSection(`Reviews given, ${windowLabel}`, ...smallLines(given, 'None in this window.')),
      detailSection(`Flow, ${windowLabel}`, ...smallLines(flow, 'Nothing merged or closed in this window.')),
      el('div', { class: 'wide' }, el('h4', {}, `${where}, ${windowLabel}`), personTables(p.key, repo)));
  }

  /** A person's open work grouped by who it waits on and by state, with time in state and the oldest items. */
  function stateGroups(own: readonly Item[], now: number): HTMLElement[] {
    const groups = stateBreakdown(own, now).map((g) => el('div', {},
      el('div', { class: 'muted small' }, roleHeading(g.role)),
      el('ul', {}, g.states.map((s) => el('li', {},
        el('div', { class: 'state-line' }, stateGroupChip(s), el('span', {}, countText(s.items.length, s.guessed)),
          el('span', { class: 'muted' }, stateAgeNote(s))),
        el('div', { class: 'oldest' }, s.oldest.map((i) => itemLine(i, now))))))));
    return groups.length ? groups : [noneLine('No open pull requests.')];
  }

  /** A held item: its link, title, how long and by whom it is held, and its state. */
  function holdLine(i: Item, now: number): HTMLElement {
    const h = i.work.hold!;
    const bits = [`held ${ago(h.since, now)}`, h.by && `by ${h.by}`, h.category, h.reaffirmed && `held again ${ago(h.reaffirmed, now)} ago`];
    return el('div', {}, link(`#${i.number}`, i.url), ' ', i.title, ' ', el('span', { class: 'muted' }, bits.filter(Boolean).join(', ')), ' ', stateChip(i.work));
  }

  function togglePerson(key: string): void {
    if (state.peopleOpen.has(key)) state.peopleOpen.delete(key); else state.peopleOpen.add(key);
    redrawPeople();
  }

  // The carets' tables come from the host when a caret opens:
  // `person_detail(login, window, repo)` and `repo_detail(repo, window)`.
  // Answers are kept by person or repo and window. After a new People view,
  // a kept answer is still shown while the host is asked again, and the new
  // answer replaces it.

  /** A kept answer: `gen` is the People view it was asked under, `read` the last view a render read it in. */
  type Kept<T> = { value: T | null; gen: number; read: number };
  const personDetails = new Map<string, Kept<PersonDetail>>();
  const repoDetails = new Map<string, Kept<RepoPeople>>();
  const asking = new Set<string>();
  /** Counts People views: an answer asked for before the latest one is dropped. */
  let generation = 0;

  /** The kept answer to `cmd` for `key`, asking the host again when it is from an earlier People view; undefined while the first is asked. */
  function ask<T>(cache: Map<string, Kept<T>>, cmd: string, key: string, args: Record<string, unknown>): T | null | undefined {
    const kept = cache.get(key);
    if (kept) kept.read = generation;
    if (kept?.gen === generation) return kept.value;
    const asked = generation;
    const tag = `${asked}|${cmd}|${key}`;
    if (!asking.has(tag)) {
      asking.add(tag);
      const keep = (d: T | null) => { if (asked === generation) cache.set(key, { value: d, gen: asked, read: asked }); };
      api.invoke<T | null>(cmd, args)
        .then((d) => keep(d ?? null))
        // A failed request keeps the earlier answer when there is one.
        .catch((e: unknown) => { console.warn(e); keep(cache.get(key)?.value ?? null); })
        .finally(() => { asking.delete(tag); redrawPeople(); });
    }
    return kept?.value;
  }

  /** Starts a new People view: answers no render read in the last one are dropped, and the rest are asked again when next read. */
  function newPeopleView(): void {
    for (const cache of [personDetails, repoDetails] as Map<string, Kept<unknown>>[]) {
      for (const [key, kept] of cache) if (kept.read < generation) cache.delete(key);
    }
    generation += 1;
  }

  /** `key`'s tables in `window`, in `repo` alone when it is not ''. */
  const personDetailOf = (key: string, window: string, repo: string) =>
    ask<PersonDetail>(personDetails, 'person_detail', `${key}|${window}|${repo}`, {
      login: key, window, ...(repo ? { repo } : {}),
      ...(state.hiddenKinds.length && state.snap ? { repos: shownRepos(state.snap).map((r) => r.repo) } : {}),
    });
  const repoDetailOf = (repo: string, window: string) =>
    ask<RepoPeople>(repoDetails, 'repo_detail', `${repo}|${window}`, { repo, window });

  /** A share of the person's own total as a bar and a percentage. */
  function shareBar(share: number): HTMLElement {
    const pct = Math.round(share * 100);
    return el('span', { class: 'share', title: `${pct}% of their own total` },
      el('span', { class: 'share-bar' }, el('span', { class: 'share-fill', style: `width: ${pct}%` })), el('span', { class: 'share-pct' }, `${pct}%`));
  }

  /** The caret and name of a directory row whose modules under src/ open under it; `openKey` is `dirOf|directory`. */
  function dirToggle(openKey: string, name: string): HTMLElement {
    const open = state.dirOpen.has(openKey);
    return el('button', {
      class: 'dir-toggle', 'aria-expanded': String(open), dataset: { focus: `dir:${openKey}` },
      title: `${open ? 'Hide' : 'Show'} the modules under ${name}/src/`,
      onclick: () => {
        if (open) state.dirOpen.delete(openKey);
        else state.dirOpen.add(openKey);
        redrawPeople();
      },
    }, el('span', { class: 'tw', 'aria-hidden': 'true' }, open ? '▾' : '▸'), name);
  }

  /** One of a person's detail tables. `repoCols` adds merges, reviews and review commits; `label` names a row. */
  function detailTable(title: string, list: readonly DetailRow[], opts: { repoCols?: boolean; label?: (k: string) => string; type?: boolean; dirOf?: string } = {}): HTMLElement {
    // [header, column class]; style.css gives each class a fixed width.
    const cols: [string, string][] = [['', 'name'], ['Merged', 'n'], ['Lines', 'lines'], ['Share', 'share'],
      ...(opts.repoCols ? [['Merges', 'n'], ['Reviews', 'n'], ['Review commits', 'wide-n']] as [string, string][] : [])];
    const body = el('tbody');
    const dirs = opts.dirOf !== undefined;
    const line = (r: DetailRow, sub: boolean) => {
      const name = opts.label?.(r.key) ?? r.key;
      // A directory with modules under src/ opens them; the others get an
      // empty caret of the same width.
      const first = dirs && !sub && r.children.length ? dirToggle(`${opts.dirOf}|${r.key}`, name) : detailName(name, sub, dirs && !sub);
      const guess = opts.type && r.guessed ? el('span', { class: 'q', title: `${guessTip(r.key, r.merged, r.guessed)}\n${r.rules.join('\n')}` }, '?') : null;
      return el('tr', { class: sub ? 'sub' : '' },
        el('td', { title: [name, ...(opts.type ? [] : r.rules)].join('\n') }, first, guess),
        el('td', {}, num(r.merged)),
        el('td', {}, linesText(r.added, r.removed)),
        el('td', { class: 'share-td' }, shareBar(r.share)),
        ...(opts.repoCols ? [el('td', {}, num(r.merges)), el('td', {}, num(r.reviews)), el('td', {}, num(r.review_commits))] : []));
    };
    for (const r of list) {
      body.append(line(r, false));
      if (dirs && state.dirOpen.has(`${opts.dirOf}|${r.key}`)) for (const c of r.children) body.append(line(c, true));
    }
    if (!list.length) body.append(el('tr', {}, el('td', { colspan: cols.length, class: 'muted' }, 'Nothing in this window.')));
    return el('div', { class: classes('work-table', opts.repoCols && 'wide') }, el('h4', {}, title),
      el('table', { class: classes('figures', 'fixed', opts.repoCols && 'repo-cols') },
        el('colgroup', {}, cols.map(([, c]) => el('col', { class: `c-${c}` }))),
        el('thead', {}, el('tr', {}, cols.map(([h]) => el('th', {}, h)))), body));
  }

  /** Where a person's work went in the People window: by repository, area, type and directory; in `repo` alone when it is not ''. */
  function personTables(key: string, repo = ''): HTMLElement {
    const d = personDetailOf(key, state.peopleWindow, repo);
    if (d === undefined) return el('p', { class: 'muted small' }, 'Loading where their work went…');
    if (d === null) return el('p', { class: 'muted small' }, 'Not available until the pull request records are read.');
    const windowLabel = windowById(state.peopleWindow).label.toLowerCase();
    return el('div', { class: 'work-tables' },
      el('p', { class: 'muted small' }, `${workLead(d.merged, d.added, d.removed, windowLabel)} ${TIME_NOTE}`),
      detailTable('By repository', d.by_repo, { repoCols: true, label: shortName }),
      // The three narrow tables share a grid with no full-width row.
      el('div', { class: 'work-small' },
        detailTable('By area', d.by_area),
        detailTable('By type', d.by_type, { type: true }),
        detailTable('By directory', d.by_dir, { dirOf: repo ? `${repo}|${d.key}` : d.key })));
  }

  /** An unverified marker for a count from a batch-branch repository. */
  const unverified = (on: boolean) => (on ? el('span', { class: 'unverified', title: UNVERIFIED_TIP }, '*') : null);

  /** The person cell of a ranking row: a caret that opens where their work went when `focusPrefix` is set, their login and name. `openKey` names the caret in `state.rankOpen`. */
  function rankPerson(row: RankRow, open: boolean, focusPrefix: string, openKey: string): HTMLElement {
    let caret: HTMLElement | null = null;
    if (focusPrefix) {
      caret = el('button', {
        class: 'caret', 'aria-expanded': String(open), 'aria-label': `${open ? 'Hide' : 'Show'} where ${row.login}’s work went`,
        dataset: { focus: `${focusPrefix}:${openKey}` },
        onclick: () => {
          if (state.rankOpen.has(openKey)) state.rankOpen.delete(openKey);
          else state.rankOpen.add(openKey);
          redrawPeople();
        },
      }, open ? '▾' : '▸');
    }
    return el('span', { class: 'person' }, caret,
      link(row.login, `https://github.com/${row.login}`, 'who'),
      row.name ? el('span', { class: 'name', title: row.name }, row.name) : null);
  }

  /** The cell of ranking column `c` for a person with figures `r`. `openKey` names the caret in `state.rankOpen`. */
  function rankCell(c: RankColumn, row: RankRow, r: Rank, open: boolean, focusPrefix: string, openKey = row.key): Node {
    switch (c.key) {
      case 'person': return rankPerson(row, open, focusPrefix, openKey);
      case 'merged': return el('span', {}, plainCount(r.merged), unverified(r.unverified && r.merged > 0));
      case 'landed': return el('span', {}, plainCount(r.landed), unverified(r.unverified && r.landed > 0));
      case 'lines': return rankLines(r);
      case 'generated': return el('span', { class: r.gen_added + r.gen_removed ? '' : 'zero' }, linesText(r.gen_added, r.gen_removed));
      case 'review_lines': return el('span', { class: r.review_added + r.review_removed ? '' : 'zero' }, linesText(r.review_added, r.review_removed));
      case 'direct': return r.direct === null ? el('span', { class: 'muted', title: DIRECT_MISSING_TIP }, '—') : plainCount(r.direct);
      case 'merges': return el('span', {}, plainCount(r.merges), unverified(r.unverified && r.merges > 0),
        r.batch_merges ? el('span', { class: 'batch', title: BATCH_TIP }, batchText(r)) : null);
      case PRODUCT: return plainCount((r.types.feature ?? 0) + (r.types.fix ?? 0));
      default: return rankOther(c.key, r);
    }
  }

  /** The repos `key` has figures in for the People window, which the search reads. */
  function searchRepos(v: PeopleView, key: string, repos: readonly string[]): string[] {
    const p = v.people.find((x) => x.key === key);
    return p ? personRepos(v, p, state.peopleWindow, repos) : [];
  }

  function toggleGroup(repo: string): void {
    if (state.groupClosed.has(repo)) state.groupClosed.delete(repo); else state.groupClosed.add(repo);
    save('groupClosed', [...state.groupClosed]);
    redrawPeople();
  }

  /** A repo section's header row: a caret that collapses it, the repo, how many people it lists, and `cells` for the other columns. */
  function sectionRow(repo: string, count: number | null, closed: boolean, cells: string[], title: string): HTMLTableRowElement {
    const entry = state.snap?.repos.find((e) => e.repo === repo);
    const noun = count === 1 ? 'person' : 'people';
    const counted = count === null ? 'loading…' : `${num(count)} ${noun}`;
    const first = el('td', {},
      el('button', {
        class: 'caret', 'aria-expanded': String(!closed), 'aria-label': `${closed ? 'Show' : 'Hide'} the people of ${shortName(repo)}`,
        dataset: { focus: `group:${repo}` }, onclick: () => toggleGroup(repo),
      }, closed ? '▸' : '▾'),
      el('span', { class: 'group-name' }, appIcon(entry ?? { repo }), shortName(repo)),
      el('span', { class: 'group-count' }, counted));
    return el('tr', { class: 'repo-group', dataset: { group: repo }, title }, first, ...cells.map((c) => el('td', {}, c)));
  }

  /** The row under a table when nobody is listed. */
  const noneRow = (span: number, text: string) => el('tr', {}, el('td', { colspan: span, class: 'empty' }, text));
  const noMatch = () => `Nobody matches “${state.peopleQuery.trim()}”.`;

  /** The Rankings view: one row per person in the selected ranking and window, sortable, with a caret that opens where their work went.
   * Grouped, it shows one section per repo with each person's figures in that repo. Returns how many people it shows and lists in all,
   * and whether a repo's people are still being asked for. */
  function renderRankings(v: PeopleView, repos: readonly string[]): [number, number, boolean] {
    const mode = state.rankMode;
    const sort = rankSortFor(state.rankSort, mode);
    const cols = RANK_COLUMNS[mode];
    const words = searchWords(state.peopleQuery);
    const release = state.peopleWindow === 'release';
    const head = el('tr', { class: 'cols' }, cols.map((c) => {
      const sorted = sort.key === c.key;
      return el('th', {
        title: release && c.key !== 'person' ? `${c.title}\n${RELEASE_TIP}` : c.title,
        class: classes(sorted && 'sorted', sorted && sort.dir === 'asc' && 'asc'),
        onclick: () => { state.rankSort = nextRankSort(sort, c.key); save('rankSort', state.rankSort); redrawPeople(); },
      }, c.label);
    }));
    const body = el('tbody');
    const addRow = ({ row, rank }: { row: RankRow; rank: Rank }, group: string) => {
      const openKey = group ? `${group}|${row.key}` : row.key;
      const open = state.rankOpen.has(openKey);
      body.append(el('tr', { class: 'rank-row', dataset: { key: row.key, group } }, cols.map((c) => el('td', {}, rankCell(c, row, rank, open, 'rank-caret', openKey)))));
      if (open) body.append(el('tr', { class: 'detail', dataset: { key: row.key, group } }, el('td', { colspan: cols.length }, personTables(row.key, group))));
    };
    const draw: RankDraw = { v, repos, words, mode, sort, body, addRow, shown: new Set(), listed: new Set(), pending: false };
    if (state.peopleGroup) groupedRankRows(draw);
    else flatRankRows(draw);
    if (!body.childElementCount) body.append(noneRow(cols.length, rankEmptyText(words, draw.pending)));
    const notes: Node[] = [];
    const co = Object.entries(v.co_unlinked?.[state.peopleWindow] ?? {});
    if (co.length) {
      const names = co.map(([n, c]) => `${n} (${c})`).join(', ');
      notes.push(el('p', { class: 'muted small' }, `Co-authors without a known account: ${names}.`));
    }
    if (v.unlinked?.length) notes.push(el('p', { class: 'muted small', id: 'rank-unlinked' }, `Not linked to a GitHub account: ${v.unlinked.join(', ')}.`));
    $('people-main').replaceChildren(el('table', { class: 'people-table', id: 'rank-table' }, el('thead', {}, head), body), ...notes);
    return [draw.shown.size, draw.listed.size, draw.pending];
  }

  /** What drawing the Rankings rows reads, and what it counts: who it shows and lists, and whether a repo's people are still being asked for. */
  interface RankDraw {
    v: PeopleView;
    repos: readonly string[];
    words: readonly string[];
    mode: RankMode;
    sort: Sort;
    body: HTMLElement;
    addRow: (r: { row: RankRow; rank: Rank }, group: string) => void;
    shown: Set<string>;
    listed: Set<string>;
    pending: boolean;
  }

  /** The grouped Rankings rows: one section per repo with each person's figures in that repo. */
  function groupedRankRows(d: RankDraw): void {
    const cols = RANK_COLUMNS[d.mode];
    for (const repo of d.repos) {
      const rp = repoDetailOf(repo, state.peopleWindow);
      if (rp === undefined) {
        d.pending = true;
        d.body.append(sectionRow(repo, null, state.groupClosed.has(repo), cols.slice(1).map(() => ''), 'Loading this repo’s people'));
      } else {
        rankSection(d, repo, rp ? rankRowsOf(rp.people, rp.window, d.mode, d.sort) : []);
      }
    }
  }

  /** One repo's section of the grouped Rankings: its header with the totals and, while it is open, the rows of the people in `all` that the search matches. */
  function rankSection(d: RankDraw, repo: string, all: readonly { row: RankRow; rank: Rank }[]): void {
    for (const { row } of all) d.listed.add(row.key);
    const rows = all.filter(({ row }) => matchesSearch(d.words, personSearchFields(d.v, row, [repo])));
    if (!rows.length) return;
    for (const { row } of rows) d.shown.add(row.key);
    const closed = state.groupClosed.has(repo);
    const cols = RANK_COLUMNS[d.mode];
    d.body.append(sectionRow(repo, rows.length, closed, cols.slice(1).map((c) => rankTotal(rows, c.key)), RANK_TOTALS_TIP));
    if (!closed) for (const r of rows) d.addRow(r, repo);
  }

  /** The Rankings rows without groups. */
  function flatRankRows(d: RankDraw): void {
    const all = rankRows(d.v, state.peopleWindow, d.mode, d.sort);
    for (const { row } of all) d.listed.add(row.key);
    // A repo matches the people its section lists when grouped: the ones
    // with figures for this ranking in its `repo_detail`, which is read the
    // first time a person's names leave a word unmatched.
    let members: Map<string, Set<string>> | null = null;
    const rankRepos = (key: string): string[] => {
      members ??= new Map(d.repos.map((repo) => {
        const rp = repoDetailOf(repo, state.peopleWindow);
        if (rp === undefined) d.pending = true;
        return [repo, new Set(rp ? rankRowsOf(rp.people, rp.window, d.mode, d.sort).map(({ row }) => row.key) : [])];
      }));
      return d.repos.filter((repo) => members!.get(repo)!.has(key));
    };
    const rows = all.filter(({ row }) => personMatches(d.v, row, d.words, () => rankRepos(row.key)));
    for (const r of rows) { d.shown.add(r.row.key); d.addRow(r, ''); }
  }

  /** The line under an empty Rankings table. */
  function rankEmptyText(words: readonly string[], pending: boolean): string {
    if (!words.length) return 'Nobody has anything in this ranking in this window.';
    return pending ? 'Looking up each repo’s people…' : noMatch();
  }

  /** Fills the People tab's window and repo pickers; returns the configured repos. */
  function peoplePickers(snap: Snapshot): string[] {
    const win = $<HTMLSelectElement>('people-window');
    if (!win.options.length) win.append(...WINDOWS.map((w) => el('option', { value: w.id }, w.label)));
    if (win.value !== state.peopleWindow) win.value = state.peopleWindow;
    const repos = shownRepos(snap).map((r) => r.repo);
    const sel = $<HTMLSelectElement>('people-repo');
    if (repos.join('\n') !== peoplePickerRepos) {
      sel.replaceChildren(el('option', { value: '' }, 'All repositories'), ...repos.map((r) => el('option', { value: r }, shortName(r))));
      peoplePickerRepos = repos.join('\n');
      // A filter on a repo that left the list goes back to every repo; a
      // repo listed again in other letter case keeps it.
      state.peopleRepo = repos.find((r) => r.toLowerCase() === state.peopleRepo.toLowerCase()) ?? '';
    }
    if (sel.value !== state.peopleRepo) sel.value = state.peopleRepo;
    return repos;
  }

  /** Sets the People tab's sub-view buttons, shows the pickers `mode` uses and hides the others, and sets the hint. */
  function peopleModeControls(mode: PeopleMode): void {
    const ranking = mode === 'rankings';
    document.querySelectorAll<HTMLElement>('#people-view .seg').forEach((b) => {
      b.setAttribute('aria-selected', String(b.dataset.pmode === mode));
      // The Track record button shows only while the config turns it on.
      if (b.dataset.pmode === 'track') b.hidden = !state.people?.track;
    });
    $('people-window').hidden = mode === 'track';
    const rankSel = $<HTMLSelectElement>('people-rank');
    if (!rankSel.options.length) rankSel.append(...RANK_MODES.map((m) => el('option', { value: m.id }, m.label)));
    if (rankSel.value !== state.rankMode) rankSel.value = state.rankMode;
    const typeSel = $<HTMLSelectElement>('people-type');
    if (!typeSel.options.length) {
      // The Person header sorts the table too, so the picker lists it.
      typeSel.append(el('option', { value: 'person' }, 'Sort by person'), el('option', { value: PRODUCT }, 'Sort by product work'),
        ...TYPES.map((t) => el('option', { value: `type:${t}` }, `Sort by ${t}`)));
    }
    const typeKey = rankSortFor(state.rankSort, 'type').key;
    if (typeSel.value !== typeKey) typeSel.value = typeKey;
    $('people-repo').hidden = ranking;
    rankSel.hidden = !ranking;
    typeSel.hidden = !ranking || state.rankMode !== 'type';
    const hint = $('people-hint');
    hint.textContent = peopleHint(mode);
    hint.title = hint.textContent;
    $<HTMLInputElement>('people-group').checked = state.peopleGroup;
    const search = $<HTMLInputElement>('people-search');
    if (search.value !== state.peopleQuery) search.value = state.peopleQuery;
  }

  function renderPeople(snap: Snapshot): void {
    const repos = peoplePickers(snap);
    const mode = peopleModeOf(state.peopleMode, state.people);
    peopleModeControls(mode);
    const words = searchWords(state.peopleQuery);
    const matches = $('people-matches');
    const v = state.people;
    const cached = $('people-cached');
    cached.textContent = cachedText(v);
    cached.title = cached.textContent;
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.focus;
    if (!v) {
      matches.textContent = '';
      $('people-main').replaceChildren(el('p', { class: 'empty' }, peopleLoading ? 'Loading people…' : NO_RECORDS));
      return;
    }
    if (mode === 'track' && v.track) {
      // The search does not filter the Track record.
      matches.textContent = '';
      renderTrack(v.track);
      refocus('#people-main', focused);
    } else if (mode === 'rankings') {
      const [shown, listed, pending] = renderRankings(v, repos);
      // A repo still being asked for can add matches, so the count waits for it.
      matches.textContent = pending ? '' : matchText(shown, listed, words);
      refocus('#people-main', focused);
    } else {
      matches.textContent = renderPeopleTable(v, repos, words);
      refocus('#people-table', focused);
    }
  }

  /** The People tab's work table: one row per person in the window and repo, sortable, with a caret that opens their repos and detail.
   * Grouped, it shows one section per repo. Returns how many people match `words`, as the line by the search shows it. */
  function renderPeopleTable(v: PeopleView, repos: readonly string[], words: readonly string[]): string {
    const now = Date.now();
    const head = el('tr', { class: 'cols' }, PEOPLE_COLUMNS.map((c) => {
      const sorted = state.peopleSort.key === c.key;
      return el('th', {
        title: c.title,
        class: classes(sorted && 'sorted', sorted && state.peopleSort.dir === 'asc' && 'asc'),
        onclick: () => { state.peopleSort = nextPeopleSort(state.peopleSort, c.key); save('peopleSort', state.peopleSort); redrawPeople(); },
      }, c.label);
    }));
    const body = el('tbody');
    const text = state.peopleGroup ? groupedPeopleRows(v, repos, words, body, now) : flatPeopleRows(v, repos, words, body, now);
    if (!body.childElementCount) body.append(noneRow(PEOPLE_COLUMNS.length, words.length ? noMatch() : 'Nobody has open work or activity here in this window.'));
    $('people-main').replaceChildren(el('table', { class: 'people-table', id: 'people-table' }, el('thead', {}, head), body));
    return text;
  }

  /** The grouped People rows in `body`: one section per repo with each person's figures in that repo. Returns the match line. */
  function groupedPeopleRows(v: PeopleView, repos: readonly string[], words: readonly string[], body: HTMLElement, now: number): string {
    const shownRepos = state.peopleRepo ? [state.peopleRepo] : repos;
    const groups = peopleGroups(v, state.peopleWindow, shownRepos, state.peopleSort,
      (p, repo) => matchesSearch(words, personSearchFields(v, p, [repo])));
    const listed = words.length ? new Set(peopleGroups(v, state.peopleWindow, shownRepos, state.peopleSort).flatMap((g) => g.rows.map((f) => f.key))) : null;
    const shown = new Set(groups.flatMap((g) => g.rows.map((f) => f.key)));
    for (const g of groups) {
      const closed = state.groupClosed.has(g.repo);
      const totals = groupTotals(g.rows);
      body.append(sectionRow(g.repo, g.rows.length, closed, PEOPLE_COLUMNS.slice(1).map((c) => {
        const n = totals[c.key];
        return n === undefined ? '' : num(n);
      }), GROUP_TOTALS_TIP));
      if (closed) continue;
      for (const f of g.rows) {
        const p = v.people.find((x) => x.key === f.key)!;
        const open = state.peopleOpen.has(`${g.repo}|${f.key}`);
        body.append(personRow(f, p, open, '', g.repo));
        if (open) body.append(el('tr', { class: 'detail', dataset: { key: p.key, group: g.repo } }, el('td', { colspan: PEOPLE_COLUMNS.length }, personDetail(v, p, f, now, g.repo))));
      }
    }
    return matchText(shown.size, (listed ?? shown).size, words);
  }

  /** The People rows in `body` without groups, each open person followed by their repos and detail. Returns the match line. */
  function flatPeopleRows(v: PeopleView, repos: readonly string[], words: readonly string[], body: HTMLElement, now: number): string {
    const shownRepos = state.peopleRepo ? [state.peopleRepo] : repos;
    const all = peopleRows(v, state.peopleWindow, state.peopleRepo, state.peopleSort);
    const rows = all.filter((f) => personMatches(v, f, words, () => searchRepos(v, f.key, shownRepos)));
    for (const f of rows) {
      const p = v.people.find((x) => x.key === f.key)!;
      const open = state.peopleOpen.has(f.key);
      body.append(personRow(f, p, open));
      if (!open) continue;
      for (const repo of personRepos(v, p, state.peopleWindow, state.peopleRepo ? [] : repos)) {
        body.append(personRow(personFigures(v, p, state.peopleWindow, repo), p, false, repo));
      }
      body.append(el('tr', { class: 'detail', dataset: { key: p.key } }, el('td', { colspan: PEOPLE_COLUMNS.length }, personDetail(v, p, f, now, state.peopleRepo))));
    }
    return matchText(rows.length, all.length, words);
  }

  /** The People tab's record age: "Pull requests as of 10:05 (3h ago)", in
   * the alert color once older than the snapshot's stale limit or while a
   * repo was never checked. Every render updates it, the clock's included. */
  function renderPeopleAge(snap: Snapshot): void {
    const node = $('people-age');
    const age = recordsAge(state.people, snap.stale_after_secs);
    if (!age) { node.textContent = ''; node.className = 'hint'; node.title = ''; return; }
    const parts: string[] = [];
    if (age.oldest !== null) {
      const a = ago(new Date(age.oldest).toISOString());
      const since = a === 'now' ? 'now' : `${a} ago`;
      parts.push(`Pull requests as of ${clock(age.oldest)} (${since})`);
    }
    if (age.unchecked.length) parts.push(`not checked yet: ${age.unchecked.map(shortName).join(', ')}`);
    node.textContent = parts.join(' · ');
    node.className = classes('hint', age.stale && 'stale');
    node.title = [
      `Oldest pull request records: ${age.oldest !== null ? localTime(new Date(age.oldest).toISOString()) : '—'}`,
      `Stale after ${Math.round(snap.stale_after_secs / 60)} min without an update`,
    ].join('\n');
  }

  /** Shows the People tab and draws it when it was hidden or something it shows changed. */
  function renderPeopleView(snap: Snapshot): void {
    const pane = $('people-view');
    const shown = pane.hidden;
    pane.hidden = false;
    renderPeopleAge(snap);
    if (shown || peopleRedraw || shownRepos(snap).map((r) => r.repo).join('\n') !== peoplePickerRepos) {
      peopleRedraw = false;
      renderPeople(snap);
    }
  }

  /** The People tab's badge: the open pull requests held for the owner. */
  function renderPeopleBadge(): void {
    const held = heldCount(state.people);
    $('people-count').textContent = held ? String(held) : '';
    $('people-count').title = `${held} open pull requests held for the owner`;
  }

  // ───────────────────────────── my prs ─────────────────────────────
  // My PRs lists one login's open pull requests in the configured repos from
  // the People view's items. The tab is drawn again for a new People view,
  // the user's own changes, a changed repo list and when it is shown.

  /** Set when My PRs has to be drawn again at the next render. */
  let mineRedraw = true;
  /** The repos My PRs was last drawn for. */
  let mineDrawnFor: string | null = null;

  /** The rows My PRs shows, for the badge and the table. */
  function mine(repos: readonly string[], needsOnly: boolean): MineRow[] {
    const login = myLogin(state.people);
    if (!login || !state.people) return [];
    return mineRows(state.people, repos, login, state.mineSort, Date.now(), needsOnly);
  }

  /** A My PRs row's blocker: its chip, which opens the matched comment when there is one, and a conflict note. */
  function mineBlocker(r: MineRow): HTMLElement {
    const i = r.item;
    const url = i.work.evidence?.url;
    return el('span', {},
      el('span', {
        class: classes('wstate', 'blocker', `tone-${r.blocker.tone}`, i.work.guess && 'guess', r.blocker.tone === 'unread' && 'unread'),
        title: stateTip(i.work),
        dataset: url ? { url } : {},
        onclick: url ? (e: Event) => openUrl(url, e) : null,
      }, r.blocker.label, i.work.low ? el('span', { class: 'q', 'aria-label': 'low confidence' }, '?') : null),
      i.work.flags.includes('conflict')
        ? el('span', { class: 'muted small flag-note', title: 'Conflicts with main; maintainers of this repo rebase contributors’ branches themselves.' }, 'conflict')
        : null);
  }

  /** A My PRs row's Reply needed chip, which opens the request; an empty cell when nothing waits for your reply. */
  function mineReply(r: MineRow, now: number): HTMLElement {
    const reply = r.reply;
    if (!reply) return el('span', { class: 'zero' }, '');
    const url = reply.url || r.item.url;
    return el('span', { class: 'wstate tone-me', title: replyTip(reply, now), dataset: { url }, onclick: (e: Event) => openUrl(url, e) }, 'Reply needed');
  }

  function mineCell(key: string, r: MineRow, login: string, now: number): Node {
    const i = r.item;
    switch (key) {
      case 'repo': {
        const entry = state.snap?.repos.find((e) => e.repo.toLowerCase() === i.repo.toLowerCase());
        return el('span', { class: 'person' }, appIcon(entry ?? { repo: i.repo }), ' ', shortName(i.repo));
      }
      case 'number': return link(`#${i.number}`, i.url);
      case 'title': return el('span', { class: 'mine-title', title: i.title }, i.title);
      case 'blocker': return mineBlocker(r);
      case 'reply': return mineReply(r, now);
      case 'held': return r.held ? el('span', { class: 'wstate tone-them', title: heldTip(i, now) }, 'Held') : el('span', { class: 'zero' }, '');
      case 'waits': return el('span', {}, waitsText(i, login));
      case 'in_state': return el('span', { title: i.work.since ? localTime(i.work.since) : 'Time in state unknown' }, durationText(mineValue(r, 'in_state', login, now) as number | null));
      case 'age': return el('span', { title: localTime(i.created_at) }, ago(i.created_at, now));
      default: return document.createTextNode('');
    }
  }

  function renderMine(snap: Snapshot): void {
    const repos = snap.repos.map((r) => r.repo);
    $<HTMLInputElement>('mine-needs').checked = state.mineNeedsOnly;
    const v = state.people;
    const login = myLogin(v);
    const whose = v?.my_login ? '' : ' (the token’s user; set people.my_login in the config to list another login)';
    $('mine-who').textContent = login ? `Open pull requests by ${login} in the ${repos.length} configured repos${whose}` : '';
    const main = $('mine-main');
    if (!v) {
      main.replaceChildren(el('p', { class: 'empty' }, NO_RECORDS));
      return;
    }
    if (!login) {
      main.replaceChildren(el('p', { class: 'empty' }, 'No login yet. Set people.my_login in the config, or wait until the app reads the token’s user with its next pull request update.'));
      return;
    }
    const now = Date.now();
    const rows = mine(repos, state.mineNeedsOnly);
    const head = el('tr', { class: 'cols' }, MINE_COLUMNS.map((c) => {
      const sorted = state.mineSort.key === c.key;
      return el('th', {
        title: c.title,
        class: classes(sorted && 'sorted', sorted && state.mineSort.dir === 'asc' && 'asc'),
        onclick: () => { state.mineSort = nextMineSort(state.mineSort, c.key); save('mineSort', state.mineSort); mineRedraw = true; render(); },
      }, c.label);
    }));
    const body = el('tbody');
    for (const r of rows) {
      body.append(el('tr', { class: classes('mine-row', r.needsMe && 'needs-me'), dataset: { key: `${r.item.repo}#${r.item.number}` } },
        MINE_COLUMNS.map((c) => el('td', { class: c.text ? 'text' : '', dataset: { column: c.key } }, mineCell(c.key, r, login, now)))));
    }
    if (!rows.length) {
      const text = state.mineNeedsOnly ? `Nothing by ${login} needs you right now.` : `No open pull requests by ${login} in the configured repos.`;
      body.append(el('tr', {}, el('td', { colspan: MINE_COLUMNS.length, class: 'empty' }, text)));
    }
    main.replaceChildren(el('table', { class: 'people-table', id: 'mine-table' }, el('thead', {}, head), body));
  }

  function refreshMineTimes(snap: Snapshot): void {
    const login = myLogin(state.people);
    if (!login) return;
    const now = Date.now();
    const rows = new Map(mine(snap.repos.map((r) => r.repo), state.mineNeedsOnly)
      .map((r) => [`${r.item.repo}#${r.item.number}`, r]));
    for (const row of document.querySelectorAll<HTMLTableRowElement>('#mine-table tr.mine-row')) {
      const r = rows.get(row.dataset.key!);
      if (!r) continue;
      const cell = (key: string) => row.querySelector<HTMLElement>(`[data-column="${key}"] > span`);
      const reply = cell('reply');
      if (reply && r.reply) reply.title = replyTip(r.reply, now);
      const held = cell('held');
      if (held && r.held) held.title = heldTip(r.item, now);
      const inState = cell('in_state');
      if (inState) inState.textContent = durationText(mineValue(r, 'in_state', login, now) as number | null);
      const age = cell('age');
      if (age) age.textContent = ago(r.item.created_at, now);
    }
  }

  /** Shows My PRs and draws it when it was hidden or something it shows changed. */
  function renderMineView(snap: Snapshot): void {
    const pane = $('mine-view');
    const shown = pane.hidden;
    pane.hidden = false;
    const repos = snap.repos.map((r) => r.repo).join('\n');
    if (shown || mineRedraw || repos !== mineDrawnFor) {
      mineRedraw = false;
      mineDrawnFor = repos;
      renderMine(snap);
    } else {
      refreshMineTimes(snap);
    }
  }

  /** My PRs' badge: the pull requests whose blocker waits on you or that wait for your reply. */
  function renderMineBadge(): void {
    const needs = mine(state.snap?.repos.map((r) => r.repo) ?? [], true).length;
    $('mine-count').textContent = needs ? String(needs) : '';
    $('mine-count').title = `${needs} of your open pull requests wait on you or for your reply`;
  }

  // ───────────────────────────── track record ─────────────────────────────
  // The People tab's Track record view, drawn only while the People view
  // carries one (`people.track_record` on). One row per person per repo in
  // the host's order; the viewing user's rows sit apart under You.

  /** A level as a chip whose hover gives its rule and evidence. */
  function levelChip(r: TrackRow, windowDays: number): HTMLElement {
    return el('span', { class: `level ${r.level.replace('_', '-')}`, title: levelTip(r, windowDays) }, levelLabel(r.level));
  }

  /** The fault rate's interval as a band and the baseline as a line, both on one scale. */
  function rateBar(r: TrackRow): HTMLElement | null {
    const b = trackBar(r);
    if (!b || r.low === null || r.high === null) return null;
    const pos = (x: number) => `${(Math.min(1, x) * 100).toFixed(1)}%`;
    const base = r.baseline ? `; baseline ${pctText(r.baseline.rate)}` : '';
    const tip = `${pctText(r.faults / Math.max(1, r.counted))}, 90% interval ${pctText(r.low)} to ${pctText(r.high)}${base}. The bar runs from 0 to ${pctText(b.scale)}.`;
    return el('span', { class: 'rate-bar', title: tip, 'aria-label': tip },
      el('span', { class: 'rate-band', style: `left: ${pos(b.low)}; width: ${pos(Math.max(0, b.high - b.low))}` }),
      b.base === null ? null : el('span', { class: 'rate-base', style: `left: ${pos(b.base)}` }));
  }

  /** One Track record row: the person, the repo, the level and the figures behind it, with a caret that lists every event. */
  function trackRowEl(r: TrackRow, t: TrackRecord, open: boolean): HTMLTableRowElement {
    const entry = state.snap?.repos.find((e) => e.repo.toLowerCase() === r.repo.toLowerCase());
    const openKey = `${r.repo}|${r.key}`;
    const plain = (n: number) => el('span', { class: n ? '' : 'zero' }, num(n));
    const cells: Node[] = [
      el('span', { class: 'person' },
        el('button', {
          class: 'caret', 'aria-expanded': String(open),
          'aria-label': `${open ? 'Hide' : 'Show'} ${r.login}’s track record in ${shortName(r.repo)}`,
          dataset: { focus: `track-caret:${openKey}` },
          onclick: () => {
            if (state.trackOpen.has(openKey)) state.trackOpen.delete(openKey);
            else state.trackOpen.add(openKey);
            redrawPeople();
          },
        }, open ? '▾' : '▸'),
        link(r.login, `https://github.com/${r.login}`, 'who'),
        r.name ? el('span', { class: 'name', title: r.name }, r.name) : null,
        r.new_to_repo ? el('span', { class: 'track-tag', title: 'Their first pull request here was their first contribution to the repo.' }, 'new to this repo') : null),
      el('span', {}, appIcon(entry ?? { repo: r.repo }), ' ', shortName(r.repo)),
      el('span', {}, levelChip(r, t.window_days),
        r.recent_fault ? el('span', { class: 'track-tag recent', title: 'A confirmed fault in the last 7 days. It does not change the level.' }, `fault ${r.recent_fault.slice(0, 10)}`) : null),
      plain(r.counted),
      plain(r.faults),
      rateBar(r) ?? el('span', { class: 'zero' }, ''),
      plain(r.clean),
      el('span', { class: r.maintainer_commits ? '' : 'zero', title: `${r.maintainer_commits} maintainer commits on ${r.landed} counted landings` }, num(r.maintainer_commits)),
      plain(r.waiting),
      plain(r.pending),
    ];
    return el('tr', { class: classes('track-row', r.you && 'you'), dataset: { key: r.key, repo: r.repo } }, ...cells.map((c) => el('td', {}, c)));
  }

  /** One event in a Track record caret: what it is, the pull request, its date, the rule, the other pull request and its tags. */
  function trackEventLine(e: TrackEvent): HTMLElement {
    const other = e.other;
    const by = other?.author ? el('span', { class: 'muted' }, ` by ${other.author}`) : null;
    return el('div', { class: classes('track-event', e.fault && 'fault'), title: eventText(e) },
      el('span', { class: 'kind' }, eventLabel(e.kind)), ' ',
      link(`#${e.number}`, e.url), ' ', e.title, ' ',
      el('span', { class: 'muted' }, e.at ? e.at.slice(0, 10) : 'undated'), ' · ', e.rule,
      other ? el('span', {}, ' · ', link(`#${other.number}`, other.url), by) : null,
      e.involves_you ? el('span', { class: 'track-tag' }, 'involves you') : null,
      e.ci_did_not_run ? el('span', { class: 'track-tag' }, 'CI did not run') : null);
  }

  /** The detail under an open Track record row: the level's rule and baseline, the figures, then every fault and every listed event. */
  function trackDetail(r: TrackRow, t: TrackRecord): HTMLElement {
    const p = (text: string) => el('p', { class: 'small' }, text);
    const faults = r.events.filter((e) => e.fault);
    const listed = r.events.filter((e) => !e.fault);
    const b = r.baseline;
    let baseline: HTMLElement | null = null;
    if (b) {
      const pool = b.scope === 'repo' ? 'the other authors in this repo' : 'authors across the repos, since this repo has fewer than 5 other authors with a long enough record';
      baseline = p(`The baseline, ${pctText(b.rate)}, pools ${num(b.faults)} faults in ${num(b.counted)} counted pull requests by ${b.authors.join(', ')} (${pool}).`);
    }
    return el('div', { class: 'track-detail' },
      p(r.rule),
      baseline,
      p(`${num(r.prs)} pull requests opened in the last ${t.window_days} days: ${num(r.mature)} at least 7 days old, ${num(r.decided)} of them decided; ${num(r.counted)} counted; ${num(r.waiting)} waiting for review; ${num(r.pending)} merged in the last 72 hours.`),
      r.ci_ran >= 3 ? p(`Checks ran on ${num(r.ci_ran)} decided pull requests; on ${num(r.ci_own)} a check failed that passed on main when it ran.`) : null,
      el('h4', {}, `Confirmed faults (${faults.length})`),
      faults.length ? el('div', {}, faults.map(trackEventLine)) : el('p', { class: 'muted small' }, 'None.'),
      el('h4', {}, `Listed, not counted (${listed.length})`),
      listed.length ? el('div', {}, listed.map(trackEventLine)) : el('p', { class: 'muted small' }, 'None.'));
  }

  /** The Track record view: the rows of the People repo picker's repo in the host's order, the viewing user's rows apart under You. */
  function renderTrack(t: TrackRecord): void {
    const span = TRACK_COLUMNS.length;
    const head = el('tr', { class: 'cols' }, TRACK_COLUMNS.map((c) => el('th', { title: c.title }, c.label)));
    const body = el('tbody');
    const add = (r: TrackRow) => {
      const open = state.trackOpen.has(`${r.repo}|${r.key}`);
      body.append(trackRowEl(r, t, open));
      if (open) body.append(el('tr', { class: 'detail', dataset: { key: r.key, repo: r.repo } }, el('td', { colspan: span }, trackDetail(r, t))));
    };
    const { rows, you } = trackRows(t, state.peopleRepo);
    rows.forEach(add);
    if (you.length) {
      body.append(el('tr', { class: 'you-head' }, el('td', { colspan: span }, 'You: your own record, outside the order and left out of every baseline')));
      you.forEach(add);
    }
    if (!body.childElementCount) {
      body.append(el('tr', {}, el('td', { colspan: span, class: 'empty' }, `Nobody outside the maintainers opened a pull request here in the last ${t.window_days} days.`)));
    }
    $('people-main').replaceChildren(el('table', { class: 'people-table', id: 'track-table' }, el('thead', {}, head), body),
      el('p', { class: 'muted small' }, `Pull requests opened in the last ${t.window_days} days. A level never feeds the work states, the rankings or My PRs.`));
  }

  // ───────────────────────────── repo carets ─────────────────────────────
  // The caret on a row of the Repos table opens a detail row under it with
  // the repo's people in the table's window and its open work. The rows come
  // from renderTable; this adds the carets to them and puts each open
  // repo's detail row under its row. A detail row is kept between renders
  // and drawn again only for a new People view, an answer from the host or
  // the user's own changes, so a snapshot or the clock leaves its tooltips
  // and selection alone.

  /** The detail row under each repo whose caret is open. */
  const repoDetailRows = new Map<string, HTMLTableRowElement>();
  /** Set when the open detail rows have to be drawn again at the next render. */
  let repoDetailRedraw = false;
  /** The window the detail rows were drawn for. */
  let repoDetailWindow = '';

  function toggleRepo(repo: string): void {
    if (state.repoOpen.has(repo)) state.repoOpen.delete(repo); else state.repoOpen.add(repo);
    render();
    [...document.querySelectorAll<HTMLElement>('#tbody .caret')].find((b) => b.dataset.focus === `repo-caret:${repo}`)?.focus();
  }

  /** Adds the caret to the name cell of a Repos row when it has none, and sets it for `open`. */
  function repoCaret(tr: HTMLTableRowElement, repo: string, open: boolean): void {
    const name = tr.querySelector<HTMLElement>('.repo');
    if (!name) return;
    let caret = name.querySelector<HTMLButtonElement>(':scope > .caret');
    if (!caret) {
      caret = el('button', {
        class: 'caret',
        dataset: { focus: `repo-caret:${repo}` },
        onclick: (e: Event) => { e.stopPropagation(); toggleRepo(repo); },
      });
      name.prepend(caret);
    }
    caret.textContent = open ? '▾' : '▸';
    caret.setAttribute('aria-expanded', String(open));
    caret.setAttribute('aria-label', `${open ? 'Hide' : 'Show'} the people and open work of ${shortName(repo)}`);
  }

  /** Puts the detail row of an open repo under its row, drawing it when it is new or `redraw` is set. */
  function placeRepoDetail(tr: HTMLTableRowElement, repo: string, redraw: boolean): void {
    let detail = repoDetailRows.get(repo);
    const fresh = !detail;
    if (!detail) {
      detail = el('tr', { class: 'repo-detail', dataset: { detail: repo } }, el('td', { colspan: COLUMNS.length }));
      repoDetailRows.set(repo, detail);
    }
    if (fresh || redraw) detail.cells[0]!.replaceChildren(repoDetail(repo));
    if (tr.nextElementSibling !== detail) tr.after(detail);
  }

  /** Adds the carets to the rows renderTable drew and puts the open detail rows under them; `focused` is the `data-focus` key that had the focus before. */
  function renderRepoCarets(focused?: string): void {
    const tbody = $('tbody');
    const rows = [...tbody.querySelectorAll<HTMLTableRowElement>(':scope > tr[data-repo]')];
    const shown = new Set(rows.map((tr) => tr.dataset.repo!));
    for (const [repo, tr] of repoDetailRows) {
      if (!state.repoOpen.has(repo) || !shown.has(repo)) { tr.remove(); repoDetailRows.delete(repo); }
    }
    const redraw = repoDetailRedraw || repoDetailWindow !== state.window;
    repoDetailRedraw = false;
    repoDetailWindow = state.window;
    for (const tr of rows) {
      const repo = tr.dataset.repo!;
      const open = state.repoOpen.has(repo);
      repoCaret(tr, repo, open);
      if (open) placeRepoDetail(tr, repo, redraw);
    }
    const active = (document.activeElement as HTMLElement | null)?.dataset?.focus;
    if (focused?.startsWith('repo-caret:') && active !== focused) {
      [...tbody.querySelectorAll<HTMLElement>('.caret')].find((b) => b.dataset.focus === focused)?.focus();
    }
  }

  /** The detail under a repo's row: its people in the table's window and its open work by state, queues, health and flow. */
  function repoDetail(repo: string): HTMLElement {
    const v = state.people;
    if (!v) return el('p', { class: 'muted small' }, NO_RECORDS);
    const now = Date.now();
    const f = repoFigures(v, repo, state.window, now);
    const windowLabel = windowById(state.window).label.toLowerCase();
    const p = smallLine;
    const line = repoItemLine;
    const conflicting = f.holdsConflicting ? `, ${num(f.holdsConflicting)} of them also conflict` : '';
    const competing = f.competing.map(([a, b]) => `#${a} and #${b}`).join(', ');
    return el('div', { class: 'person-detail repo-figures' },
      el('div', { class: 'wide' }, el('h4', {}, `People, ${windowLabel}`), repoPeopleTable(repo)),
      detailSection(`Open pull requests: ${num(f.open)}`, ...smallLinesOr(f.byRole.map(roleLine), 'No open pull requests.')),
      detailSection('Waiting on a maintainer',
        f.oldestOnMaintainer ? el('div', {}, el('div', { class: 'muted small' }, 'Oldest'), line(f.oldestOnMaintainer, ago(f.oldestOnMaintainer.work.since ?? f.oldestOnMaintainer.created_at, now))) : p('Nothing waits on a maintainer.'),
        p(f.firstQueue ? `${num(f.firstQueue)} await a first response, median ${durationText(f.firstQueueMedianSecs)}.` : 'Nothing awaits a first response.')),
      detailSection('Owner decisions',
        p(`${num(f.holds.length)} held for the owner${conflicting}.`),
        ...f.holds.map((i) => line(i, [`held ${ago(i.work.hold!.since, now)}`, i.work.hold!.by && `by ${i.work.hold!.by}`, i.work.hold!.category].filter(Boolean).join(', '))),
        f.parked.length ? el('div', {}, el('div', { class: 'muted small' }, 'Holds the authors placed themselves'), f.parked.map((i) => line(i))) : null),
      detailSection('Maintainer queues', p(`Workflow approvals ${num(f.approvals)} (one click each), authors who answered ${num(f.answered)}, community approved ${num(f.communityApproved)}, ready to merge ${num(f.ready)}.`)),
      detailSection('Author queues',
        p(Object.keys(f.requests).length ? `Maintainer requests: ${repoParts(f.requests)}.` : 'No maintainer requests wait on an author.'),
        p(`Community requests ${num(f.communityRequests)}, conflicts the author owes ${num(f.conflicts)}, CI failing from the pull request ${num(f.ciFromPr)}, authors who stepped back ${num(f.steppedBack)}.`)),
      detailSection('main',
        p(mainChecksLine(f.main)),
        p(`${num(f.inherited)} open pull requests fail because of main.`)),
      detailSection(`Flow, ${windowLabel}`, ...smallLinesOr(f.flow ? repoFlowLines(f.flow) : [], 'Nothing merged or closed in this window.')),
      detailSection('Staleness', ...smallLinesOr(f.staleness.map((s) => `${roleHeading(s.role)}: ${num(s.aging)} aging, ${num(s.stale)} stale.`), 'Nothing is aging or stale.')),
      detailSection('Dependencies and collisions',
        ...(f.blocked.length ? f.blocked.map((i) => line(i, `waits for ${prRefs(i.work.blocked_by)}`)) : [p('No pull request waits for another.')]),
        f.competing.length ? p(`Competing: ${competing}.`) : null));
  }

  /** The people table of a repo's detail: one row per person in the Repos table's window, or a line while it loads or when it is empty. */
  function repoPeopleTable(repo: string): HTMLElement {
    const rp = repoDetailOf(repo, state.window);
    if (rp === undefined) return smallLine('Loading its people…');
    if (!rp?.people.length) return smallLine('Nobody merged, landed, reviewed or committed here in this window.');
    const peopleCols: RankColumn[] = [
      ...RANK_COLUMNS.merged.filter((c) => ['person', 'merged', 'landed', 'lines', 'commits'].includes(c.key)),
      ...RANK_COLUMNS.maintainer.filter((c) => ['merges', 'reviews', 'review_commits'].includes(c.key)),
      RANK_COLUMNS.type.find((c) => c.key === PRODUCT)!,
    ];
    return el('table', { class: 'figures' },
      el('thead', {}, el('tr', {}, peopleCols.map((c) => el('th', { title: c.title }, c.label)))),
      el('tbody', {}, rp.people.map((row) => el('tr', {}, peopleCols.map((c) => el('td', {}, rankCell(c, row, row.windows[rp.window]!, false, '')))))));
  }

  /** An item in a repo's detail: its link, title, author and `extra`, and its state. */
  function repoItemLine(i: Item, extra = ''): HTMLElement {
    return el('div', {}, link(`#${i.number}`, i.url), ' ', i.title, ' ',
      el('span', { class: 'muted' }, [i.author, extra].filter(Boolean).join(', ')), ' ', stateChip(i.work));
  }

  // ───────────────────────────── parity ─────────────────────────────
  // The Parity tab: the Apps table or the All gaps list, and a detail pane
  // for the selected app. Every render draws them again; the header rows,
  // the filters and the pane's open sections, focus and scroll stay.

  /** A link to `src` at the commit `p` was read at, or plain text without a source. */
  function srcLink(repo: string, p: Parity, src: Src | null | undefined, text: string, cls = ''): HTMLElement {
    if (!src) return el('span', { class: cls }, text);
    return link(text, sourceUrl(repo, p.commit, src), cls);
  }

  /** A Doc cell: the linked document at the section it names, or the link's text for one outside the repo. */
  function docCell(repo: string, p: Parity, doc: Link | null): Node | string {
    const url = doc && docUrl(repo, p.commit, doc);
    return url ? link(doc!.text, url) : doc?.text ?? '';
  }

  /** A dash whose tooltip says why the value is missing, with an amber dot when it exists but did not parse. */
  function dash(c: Cell<unknown> | Figure | null | undefined): HTMLElement {
    return el('span', { class: 'muted', title: whyMissing(c) },
      c?.state === 'unreadable' && el('span', { class: 'warn-dot', 'aria-hidden': 'true' }), '—');
  }

  /** A headline percentage, linked to its line, with its basis and source in the tooltip. */
  function figureCell(repo: string, p: Parity, f: Figure): HTMLElement {
    if (f.state !== 'ok') return dash(f);
    const tip = [`${f.label}: ${f.text}`, BASIS_BADGE[f.basis], f.kind, f.from ? `Source: ${f.from}` : ''].filter(Boolean).join('\n');
    const node = srcLink(repo, p, figureSrc(f), formatPct(f.pct));
    node.title = tip;
    return node;
  }

  function hoursCell(repo: string, p: Parity, c: Cell<Hours>): HTMLElement {
    if (c.state !== 'ok') return dash(c);
    const node = srcLink(repo, p, c.src, hoursText(c.v));
    node.title = [c.v.raw, c.v.basis ? `Basis: ${c.v.basis}` : '', c.from ? `Source: ${c.from}` : ''].filter(Boolean).join('\n');
    return node;
  }

  /** The bar of the Ready column: the value, its range as a whisker, and a tick at Breadth. */
  function readyBar(e: RepoEntry, p: Parity): HTMLElement {
    const f = audienceFigure(p, state.audience);
    if (f.state !== 'ok') return dash(f);
    const clamp = (v: number) => Math.max(0, Math.min(100, v));
    const breadth = figurePct(p.breadth);
    const bar = el('span', { class: 'ready-bar', 'aria-hidden': 'true' },
      el('span', { class: 'fill', style: `width: ${clamp(f.pct)}%` }),
      f.low !== null && f.high !== null && el('span', { class: 'range', style: `left: ${clamp(f.low)}%; width: ${clamp(f.high) - clamp(f.low)}%` }),
      breadth !== null && el('span', { class: 'tick', style: `left: ${clamp(breadth)}%` }));
    const text = figureCell(e.repo, p, f);
    if (f.low !== null && f.high !== null) text.title += `\nRange ${f.low}–${f.high}%`;
    if (breadth !== null) text.title += `\nBreadth ${formatPct(breadth)} (the tick)`;
    return el('span', { class: 'ready' }, bar, text);
  }

  /** A heat cell: a single-hue fill that scales with the value, and the value printed. */
  function heatCell(e: RepoEntry, p: Parity, col: Canonical): HTMLElement {
    const h = heatOf(p, col);
    if (!h) return el('span', { class: 'muted', title: 'No dimension row for this column' }, '—');
    const a = h.value === null ? 0 : (h.value / 100) * 0.55;
    return el('span', {
      class: classes('heat', h.text === 'ahead' && 'ahead'),
      style: `background: rgb(var(--heat-rgb) / ${a.toFixed(2)})`,
      title: h.rows.join('\n'),
    }, h.src ? link(h.text, sourceUrl(e.repo, p.commit, h.src)) : h.text);
  }

  /** The area strip: segment widths by weight, filled to ready. */
  function stripCell(p: Parity): HTMLElement {
    const segs = areaStrip(p);
    if (!segs.length) return el('span', { class: 'muted', title: whyMissing(p.areas_total) || 'No feature-area table' }, '—');
    return el('span', { class: 'strip', title: p.area_weights_why ?? '' }, segs.map((s) =>
      el('span', { class: 'seg', style: `width: ${s.width.toFixed(2)}%`, title: s.tip },
        el('span', { class: 'seg-fill', style: `height: ${s.fill === null ? 0 : Math.max(0, Math.min(100, s.fill))}%` }))));
  }

  /** The days after which a review date is marked. */
  const warnDays = (snap: Snapshot): number => snap.parity_warn_days || PARITY_WARN_DAYS;

  const PARITY_GROUP: Readonly<Record<string, string>> = {
    ready: 'complete', breadth: 'complete', to_beta: 'complete', to_full: 'complete',
    top_drag: 'Held back by', beta_gaps: 'Held back by', areas: 'Areas', checklist: 'Checklist', reviewed: 'Fresh', changed: 'Fresh',
  };
  const parityGroup = (key: string): string => PARITY_GROUP[key] ?? (key.startsWith('heat_') ? 'Dimensions' : '');
  const parityGroupStart = (i: number): boolean => i > 0 && parityGroup(PARITY_COLUMNS[i - 1]!.key) !== parityGroup(PARITY_COLUMNS[i]!.key);

  /** The App column's cell: the app's icon and name, titled with the commit read or why it has no numbers. */
  function appNameCell(e: RepoEntry): HTMLElement {
    return el('span', { class: 'repo', title: appReadTip(e, e.parity) }, appIcon(e), shortName(e.repo));
  }

  /** The Stage column's chip, titled with the next steps and where the stage was read. */
  function stageCell(e: RepoEntry, p: Parity): HTMLElement {
    const s = stageOf(p);
    if (!s) return dash(p.stage);
    const steps = cellValue(p.stage)?.steps.map(stepText) ?? [];
    const from = p.stage.state === 'ok' && p.stage.from ? [`From ${p.stage.from}`] : [];
    const chip = srcLink(e.repo, p, p.stage.state === 'ok' ? p.stage.src : null, s, classes('stage', s.replace(' ', '-')));
    chip.title = [...steps, ...from].join('\n');
    return chip;
  }

  /** The Top drag column's cell: the dimension that loses the most weighted points. */
  function topDragCell(repo: string, p: Parity): HTMLElement {
    const d = p.top_drag;
    if (d.state !== 'ok') return dash(d);
    const name = d.v.name.split(' (')[0]!;
    return el('span', { title: `${d.v.name}: ${d.v.points} weighted points lost` }, srcLink(repo, p, d.src, `${name} −${d.v.points.toFixed(1)}`));
  }

  /** The Beta gaps column's cell: the open gaps that block beta and their hours. */
  function betaGapsCell(p: Parity): HTMLElement {
    const t = p.gap_totals;
    if (t.beta_unknown) return el('span', { class: 'muted', title: betaUnknownWhy(p) }, '—');
    const b = t.beta;
    const part = t.partial ? `\n+ ${partText(t.partial)}` : '';
    return el('span', { title: `Open gaps that block beta${part}` }, b ? `${b.count} · ${sumText(b)}` : '0');
  }

  /** The Checklist column's cell. */
  function checklistCell(p: Parity): HTMLElement {
    const c = checklistSummary(p);
    return el('span', { class: c.text === '—' ? 'muted' : '', title: c.title }, c.text);
  }

  /** The Reviewed column's cell: the age of the oldest Last reviewed date, marked when it is old. */
  function reviewedCell(p: Parity, snap: Snapshot, now: number): HTMLElement {
    const age = reviewAgeDays(p, now);
    const dates = p.files.filter((f) => ['ROADMAP.md', 'docs/target-app-parity.md', 'docs/gaps.md'].includes(f.path))
      .map((f) => `${f.path}: reviewed ${f.reviewed ?? '—'}, updated ${f.updated ?? '—'}`);
    if (age === null) return el('span', { class: 'muted', title: dates.join('\n') || 'No Last reviewed date' }, '—');
    return el('span', { class: age > warnDays(snap) ? 'old' : '', title: [`Oldest Last reviewed: ${p.reviewed}`, ...dates].join('\n') }, `${age}d`);
  }

  /** The Changed column's cell: the time since the last commit to a parity document. */
  function changedCell(p: Parity, now: number): HTMLElement {
    const t = changedAt(p);
    return el('span', { class: t ? '' : 'muted', title: t ? `Last commit to a parity document: ${localTime(t)}` : 'Last commits not read' }, t ? ago(t, now) : '—');
  }

  /** An Apps row's cell for column `key`. */
  function appCell(e: RepoEntry, key: string, snap: Snapshot, now: number): Node {
    const p = e.parity;
    if (key === 'app') return appNameCell(e);
    if (!p || e.inaccessible) return el('span', { class: 'muted', title: e.inaccessible ? 'Not accessible' : 'Not read yet' }, '—');
    if (key === 'stage') return stageCell(e, p);
    switch (key) {
      case 'ready': return readyBar(e, p);
      case 'breadth': return figureCell(e.repo, p, p.breadth);
      case 'to_beta': return hoursCell(e.repo, p, p.to_beta);
      case 'to_full': return hoursCell(e.repo, p, p.to_full);
      case 'top_drag': return topDragCell(e.repo, p);
      case 'beta_gaps': return betaGapsCell(p);
      case 'areas': return stripCell(p);
      case 'checklist': return checklistCell(p);
      case 'reviewed': return reviewedCell(p, snap, now);
      case 'changed': return changedCell(p, now);
    }
    if (key.startsWith('heat_')) return heatCell(e, p, key.slice(5) as Canonical);
    return document.createTextNode('');
  }

  /** The Apps table and its header rows, built once and updated in place, as
   * the Repos table's group row is, so a render does not close the audience
   * dropdown. */
  let parityTable: HTMLTableElement | null = null;

  function parityApps(): HTMLTableElement {
    if (!parityTable) {
      const groups = el('tr', { class: 'groups' });
      let prev: string | null = null;
      for (const c of PARITY_COLUMNS) {
        const g = parityGroup(c.key);
        if (g === prev) { (groups.lastChild as HTMLTableCellElement).colSpan += 1; continue; }
        prev = g;
        groups.append(el('th', { class: g ? 'group-start' : '' }, g === 'complete' ? audiencePicker() : g));
      }
      const cols = el('tr', { class: 'cols' }, PARITY_COLUMNS.map((c) => el('th', {
        title: c.title,
        onclick: () => { state.paritySort = parityNextSort(state.paritySort, c.key); save('paritySort', state.paritySort); render(); },
      }, c.label)));
      parityTable = el('table', { id: 'parity-table', class: 'parity-table' }, el('thead', {}, groups, cols), el('tbody'), el('tfoot'));
    }
    const picker = parityTable.querySelector<HTMLSelectElement>('.window-picker')!;
    if (picker.value !== state.audience) picker.value = state.audience;
    const cols = parityTable.querySelector<HTMLTableRowElement>('thead tr.cols')!;
    PARITY_COLUMNS.forEach((c, i) => {
      const sorted = state.paritySort.key === c.key;
      cols.cells[i]!.className = classes(sorted && 'sorted', sorted && state.paritySort.dir === 'asc' && 'asc', parityGroupStart(i) && 'group-start');
    });
    return parityTable;
  }

  function renderParityApps(snap: Snapshot): void {
    const now = Date.now();
    const apps = snap.repos.filter(isParityApp);
    const rows = parityOrder(apps, state.paritySort, state.audience);
    if (!state.paritySel || !rows.some((e) => e.repo === state.paritySel)) state.paritySel = rows.find(hasParity)?.repo ?? null;
    const body = el('tbody', { id: 'parity-rows' }, rows.map((e) => el('tr', {
      dataset: { repo: e.repo },
      class: classes(!hasParity(e) && 'na-row', e.repo === state.paritySel && 'selected'),
      'aria-selected': String(e.repo === state.paritySel),
      onclick: () => selectApp(e.repo),
    }, PARITY_COLUMNS.map((c, i) => el('td', { class: classes(parityGroupStart(i) && 'group-start', c.key.startsWith('heat_') && 'heat-td') }, appCell(e, c.key, snap, now))))));
    const means = heatMeans(apps);
    const foot = el('tr', {}, PARITY_COLUMNS.map((c, i) => {
      let text = '';
      let title = '';
      if (i === 0) text = `${apps.filter(hasParity).length} of ${apps.length} apps`;
      const m = c.key.startsWith('heat_') ? means[c.key.slice(5)] : undefined;
      if (m && m.mean !== null) { text = `${formatPct(m.mean)} (n=${m.n})`; title = `Mean across ${m.n} apps`; }
      return el('td', { class: parityGroupStart(i) ? 'group-start' : '', title }, text);
    }));
    if (!rows.length) {
      const why = snap.repos.length ? 'No app repository has parity documents.' : 'No repositories configured.';
      body.append(el('tr', {}, el('td', { colspan: PARITY_COLUMNS.length, class: 'empty' }, why)));
    }
    const table = parityApps();
    table.tBodies[0]!.replaceWith(body);
    table.tFoot!.replaceChildren(foot);
    // Only the body and footer change: the header, and the dropdown in it, stay.
    if (table.parentNode !== $('parity-main')) $('parity-main').replaceChildren(table);
    $('parity-filters').replaceChildren();
  }

  function audiencePicker(): HTMLSelectElement {
    const sel = el('select', {
      class: 'window-picker',
      'aria-label': 'Audience for the Ready column',
      title: 'Whose readiness the Ready column shows',
      onchange: (ev: Event) => { state.audience = (ev.target as HTMLSelectElement).value as Audience; save('audience', state.audience); render(); },
    }, AUDIENCES.map((a) => el('option', { value: a.id }, a.label)));
    sel.value = state.audience;
    return sel;
  }

  /** Selects `repo` in the Apps table and opens its detail pane. */
  function selectApp(repo: string): void {
    state.paritySel = repo;
    state.detailOpen = true;
    render();
  }

  /** The All gaps filters, built once so typing in them keeps the focus. */
  let gapControls: HTMLElement | null = null;

  function gapFilters(snap: Snapshot): HTMLElement {
    const setFilter = (patch: Partial<GapFilter>) => { state.gapFilter = { ...state.gapFilter, ...patch }; save('gapFilter', state.gapFilter); render(); };
    gapControls ??= el('span', { class: 'gap-filters' },
      el('select', { id: 'gap-repo', 'aria-label': 'App', onchange: (ev: Event) => setFilter({ repo: (ev.target as HTMLSelectElement).value }) }),
      el('select', { id: 'gap-kind', 'aria-label': 'Kind', onchange: (ev: Event) => setFilter({ kind: (ev.target as HTMLSelectElement).value }) },
        el('option', { value: '' }, 'All kinds'), [...GAP_KINDS, 'other'].map((k) => el('option', { value: k }, k))),
      el('label', { class: 'toggle' }, el('input', { type: 'checkbox', id: 'gap-beta', onchange: (ev: Event) => setFilter({ betaOnly: (ev.target as HTMLInputElement).checked }) }), 'Blocks beta'),
      el('label', { class: 'toggle' }, el('input', { type: 'checkbox', id: 'gap-closed', onchange: (ev: Event) => setFilter({ hideClosed: (ev.target as HTMLInputElement).checked }) }), 'Hide closed'),
      el('label', { class: 'toggle' }, 'Min hours', el('input', { type: 'number', id: 'gap-hours', min: 0, step: 10, 'aria-label': 'Minimum hours',
        oninput: (ev: Event) => setFilter({ minHours: Number((ev.target as HTMLInputElement).value) || 0 }) })),
      el('input', { type: 'search', id: 'gap-text', placeholder: 'Filter text', 'aria-label': 'Filter text', spellcheck: 'false',
        oninput: (ev: Event) => setFilter({ text: (ev.target as HTMLInputElement).value }) }));
    // A filter for a repo no longer configured is cleared; one whose report
    // is not read yet keeps its option, and one hidden by a kind toggle keeps
    // its repo until the toggle is turned back on.
    const configured = (state.snap ?? snap).repos;
    if (state.gapFilter.repo && !configured.some((e) => e.repo === state.gapFilter.repo)) {
      state.gapFilter = { ...state.gapFilter, repo: '' };
      save('gapFilter', state.gapFilter);
    }
    const f = state.gapFilter;
    const repoSel = gapControls.querySelector<HTMLSelectElement>('#gap-repo')!;
    const repos = snap.repos.filter((e) => (isParityApp(e) && hasParity(e)) || e.repo === f.repo).map((e) => e.repo);
    if (f.repo && !repos.includes(f.repo)) repos.push(f.repo);
    if (repoSel.dataset.repos !== repos.join('\n')) {
      repoSel.replaceChildren(el('option', { value: '' }, 'All apps'), ...repos.map((r) => el('option', { value: r }, shortName(r))));
      repoSel.dataset.repos = repos.join('\n');
    }
    if (repoSel.value !== f.repo) repoSel.value = f.repo;
    const kindSel = gapControls.querySelector<HTMLSelectElement>('#gap-kind')!;
    if (kindSel.value !== f.kind) kindSel.value = f.kind;
    gapControls.querySelector<HTMLInputElement>('#gap-beta')!.checked = f.betaOnly;
    gapControls.querySelector<HTMLInputElement>('#gap-closed')!.checked = f.hideClosed;
    const hours = gapControls.querySelector<HTMLInputElement>('#gap-hours')!;
    if (document.activeElement !== hours) hours.value = f.minHours ? String(f.minHours) : '';
    const text = gapControls.querySelector<HTMLInputElement>('#gap-text')!;
    if (document.activeElement !== text) text.value = f.text;
    return gapControls;
  }

  const GAP_COLUMNS: readonly { key: string; label: string }[] = [
    { key: 'app', label: 'App' }, { key: 'rank', label: 'Rank' }, { key: 'id', label: 'Id' }, { key: 'gap', label: 'Gap' },
    { key: 'blocks', label: 'Blocks' }, { key: 'kind', label: 'Kind' }, { key: 'hours', label: 'Hours' }, { key: 'doc', label: 'Doc' },
    { key: 'reviewed', label: 'Reviewed' },
  ];

  /** The flag of a gap's Blocks cell. */
  function flagCell(g: Gap): HTMLElement {
    const b = blocksLabel(g);
    return el('td', { title: b.title }, b.text ? el('span', { class: classes('flag', b.text.toLowerCase().replace(' ', '-')) }, b.text) : '');
  }

  /** A gap's Hours cell: struck through when the hours are counted inside another gap. */
  function gapHoursCell(g: Gap): HTMLElement {
    const h = cellValue(g.hours);
    return el('td', { title: h ? h.raw : whyMissing(g.hours) },
      g.counted_in ? el('s', { title: `Counted in ${g.counted_in}` }, hoursText(h)) : hoursText(h));
  }

  function renderAllGaps(snap: Snapshot): void {
    const filters = gapFilters(snap);
    if (filters.parentNode !== $('parity-filters')) $('parity-filters').replaceChildren(filters);
    const gaps = allGaps(snap.repos, state.gapFilter, state.gapSort);
    const sums = kindSums(allGaps(snap.repos, { ...state.gapFilter, kind: '' }));
    const summary = el('div', { class: 'kind-sums', id: 'kind-sums' },
      el('span', { class: 'kind-total' }, `${gaps.length} gaps · ${sumText(gapTotal(gaps))}`),
      sums.map((s) => el('button', {
        class: classes('kind-chip', state.gapFilter.kind === s.kind && 'on'),
        title: `${s.count} gaps in ${s.apps} apps, ${sumText(s)}; click to filter`,
        onclick: () => { state.gapFilter = { ...state.gapFilter, kind: state.gapFilter.kind === s.kind ? '' : s.kind }; save('gapFilter', state.gapFilter); render(); },
      }, `${s.kind}: ${s.count} · ${sumText(s)}`)));
    const head = el('tr', { class: 'cols' }, GAP_COLUMNS.map((c) => {
      const sorted = state.gapSort?.key === c.key;
      return el('th', {
        class: classes(sorted && 'sorted', sorted && state.gapSort?.dir === 'asc' && 'asc'),
        title: c.key === 'blocks' ? 'Default order: alpha blockers, beta blockers, partial blockers, the rest' : `Sort by ${c.label}`,
        onclick: () => { state.gapSort = nextGapSort(state.gapSort, c.key); save('gapSort', state.gapSort); render(); },
      }, c.label);
    }));
    const now = Date.now();
    const body = el('tbody', {}, gaps.map((g) => {
      const p = snap.repos.find((e) => e.repo === g.repo)!.parity!;
      const age = daysSince(g.reviewed, now);
      return el('tr', { class: classes(g.closed && 'closed'), dataset: { repo: g.repo } },
        el('td', {}, shortName(g.repo)),
        el('td', {}, g.rank ? String(g.rank) : el('span', { class: 'muted', title: g.group ?? '' }, '·')),
        el('td', {}, g.id),
        el('td', { class: 'gap-title', title: g.detail ?? '' }, srcLink(g.repo, p, g.detail_src ?? g.src, g.title),
          g.paired_with.length ? el('span', { class: 'muted' }, ` (also ${g.paired_with.join(', ')})`) : null),
        flagCell(g),
        el('td', { class: 'muted' }, gapKinds(g).join(', ')),
        gapHoursCell(g),
        el('td', {}, docCell(g.repo, p, g.doc)),
        el('td', { class: age !== null && age > warnDays(snap) ? 'old' : 'muted' }, age === null ? '—' : `${age}d`));
    }));
    if (!gaps.length) body.append(el('tr', {}, el('td', { colspan: GAP_COLUMNS.length, class: 'empty' }, 'No gaps match.')));
    $('parity-main').replaceChildren(summary, el('table', { class: 'gaps-table', id: 'gaps-table' }, el('thead', {}, head), body));
  }

  /** One section of the detail pane. */
  const section = (title: string, ...kids: (Node | null | false | undefined)[]): HTMLElement =>
    el('section', { class: 'detail-section' }, el('h3', {}, title), ...kids);

  /**
   * Fills the detail pane with `kids` for `repo`. Every render draws the pane
   * again, so for the same repo the sections the user expanded stay open, the
   * element with the keyboard focus gets it back, and the scroll position
   * stays. Elements are matched by `data-key`; a summary by its section's key.
   */
  function replaceDetail(pane: HTMLElement, repo: string, ...kids: (Node | null | false | undefined)[]): void {
    const same = pane.dataset.repo === repo;
    const open = new Set(same ? [...pane.querySelectorAll<HTMLElement>('details[open][data-key]')].map((d) => d.dataset.key) : []);
    const focused = document.activeElement as HTMLElement | null;
    const active = focused && pane.contains(focused) ? focused : null;
    const focusKey = active?.tagName === 'SUMMARY' ? `${active.closest<HTMLElement>('details')?.dataset.key ?? ''} summary` : active?.dataset.key;
    const top = pane.scrollTop;
    pane.replaceChildren(...kids.filter((k): k is Node => !!k));
    pane.dataset.repo = repo;
    if (!same) return;
    pane.querySelectorAll<HTMLElement>('details[data-key]').forEach((d) => { if (open.has(d.dataset.key)) d.setAttribute('open', ''); });
    if (focusKey) {
      const summary = focusKey.endsWith(' summary');
      const key = summary ? focusKey.slice(0, -' summary'.length) : focusKey;
      const owner = [...pane.querySelectorAll<HTMLElement>('[data-key]')].find((n) => n.dataset.key === key);
      const target = summary ? owner?.querySelector<HTMLElement>(':scope > summary') : owner;
      target?.focus({ preventScroll: true });
    }
    pane.scrollTop = top;
  }

  function renderDetail(snap: Snapshot): void {
    const pane = $('parity-detail');
    const e = snap.repos.find((r) => r.repo === state.paritySel);
    pane.hidden = !state.detailOpen || !e || state.parityView !== 'apps';
    $('parity-view').classList.toggle('with-detail', !pane.hidden);
    if (pane.hidden || !e) return;
    const p = e.parity;
    const close = el('button', { class: 'icon-button small detail-close', title: 'Close (Esc)', 'aria-label': 'Close the detail pane',
      dataset: { key: 'close' }, onclick: () => { state.detailOpen = false; render(); } }, '✕');
    if (!p || p.na || e.inaccessible) {
      replaceDetail(pane, e.repo, el('div', { class: 'detail-head' }, appIcon(e), el('h2', {}, shortName(e.repo)), close),
        el('p', { class: 'muted' }, e.inaccessible ? 'Not accessible (private, or not found).' : p?.na ?? 'Not read yet.'));
      return;
    }
    const repo = e.repo;
    const stage = stageOf(p);
    const target = p.files.find((f) => f.target)?.target;
    const head = el('div', { class: 'detail-head' }, appIcon(e), el('h2', {}, shortName(repo)),
      stage && el('span', { class: classes('stage', stage.replace(' ', '-')) }, stage),
      target && el('span', { class: 'muted target' }, `vs ${target}`), close);
    const { dims, byHours } = dimsByDrag(p.dims);
    const ar = areasByDrag(p.areas);
    const areas = ar.areas.length ? areaTable(repo, p, ar.areas) : null;
    const checks = p.checklists.map((c) => checklistBlock(repo, p, c));

    replaceDetail(pane, repo, head, detailNumbers(repo, p),
      section('Freshness', el('div', { class: 'fresh-strip' }, p.files.map((f) => freshChip(repo, p, f)))),
      section(byHours ? 'Holding it back (sorted by hours: no weights in source)' : 'Holding it back', dimTable(repo, p, dims),
        areas && el('h4', {}, areasHeading(ar.byHours, p.area_weights_why)), areas,
        areas && el('p', { class: 'muted small' }, 'The Missing chips are read from the area’s gaps text; the text itself is under each row.')),
      gapSection(repo, p),
      section('Checklists', ...(checks.length ? checks : [el('p', { class: 'muted' }, 'No machine checklist in this repo.')]), checklistDocs(repo, p)),
      section('Parser notes', parserNotes(repo, p)));
  }

  /** The detail pane's headline numbers: the readiness figures and the hours to each stage. */
  function detailNumbers(repo: string, p: Parity): HTMLElement {
    const number = (label: string, f: Figure) => el('div', { class: 'number' }, el('span', { class: 'label' }, label), figureCell(repo, p, f),
      f.state === 'ok' && f.low !== null && f.high !== null && el('span', { class: 'range-text' }, `${f.low}–${f.high}%`),
      f.state === 'ok' && BASIS_BADGE[f.basis] && el('span', { class: `basis ${f.basis}` }, BASIS_BADGE[f.basis]));
    const hoursNumber = (label: string, c: Cell<Hours>) =>
      el('div', { class: 'number' }, el('span', { class: 'label' }, label), hoursCell(repo, p, c));
    return el('div', { class: 'numbers' },
      number('Breadth', p.breadth), number('Ready', p.ready), number('Mainstream', p.mainstream), number('Essentials', p.essentials),
      hoursNumber('To alpha', p.to_alpha), hoursNumber('To beta', p.to_beta), hoursNumber('To full', p.to_full));
  }

  /** One parity document's chip in the Freshness strip. */
  function freshChip(repo: string, p: Parity, f: DocFile): HTMLElement {
    const name = f.path.split('/').pop() ?? f.path;
    const dates = fileDates(f);
    const tip = [f.path, f.date_lines > 1 ? `${f.date_lines} date lines` : '', f.commit_date ? `Last commit ${localTime(f.commit_date)}` : 'Last commit not read']
      .filter(Boolean).join('\n');
    return el('span', { class: classes('fresh-chip', !!f.why && 'nodate'), title: tip },
      srcLink(repo, p, { path: f.path, line: f.line ?? 0 }, name), el('span', { class: 'muted' }, ` ${dates || '—'}`));
  }

  /** The dimensions table, or why there is none. */
  function dimTable(repo: string, p: Parity, dims: readonly Dim[]): HTMLElement {
    if (!dims.length) return el('p', { class: 'muted' }, whyMissing(p.dims_total));
    return el('table', { class: 'detail-table' },
      el('thead', {}, el('tr', {}, ['Dimension', 'Weight', 'Ready', 'Lost', 'Hours', 'Doc'].map((t) => el('th', {}, t)))),
      el('tbody', {}, dims.map((d) => el('tr', { class: d.child ? 'child muted' : '' },
        el('td', { title: dimTip(d) }, d.child ? '↳ ' : '', srcLink(repo, p, d.src, d.name.split(' (')[0]!)),
        el('td', { title: d.weight_src ?? '' }, d.weight === null ? el('span', { class: 'muted', title: 'Not weighted' }, '—') : String(d.weight)),
        el('td', {}, d.fills === 'breadth' ? el('span', { title: 'Breadth row' }, `${scoreText(dimScore(d))} breadth`) : scoreText(d.ready)),
        el('td', {}, d.shortfall === null ? '' : `−${d.shortfall.toFixed(1)}`),
        el('td', { title: d.hours.state === 'ok' ? d.hours.v.raw : whyMissing(d.hours) }, hoursText(cellValue(d.hours))),
        el('td', {}, docCell(repo, p, d.doc))))));
  }

  /** The feature areas table, each row with its missing features and the gaps text under them. */
  function areaTable(repo: string, p: Parity, areas: readonly Area[]): HTMLElement {
    return el('table', { class: 'detail-table areas' },
      el('thead', {}, el('tr', {}, ['Area', 'Weight', 'Breadth', 'Ready', 'Hours', 'Missing'].map((t) => el('th', {}, t)))),
      el('tbody', {}, areas.map((a) => el('tr', { class: a.unweighted ? 'muted' : '' },
        el('td', { title: a.full_name }, srcLink(repo, p, a.src, a.name), a.conflict && el('span', { class: 'warn', title: a.conflict }, ' ⚠'),
          a.unweighted && el('span', { class: 'na' }, 'unweighted')),
        el('td', { title: a.weight_src ?? p.area_weights_why ?? '' }, a.weight === null ? '—' : String(a.weight)),
        el('td', {}, scoreText(a.breadth)),
        el('td', { title: a.ready_from ? `From ${a.ready_from}` : '' }, scoreText(a.ready)),
        el('td', {}, hoursText(cellValue(a.hours))),
        el('td', {}, el('details', { dataset: { key: `area/${a.key}` } }, el('summary', { title: a.gaps_header ?? '' },
          a.missing.map((c) => el('span', { class: 'chip', title: c.hover ?? '' }, c.text)),
          a.more ? el('span', { class: 'chip more' }, `+${a.more} more`) : null,
          !a.missing.length && el('span', { class: 'muted' }, a.raw_gaps ? 'show text' : '—')),
          el('p', { class: 'raw' }, a.raw_gaps || '(empty)')))))));
  }

  /** The sums under the ranked gaps, or why the beta blockers are unknown; null when the report has no gaps. */
  function gapTotalsLine(p: Parity): HTMLElement | null {
    if (!p.gaps.length) return null;
    const t = p.gap_totals;
    if (t.beta_unknown) return el('p', { class: 'gap-totals muted' }, `${betaUnknownWhy(p)}.`);
    return el('p', { class: 'gap-totals' },
      t.beta ? `Σ beta gaps ${sumText(t.beta)} (${t.beta.count})` : 'No beta gaps',
      t.partial ? ` + ${partText(t.partial)}` : '',
      t.stated.state === 'ok' ? `; docs/gaps.md says ${hoursText(t.stated.v)}` : '',
      p.to_beta.state === 'ok' ? `; ROADMAP says ${hoursText(p.to_beta.v)} to beta` : '');
  }

  /** The Ranked gaps section: the ranked table, the sums, and a table for each group of unranked gaps. */
  function gapSection(repo: string, p: Parity): HTMLElement {
    const gaps = p.gaps.filter((g) => !state.detailBetaOnly || g.beta === 'yes');
    const ranked = gaps.filter((g) => g.rank > 0);
    const unranked = gaps.filter((g) => g.rank === 0);
    const gapRow = (g: Gap) => el('tr', { class: g.closed ? 'closed' : '' },
      el('td', {}, g.rank ? String(g.rank) : ''), el('td', {}, g.id),
      el('td', { title: g.detail ?? '' }, srcLink(repo, p, g.detail_src ?? g.src, g.title)),
      flagCell(g),
      el('td', { class: 'muted' }, gapKinds(g).join(', ')),
      gapHoursCell(g),
      el('td', {}, docCell(repo, p, g.doc)));
    const gapHead = el('thead', {}, el('tr', {}, ['#', 'Id', 'Gap', 'Blocks', 'Kind', 'Hours', 'Doc'].map((t) => el('th', {}, t))));
    const groups = [...new Set(unranked.map((g) => g.group ?? ''))];
    const rankedTable = ranked.length ? el('table', { class: 'detail-table gaps' }, gapHead, el('tbody', {}, ranked.map(gapRow))) : null;
    const empty = !gaps.length && el('p', { class: 'muted' }, p.gaps.length ? 'None match.' : betaUnknownWhy(p));
    return section('Ranked gaps',
      el('label', { class: 'toggle' }, el('input', { type: 'checkbox', id: 'detail-beta', dataset: { key: 'beta-only' }, checked: state.detailBetaOnly ? 'checked' : null,
        onchange: (ev: Event) => { state.detailBetaOnly = (ev.target as HTMLInputElement).checked; render(); } }), 'Beta blockers only'),
      rankedTable,
      empty,
      gapTotalsLine(p),
      ...groups.map((grp) => el('div', { class: 'unranked' }, el('h4', {}, grp || 'Unranked'),
        el('table', { class: 'detail-table gaps' }, el('tbody', {}, unranked.filter((g) => (g.group ?? '') === grp).map(gapRow))))));
  }

  /** One machine checklist: its total and missing rows by group, or its tiers or groups and the rows not done. */
  function checklistBlock(repo: string, p: Parity, c: Checklist): HTMLElement {
    const title = srcLink(repo, p, { path: c.path, line: 0 }, c.path);
    if (c.kind === 'presence') {
      const tot = c.total.state === 'ok' ? `${c.total.v.done} of ${c.total.v.total}` : whyMissing(c.total);
      const byGroup = new Map<string, typeof c.missing>();
      for (const m of c.missing) byGroup.set(m.group, [...(byGroup.get(m.group) ?? []), m]);
      return el('div', { class: 'checklist' }, el('h4', {}, title, ` · ${tot}`),
        [...byGroup].map(([g, rows]) => el('details', { dataset: { key: `presence/${c.path}/${g}` } }, el('summary', {}, `${g || 'Missing'} (${rows.length})`),
          el('ul', {}, rows.map((r) => el('li', {}, srcLink(repo, p, { path: c.path, line: r.line }, r.text)))))),
        c.more ? el('p', { class: 'muted' }, `+${c.more} more`) : null);
    }
    const tiers = c.kind === 'tiered' ? c.tiers : c.groups;
    const more = c.more ? `, +${c.more} more` : '';
    return el('div', { class: 'checklist' }, el('h4', {}, title, c.overall !== null ? ` · ${formatPct(c.overall)}` : ''),
      tiers.map((x) => {
        const n = x.done + x.ahead + x.partial + x.missing + x.excluded || 1;
        return el('div', { class: 'tier', title: tierTip(x) },
          el('span', { class: 'tier-name' }, x.name),
          el('span', { class: 'stack' }, (['done', 'ahead', 'partial', 'missing', 'excluded'] as const).map((k) =>
            el('span', { class: `part ${k}`, style: `width: ${((x[k] / n) * 100).toFixed(1)}%` }))),
          el('span', { class: 'tier-pct' }, x.pct === null ? '—' : formatPct(x.pct)));
      }),
      c.rows.length ? el('details', { dataset: { key: `rows/${c.path}` } }, el('summary', {}, `Partial and missing rows (${c.rows.length}${more})`),
        el('ul', {}, c.rows.map((r) => el('li', {}, el('span', { class: `row-status ${r.status.replace(' ', '-')}` }, r.status), ' ',
          el('span', { class: 'muted' }, r.group), ' ', srcLink(repo, p, { path: c.path, line: r.line }, r.text),
          r.notes && el('span', { class: 'muted' }, ` · ${r.notes}`))))) : null);
  }

  /** The hand-written parity documents, each with its score, counts, dates and rows; null when there are none. */
  function checklistDocs(repo: string, p: Parity): HTMLElement | null {
    if (!p.docs.length) return null;
    return el('div', { class: 'checklist-docs' }, el('h4', {}, 'Checklist docs'),
      el('ul', {}, p.docs.map((d) => {
        const f = p.files.find((x) => x.path === d.path);
        const counts = d.counts ? `${d.counts.done} done · ${d.counts.partial} partial · ${d.counts.missing} missing` : '';
        const rows = [...d.rows, ...d.pct_rows];
        return el('li', {}, srcLink(repo, p, { path: d.path, line: 0 }, d.path.split('/').pop() ?? d.path),
          d.score.state === 'ok' ? ` · ${formatPct(d.score.v.value)}` : '',
          counts && el('span', {}, ` · ${counts}`), d.pct_rows.length ? el('span', {}, ` · ${d.pct_rows.length} rows with a %`) : null,
          d.why && el('span', { class: 'muted' }, ` · ${d.why}`),
          f && el('span', { class: 'muted' }, ` · reviewed ${f.reviewed ?? '—'}, updated ${f.updated ?? '—'}`),
          rows.length ? el('details', { dataset: { key: `docrows/${d.path}` } }, el('summary', {}, 'Rows'),
            el('ul', {}, rows.map((r) => el('li', {}, el('span', { class: 'row-status' }, r.status), ' ',
              srcLink(repo, p, { path: d.path, line: r.line }, r.text))))) : null);
      })));
  }

  /** The parser's notes about the documents, or "None.". */
  function parserNotes(repo: string, p: Parity): HTMLElement {
    if (!p.notes.length) return el('p', { class: 'muted' }, 'None.');
    return el('ul', { class: 'notes' }, p.notes.map((n) => el('li', { class: n.level },
      n.src ? srcLink(repo, p, n.src, n.text) : n.text, n.src ? el('span', { class: 'muted' }, ` ${n.src.path}:${n.src.line}`) : null)));
  }

  function renderParity(snap: Snapshot): void {
    document.querySelectorAll<HTMLElement>('#parity-view .seg').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.pview === state.parityView)));
    if (state.parityView === 'apps') renderParityApps(snap);
    else renderAllGaps(snap);
    renderDetail(snap);
  }

  /** Moves the Apps selection by `step` rows. */
  function moveSelection(step: number): void {
    const snap = state.snap;
    if (!snap) return;
    const rows = parityOrder(shownRepos(snap).filter(isParityApp), state.paritySort, state.audience).map((e) => e.repo);
    if (!rows.length) return;
    const i = state.paritySel ? rows.indexOf(state.paritySel) : -1;
    state.paritySel = rows[Math.max(0, Math.min(rows.length - 1, i + step))]!;
    render();
    document.querySelector('#parity-rows tr.selected')?.scrollIntoView?.({ block: 'nearest' });
  }

  function renderStatus(snap: Snapshot): void {
    const { oldest, stale } = freshness(snap);
    const pill = $('fresh-pill');
    if (snap.refreshing) { pill.className = 'pill refreshing'; pill.textContent = 'REFRESHING'; }
    else if (stale) { pill.className = 'pill stale'; pill.textContent = 'STALE'; }
    else { pill.className = 'pill fresh'; pill.textContent = 'FRESH'; }
    const last = snap.last_full_refresh_at ? Date.parse(snap.last_full_refresh_at) : null;
    let text: string;
    if (oldest === null) text = last ? `Partial data · last full refresh ${clock(last)}` : 'No data yet';
    else {
      text = `Data as of ${clock(oldest)} (${ago(new Date(oldest).toISOString())} ago)`;
      if (last && Math.abs(last - oldest) > 60e3) text += ` · last full refresh ${clock(last)}`;
    }
    $('refreshed').textContent = text;
    $('refreshed').title = [
      `Oldest data on screen: ${oldest ? localTime(new Date(oldest).toISOString()) : '—'}`,
      `Last full refresh: ${localTime(snap.last_full_refresh_at) || '—'}`,
      `Stale after ${Math.round(snap.stale_after_secs / 60)} min without new data`,
    ].join('\n');
    $('refresh').classList.toggle('spinning', !!snap.refreshing && state.view !== 'prs');

    const failing = snap.repos.filter((r) => r.error);
    // A snapshot-wide problem (a broken config, a rate limit) matters on every tab.
    const failures = failing.map((r) => `${shortName(r.repo)} (${r.error})`).join('; ');
    const noun = failing.length > 1 ? 'repos' : 'repo';
    const msgs = [
      snap.error,
      state.view !== 'prs' && failing.length ? `${failing.length} ${noun} failed last poll: ${failures}` : null,
    ].filter(Boolean);
    $('banner').hidden = !msgs.length;
    $('banner').textContent = msgs.join(' — ');

    $('next').textContent = snap.refreshing ? 'Fetching from GitHub…'
      : snap.next_refresh_at ? `Next fetch ${clock(Date.parse(snap.next_refresh_at))} · each repo every ${Math.round(snap.poll_secs / 60)} min` : '';
    $('budget').textContent = snap.rate_limit_remaining != null ? `GitHub budget ${num(snap.rate_limit_remaining)}` : '';
    const token = tokenStatus(snap.token);
    $('token').textContent = token.text;
    $('token').title = token.title;
    $('token').classList.toggle('bad', token.bad);
    const shown = shownRepos(snap);
    $('repo-count').textContent = String(shown.length);
    const blockers = parityBadge(shown);
    $('parity-count').textContent = blockers ? String(blockers) : '';
    $('parity-count').title = `${blockers} open gaps that block alpha or beta`;
  }

  function render(reason: Reason = 'user'): void {
    // Reordering the table mid-drag would move rows under the user's hand;
    // the drop renders anyway.
    const snap = state.snap;
    if (!snap || drag?.moved) return;
    renderStatus(snap);
    renderMineBadge();
    if (state.view === 'repos') {
      // Redrawing the table removes the focused caret, so its focus key is read first.
      const focused = (document.activeElement as HTMLElement | null)?.dataset?.focus;
      renderTable(snap, reason);
      renderRepoCarets(focused);
    }
    else if (state.view === 'parity') renderParity({ ...snap, repos: shownRepos(snap) });
    else if (state.view === 'people') renderPeopleView(snap);
    else if (state.view === 'mine') renderMineView(snap);
    else if (state.view === 'settings') showTokenSource(snap);
  }

  /** What's on screen for the current tab, whether or not there's data yet. */
  function renderTabs(): void {
    const onPrs = state.view === 'prs';
    document.querySelectorAll<HTMLElement>('[data-view]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === state.view)));
    const table = $('repos-view');
    const shown = table.hidden && state.view === 'repos';
    table.hidden = state.view !== 'repos';
    if (shown) resumeFlashes(table.querySelectorAll<HTMLTableCellElement>('td.changed'));
    $('settings-view').hidden = state.view !== 'settings';
    $('parity-view').hidden = state.view !== 'parity';
    if (state.view !== 'people') $('people-view').hidden = true;
    if (state.view !== 'mine') $('mine-view').hidden = true;
    $('prs-view').hidden = !onPrs;
    for (const id of ['pr-nav', 'crumbs', 'pr-pill', 'pr-foot']) $(id).hidden = !onPrs;
    for (const id of ['fresh-pill', 'refreshed', 'status-foot']) $(id).hidden = onPrs;
    prs.setActive(onPrs);
  }

  function setView(v: View): void {
    // Choosing the PR tab again goes back to its top, as a second Esc would.
    if (v === 'prs' && state.view === 'prs') prs.home();
    // Leaving Settings drops its unsaved edits.
    if (v !== 'settings') settings = null;
    state.view = v;
    // A hidden table gets no pointerleave.
    if (v !== 'repos') hovering = false;
    if (v !== 'settings') save('view', v);
    renderTabs();
    render();
  }

  // ───────────────────────────── settings ─────────────────────────────
  // The Settings view edits ~/.craft_status_config.toml through the host:
  // `get_settings` reads it and `save_settings` checks the values again and
  // writes them. Fields come from SETTING_FIELDS, so a new config field needs
  // an entry there, plus its Rust field.

  /** The open Settings view: the file's values as loaded, and the edits. */
  let settings: { loaded: Settings; draft: Config } | null = null;
  /** The view Settings goes back to when closed. */
  let settingsBack: Exclude<View, 'settings'> = 'repos';
  let saving = false;
  /** Counts openings, so a load that finishes after Settings closed, or opened again, is dropped. */
  let openings = 0;

  async function openSettings(): Promise<void> {
    if (state.view === 'settings') return;
    settingsBack = state.view;
    const opening = ++openings;
    setView('settings');
    $('settings-form').replaceChildren();
    setSettingsStatus('Loading…');
    checkSettings();
    const current = (): boolean => opening === openings && state.view === 'settings';
    try {
      const loaded = await api.invoke<Settings | null>('get_settings');
      if (!current()) return;
      // The browser stand-in answers commands it lacks with null.
      if (!loaded) { setSettingsStatus('Settings need the app.'); return; }
      settings = { loaded, draft: loaded.config };
      buildSettings();
      setSettingsStatus('');
    } catch (e) {
      if (current()) setSettingsStatus(`Could not read the config file: ${e}`, 'error');
    }
  }

  function closeSettings(): void {
    setView(settingsBack);
  }

  function setSettingsStatus(text: string, kind: '' | 'ok' | 'error' = ''): void {
    const s = $('settings-status');
    s.textContent = text;
    s.className = kind;
  }

  /** Changes one field of the edits and shows what keeps them from being saved. */
  function editSetting(key: string, v: unknown): void {
    if (!settings || saving) return;
    settings.draft = withSetting(settings.draft, key, v);
    setSettingsStatus('');
    checkSettings();
  }

  /** Shows each field's problem and enables Save when there are none. A
   * problem marks the input its message describes as invalid. The fields are
   * disabled while a save runs, since the reload after it replaces them. */
  function checkSettings(): void {
    const problems = settings ? settingsProblems(settings.draft) : {};
    document.querySelectorAll<HTMLFieldSetElement>('#settings-form fieldset').forEach((f) => { f.disabled = saving; });
    document.querySelectorAll<HTMLElement>('#settings-form .field-error[data-for]').forEach((n) => {
      const key = n.dataset.for ?? '';
      n.textContent = problems[key] ?? '';
      document.querySelector(`#settings-form [aria-describedby~="${n.id}"]`)?.setAttribute('aria-invalid', String(key in problems));
    });
    $<HTMLButtonElement>('settings-save').disabled = !settings || saving || Object.keys(problems).length > 0;
  }

  const settingId = (key: string): string => `setting-${key.replaceAll('.', '-')}`;

  /** Says which token the last fetch used, next to the token field. */
  function showTokenSource(snap: Snapshot): void {
    const n = document.getElementById('settings-token-source');
    if (n) n.textContent = tokenSourceNote(snap.token);
  }

  function buildSettings(): void {
    if (!settings) return;
    const sections = new Map<string, HTMLElement>();
    const section = (name: string): HTMLElement => {
      let s = sections.get(name);
      if (!s) { s = el('fieldset', { class: 'settings-section' }, el('legend', {}, name)); sections.set(name, s); }
      return s;
    };
    section('Repositories').append(repoEditor());
    for (const f of SETTING_FIELDS) section(f.section).append(settingRow(f, settings));
    $('settings-form').replaceChildren(el('p', { class: 'settings-path' }, settings.loaded.path), ...sections.values());
    drawRepos();
    checkSettings();
  }

  function settingRow(f: SettingField, s: { loaded: Settings; draft: Config }): HTMLElement {
    const id = settingId(f.key);
    const v = getSetting(s.draft, f.key);
    let input: HTMLInputElement;
    const extra: HTMLElement[] = [];
    if (f.kind === 'bool') {
      input = el('input', { type: 'checkbox', id, onchange: () => editSetting(f.key, input.checked) });
      input.checked = Boolean(v);
    } else if (f.kind === 'secret') {
      // The host never sends the saved token: an empty field keeps it.
      input = el('input', {
        type: 'password', id, autocomplete: 'off', spellcheck: 'false',
        placeholder: s.loaded.token_set ? 'Saved token kept unless you type a new one' : 'No token saved',
      });
      if (s.loaded.token_set) {
        extra.push(el('label', { class: 'toggle' }, el('input', { type: 'checkbox', id: 'setting-token-clear' }), 'Remove the saved token'));
      }
      extra.push(el('span', { class: 'help', id: 'settings-token-source' }, tokenSourceNote(state.snap?.token)));
    } else {
      const numeric = f.kind === 'number';
      // An empty number field is NaN, which settingsProblems reports.
      const typed = (): number | string => {
        if (!numeric) return input.value;
        return input.value.trim() === '' ? Number.NaN : Number(input.value);
      };
      input = el('input', {
        type: numeric ? 'number' : 'text', id, min: f.min, max: f.max, step: f.step, spellcheck: 'false', autocomplete: 'off',
        oninput: () => editSetting(f.key, typed()),
      });
      input.value = typeof v === 'number' || typeof v === 'string' ? String(v) : '';
    }
    const errorId = `${id}-error`;
    input.setAttribute('aria-describedby', f.kind === 'secret' ? `settings-token-source ${errorId}` : errorId);
    return el('div', { class: 'setting' },
      el('label', { for: id }, f.label,
        f.relaunch && el('span', { class: 'relaunch', title: 'Applies when Craft Status is next launched' }, 'relaunch')),
      el('div', { class: 'setting-input' }, input, ...extra,
        f.help && el('span', { class: 'help' }, f.help),
        el('span', { class: 'field-error', id: errorId, dataset: { for: f.key } })));
  }

  function repoEditor(): HTMLElement {
    const input = el('input', {
      type: 'text', id: 'settings-repo-input', placeholder: 'owner/name or a GitHub URL', spellcheck: 'false', autocomplete: 'off',
      'aria-describedby': `settings-repo-error ${settingId('repos')}-error`,
      oninput: () => { error.textContent = ''; },
      onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); add(); } },
    });
    const error = el('span', { class: 'field-error', id: 'settings-repo-error' });
    const add = (): void => {
      if (!settings) return;
      const problem = repoProblem(input.value, settings.draft.repos);
      if (problem) { error.textContent = problem; return; }
      editSetting('repos', [...settings.draft.repos, normalizeRepo(input.value)!]);
      input.value = '';
      drawRepos();
    };
    return el('div', { class: 'repo-editor' },
      el('ol', { class: 'repo-list', id: 'settings-repos' }),
      el('div', { class: 'repo-add' }, input, el('button', { class: 'button', id: 'settings-repo-add', onclick: add }, 'Add')),
      error,
      el('span', { class: 'field-error', id: `${settingId('repos')}-error`, dataset: { for: 'repos' } }));
  }

  /** Draws the repo list. Drawing it replaces every button, the focused one
   * included, so `focus` names the button to focus afterwards. */
  function drawRepos(focus?: RepoFocus): void {
    if (!settings) return;
    const repos = settings.draft.repos;
    const change = (next: string[], then: RepoFocus): void => { editSetting('repos', next); drawRepos(then); };
    const move = (i: number, j: number, action: RepoAction): void => {
      const next = [...repos];
      [next[i], next[j]] = [next[j]!, next[i]!];
      change(next, { row: j, action });
    };
    const button = (label: string, action: RepoAction, title: string, disabled: boolean, onclick: () => void): HTMLElement =>
      el('button', { class: 'icon-button small', title, 'aria-label': title, disabled, onclick, dataset: { action } }, label);
    $('settings-repos').replaceChildren(...repos.map((r, i) => el('li', { dataset: { repo: r } },
      el('span', { class: 'repo-name' }, r),
      button('↑', 'up', `Move ${r} up`, i === 0, () => move(i, i - 1, 'up')),
      button('↓', 'down', `Move ${r} down`, i === repos.length - 1, () => move(i, i + 1, 'down')),
      button('✕', 'remove', `Remove ${r}`, false, () => change(repos.filter((_, k) => k !== i), { row: Math.min(i, repos.length - 2), action: 'remove' })))));
    if (!repos.length) $('settings-repos').append(el('li', { class: 'empty' }, 'No repositories: the table will be empty.'));
    if (focus) focusRepoButton(focus);
  }

  /** Focuses `focus.action`'s button in row `focus.row` of the repo list, or
   * the row's other move button when that one is disabled at the end of the
   * list. With no such row, the repo input takes the focus. */
  function focusRepoButton({ row, action }: RepoFocus): void {
    const li = $('settings-repos').querySelectorAll('li[data-repo]')[row];
    const pick = (a: RepoAction) => li?.querySelector<HTMLButtonElement>(`button[data-action="${a}"]`);
    const target = [pick(action), pick(action === 'up' ? 'down' : 'up')].find((b) => b && !b.disabled);
    (target ?? $('settings-repo-input')).focus();
  }

  async function saveSettings(): Promise<void> {
    const s = settings;
    if (!s || saving || Object.keys(settingsProblems(s.draft)).length) return;
    const token = $<HTMLInputElement>(settingId('github_token')).value.trim();
    const clear = document.querySelector<HTMLInputElement>('#setting-token-clear')?.checked ?? false;
    const config: Config = { ...s.draft, github_token: token };
    saving = true;
    checkSettings();
    setSettingsStatus('Saving…');
    let saved = false;
    try {
      // The host writes into the file only the values that differ from `base`.
      await api.invoke('save_settings', { config, base: s.loaded.config, keepToken: !token && !clear });
      saved = true;
      const relaunch = relaunchChanges(s.loaded.config, s.draft);
      const loaded = await api.invoke<Settings>('get_settings');
      if (settings !== s) return;
      settings = { loaded, draft: loaded.config };
      buildSettings();
      setSettingsStatus(relaunch.length ? `Saved. Relaunch Craft Status to apply: ${relaunch.join(', ')}.` : 'Saved.', 'ok');
    } catch (e) {
      if (settings === s) setSettingsStatus(saved ? `Saved, but the file could not be read back: ${e}` : `Not saved: ${e}`, 'error');
    } finally {
      saving = false;
      checkSettings();
    }
  }

  function applyMeta(m: Meta | null): void {
    state.meta = m ?? {};
    document.documentElement.style.setProperty('--opacity', String(state.meta.opacity ?? 0.96));
    $('pin').setAttribute('aria-pressed', String(!!state.meta.always_on_top));
    const mac = navigator.platform.toLowerCase().includes('mac');
    $('shortcut').textContent = (state.meta.shortcut ?? '').replace('CmdOrCtrl', mac ? '⌘' : 'Ctrl').replace('Shift', '⇧').replaceAll('+', '');
    prs.setHighQuality(state.meta.high_quality);
    prs.setVerticalHeadings(state.meta.table_headings?.prs !== 'horizontal');
    render();
  }

  // ───────────────────────────── wiring ─────────────────────────────

  const prs = startPrs(api, prRoute);
  prs.setHiddenKinds(state.hiddenKinds);

  const kindToggles = REPO_KINDS.map((k) => el('button', {
    class: 'kind',
    'data-kind': k.id,
    onclick: () => {
      state.hiddenKinds = toggleKind(state.hiddenKinds, k.id);
      save('hiddenKinds', state.hiddenKinds);
      renderKinds();
      prs.setHiddenKinds(state.hiddenKinds);
      refreshPeopleScope();
      render();
    },
  }, k.label));
  $('repo-kinds').replaceChildren(...kindToggles);

  function renderKinds(): void {
    REPO_KINDS.forEach((k, i) => {
      const on = !state.hiddenKinds.includes(k.id);
      kindToggles[i]!.setAttribute('aria-pressed', String(on));
      kindToggles[i]!.title = `${on ? 'Hide' : 'Show'} ${k.label.toLowerCase()} on every tab`;
    });
  }
  renderKinds();

  document.querySelectorAll<HTMLElement>('[data-view]').forEach((b) => b.addEventListener('click', () => {
    setView(viewOf(b.dataset.view));
  }));
  document.querySelectorAll<HTMLElement>('#parity-view .seg').forEach((b) => b.addEventListener('click', () => {
    state.parityView = b.dataset.pview === 'gaps' ? 'gaps' : 'apps';
    save('parityView', state.parityView);
    render();
  }));
  const refresh = (): void => {
    if (state.view === 'prs') prs.refresh();
    else void api.invoke('refresh_now');
  };
  $('refresh').addEventListener('click', refresh);
  $('pin').addEventListener('click', () => api.invoke('set_always_on_top', { on: !state.meta.always_on_top }));
  $('hide').addEventListener('click', () => api.invoke('hide_window'));
  $('settings').addEventListener('click', () => { if (state.view === 'settings') closeSettings(); else void openSettings(); });
  $('edit-config').addEventListener('click', () => void openSettings());
  $('settings-open-file').addEventListener('click', () => api.invoke('open_config'));
  $('settings-close').addEventListener('click', closeSettings);
  $('settings-save').addEventListener('click', () => void saveSettings());
  api.listen('craft:settings', () => void openSettings());
  $('resize').addEventListener('mousedown', (e) => { e.preventDefault(); api.startResize(); });
  $('people-window').addEventListener('change', (e) => {
    state.peopleWindow = (e.target as HTMLSelectElement).value;
    save('peopleWindow', state.peopleWindow);
    redrawPeople();
  });
  $('people-repo').addEventListener('change', (e) => { state.peopleRepo = (e.target as HTMLSelectElement).value; redrawPeople(); });
  document.querySelectorAll<HTMLElement>('#people-view .seg').forEach((b) => b.addEventListener('click', () => {
    state.peopleMode = peopleModeIn(b.dataset.pmode);
    save('peopleMode', state.peopleMode);
    redrawPeople();
  }));
  $('people-rank').addEventListener('change', (e) => {
    const id = (e.target as HTMLSelectElement).value;
    state.rankMode = RANK_MODES.find((m) => m.id === id)?.id ?? 'merged';
    save('rankMode', state.rankMode);
    redrawPeople();
  });
  $('people-type').addEventListener('change', (e) => {
    const key = (e.target as HTMLSelectElement).value;
    state.rankSort = { key, dir: key === 'person' ? 'asc' : 'desc' };
    save('rankSort', state.rankSort);
    redrawPeople();
  });
  $('mine-needs').addEventListener('change', (e) => {
    state.mineNeedsOnly = (e.target as HTMLInputElement).checked;
    save('mineNeedsOnly', state.mineNeedsOnly);
    mineRedraw = true;
    render();
  });
  $('people-group').addEventListener('change', (e) => {
    state.peopleGroup = (e.target as HTMLInputElement).checked;
    save('peopleGroup', state.peopleGroup);
    redrawPeople();
  });
  $('people-search').addEventListener('input', (e) => {
    state.peopleQuery = (e.target as HTMLInputElement).value;
    $('people-main').scrollTop = 0;
    redrawPeople();
  });
  // In the People tab, Esc clears the search and then leaves its box before
  // the shortcut handler below hides the window; ⌘F moves to the box. This
  // listener is added first, so it sees each key first.
  document.addEventListener('keydown', (e) => {
    if (state.view !== 'people') return;
    const search = $<HTMLInputElement>('people-search');
    if (e.key === 'Escape' && (state.peopleQuery || document.activeElement === search)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (state.peopleQuery) {
        state.peopleQuery = '';
        search.value = '';
        redrawPeople();
      } else search.blur();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      search.focus();
      search.select();
    }
  });
  api.listen<PeopleView>('craft:people', (v) => {
    if (state.hiddenKinds.length) {
      refreshPeopleScope(true);
      return;
    }
    peopleScopeKey = '*';
    peopleRequest += 1;
    peopleLoading = false;
    state.people = v;
    // The carets' tables come from the same records: open ones ask again.
    newPeopleView();
    renderPeopleBadge();
    mineRedraw = true;
    redrawPeople();
  });
  refreshPeopleScope();
  // The Apps view's keys, ahead of the window's: the arrows move the
  // selection, Enter opens its detail pane and Esc closes the pane before it
  // hides the window. Enter on a focused button, link or summary activates
  // that instead.
  document.addEventListener('keydown', (e) => {
    if (state.view !== 'parity' || state.parityView !== 'apps' || e.metaKey || e.ctrlKey) return;
    const target = e.target as Element | null;
    if (e.key === 'Escape' && state.detailOpen) { e.stopImmediatePropagation(); state.detailOpen = false; render(); }
    else if (target?.closest?.('input, select, textarea')) return;
    else if (e.key === 'ArrowDown') { e.preventDefault(); moveSelection(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveSelection(-1); }
    else if (e.key === 'Enter' && state.paritySel && !target?.closest?.('button, a, summary')) { e.preventDefault(); state.detailOpen = true; render(); }
  });
  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (state.view === 'prs' && prs.key(e)) e.preventDefault();
    else if (e.key === 'Escape') { if (state.view === 'settings') closeSettings(); else void api.invoke('hide_window'); }
    else if (mod && e.key === ',') { e.preventDefault(); void openSettings(); }
    else if (mod && e.key.toLowerCase() === 'r') { e.preventDefault(); refresh(); }
    else if (mod && e.key === '1') { e.preventDefault(); setView('repos'); }
    else if (mod && e.key === '2') { e.preventDefault(); setView('prs'); }
    else if (mod && e.key === '3') { e.preventDefault(); setView('parity'); }
    else if (mod && e.key === '4') { e.preventDefault(); setView('people'); }
    else if (mod && e.key === '5') { e.preventDefault(); setView('mine'); }
  });

  // pointerenter and pointerleave fire once for the whole tbody.
  $('tbody').addEventListener('pointerenter', () => { hovering = true; });
  /** Ends a hover and applies the order a snapshot held back. */
  function endHover(): void {
    hovering = false;
    if (pendingOrder) render();
  }
  $('tbody').addEventListener('pointerleave', endHover);
  // With overlay scrollbars, WebKit tracks the pointer only in the focused
  // window, so a pointer that leaves an unfocused window sends no pointerleave.
  window.addEventListener('blur', endHover);
  api.listen<boolean>('craft:focus', (focused) => { if (!focused) endHover(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) endHover(); });

  // Only a snapshot event highlights cells. The first render (from
  // get_snapshot), the clock, sorting, a window change and a drop do not.
  api.listen<Snapshot>('craft:snapshot', (s) => {
    const prev = new Map((state.snap?.repos ?? []).map((e) => [e.repo, e] as const));
    state.snap = s;
    refreshPeopleScope();
    render('data');
    flashChanges(prev, s);
  });
  api.listen<Meta>('craft:meta', applyMeta);
  // Relative times and staleness change with the clock alone.
  const clockTimer = setInterval(() => render('clock'), 15_000);

  renderTabs();
  (async () => {
    try {
      applyMeta(await api.invoke<Meta>('get_meta'));
      const initial = await api.invoke<Snapshot>('get_snapshot');
      // A craft:snapshot event that arrived first is kept: the host emits one
      // after every change, so anything newer in this reply follows as an event.
      if (!state.snap) {
        state.snap = initial;
        refreshPeopleScope();
        render('data');
      }
    } catch (e) {
      console.error(e);
    } finally {
      // Not requestAnimationFrame: WebKit never fires it while the window is hidden.
      api.invoke('window_ready');
    }
  })();

  return () => {
    clearInterval(clockTimer);
    prs.stop();
  };
}
