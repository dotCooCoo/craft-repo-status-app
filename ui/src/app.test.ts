// The UI end to end in happy-dom: index.html's markup, the real `start`, and a
// fake host API standing in for Tauri.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import { start } from './app.ts';
import type { Api } from './app.ts';
import { COLUMNS, RECENT } from './model.ts';
import type { Config, Meta, RepoEntry, RepoStats, Settings, Snapshot, UrgentIssue } from './model.ts';
import { BATCH_TIP, NOT_READ_YET, PRODUCT, RANK_COLUMNS, UNVERIFIED_TIP, rankRows } from './model.ts';
import type { DetailRow, Flow, Item, PeopleView, PersonDetail, PersonRow, Rank, RankRow, RepoPeople, WorkState } from './model.ts';
import type { TrackEvent, TrackRow } from './model.ts';

const HTML = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const BODY = HTML.match(/<body>([\s\S]*)<\/body>/)![1]!.replace(/<script[\s\S]*?<\/script>/g, '');

const NOW = new Date().toISOString();
const ROW_HEIGHT = 20;

const issue = (number: number, score: number, critical: boolean): UrgentIssue => ({
  number, score, critical, title: `Issue ${number}`, url: `https://github.com/o/x/issues/${number}`,
  created_at: NOW, updated_at: NOW, comments: 0, reactions: 0, labels: [], reasons: critical ? ['crash'] : [],
});

const stats = (s: Partial<RepoStats>): RepoStats => ({
  open_prs: 1, open_issues: 2, last_commit_at: NOW, last_issue_at: NOW, oldest_open_pr_at: NOW, newest_pr_at: NOW,
  recent: {}, latest_build: 'v1.0.0', latest_build_at: NOW, latest_build_prerelease: false, latest_build_sha: null,
  since_build: null, latest_build_downloads: 0, downloads_total: 0, urgency: 0, critical_issues: 0, urgent: [], icon_oid: null,
  head_oid: null, parity_oids: {},
  ...s,
});

const repo = (name: string, s: Partial<RepoStats> | null, extra: Partial<RepoEntry> = {}): RepoEntry =>
  ({ repo: `o/${name}`, stats: s && stats(s), fetched_at: NOW, ...extra });

const snapshot = (repos: RepoEntry[] = [
  repo('alpha', { urgency: 100, critical_issues: 1, urgent: [issue(1, 80, true), issue(2, 20, false)] }),
  repo('beta', { urgency: 300, urgent: [issue(3, 50, false)] }),
  repo('gamma', { urgency: 200 }),
]): Snapshot => ({
  repos, last_full_refresh_at: NOW, refreshing: false, next_refresh_at: NOW, poll_secs: 300,
  stale_after_secs: 900, rate_limit_remaining: 4000, error: null,
});

interface Harness {
  win: Window;
  doc: Document;
  calls: { cmd: string; args?: Record<string, unknown> }[];
  emit<T>(event: string, payload: T): void;
  rows(): string[];
  row(name: string): HTMLTableRowElement;
  view(): string;
}

let teardown: (() => Promise<void>) | null = null;
afterEach(async () => { await teardown?.(); teardown = null; });

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Answers a host command for one test; `undefined` falls back to the defaults below. */
type Host = (cmd: string, args?: Record<string, unknown>) => unknown;

/** A fresh document with the UI started in it. */
async function setup({ snap = snapshot(), storage = {} as Record<string, unknown>, meta = {} as Meta, snapReply = Promise.resolve(), host = (() => undefined) as Host } = {}): Promise<Harness> {
  const win = new Window({ url: 'http://localhost/index.html' });
  win.document.body.innerHTML = BODY;
  for (const [k, v] of Object.entries(storage)) win.localStorage.setItem(k, JSON.stringify(v));
  const globals = { window: win, document: win.document, localStorage: win.localStorage, location: win.location, navigator: win.navigator };
  const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });

  // Layout happy-dom doesn't do: rows stacked by DOM position, a tall table.
  (win.HTMLTableRowElement.prototype as unknown as HTMLTableRowElement).getBoundingClientRect = function (this: HTMLTableRowElement) {
    const i = [...(this.parentElement?.children ?? [])].indexOf(this);
    return { top: i * ROW_HEIGHT, bottom: (i + 1) * ROW_HEIGHT, height: ROW_HEIGHT, left: 0, right: 0, width: 0, x: 0, y: i * ROW_HEIGHT } as DOMRect;
  };
  const doc = win.document as unknown as Document;
  doc.getElementById('repos-view')!.getBoundingClientRect = () => ({ top: -1000, bottom: 10000 }) as DOMRect;

  const calls: Harness['calls'] = [];
  const listeners = new Map<string, (p: unknown) => void>();
  const api: Api = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>) {
      calls.push({ cmd, args });
      const answer = await host(cmd, args);
      if (answer !== undefined) return answer as T;
      if (cmd === 'get_snapshot') { await snapReply; return snap as T; }
      if (cmd === 'get_meta') return meta as T;
      return null as T;
    },
    listen: (ev, fn) => { listeners.set(ev, fn as (p: unknown) => void); },
    startResize: () => { calls.push({ cmd: 'startResize' }); },
  };
  const stop = start(api);
  await tick();

  teardown = async () => {
    stop();
    await win.happyDOM.close();
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(globalThis, k, d); else delete (globalThis as Record<string, unknown>)[k];
    }
  };

  const tbody = () => doc.getElementById('tbody')!;
  return {
    win, doc, calls,
    emit: (event, payload) => listeners.get(event)?.(payload),
    rows: () => [...tbody().querySelectorAll('tr')].map((r) => r.dataset.repo?.slice(2) ?? ''),
    row: (name) => tbody().querySelector<HTMLTableRowElement>(`tr[data-repo="o/${name}"]`)!,
    view: () => (['repos', 'prs', 'parity', 'people', 'mine'].find((v) => !doc.getElementById(`${v}-view`)!.hidden) ?? ''),
  };
}

const sortedHeader = (h: Harness) => h.doc.querySelector('thead tr.cols th.sorted')?.textContent ?? null;
const header = (h: Harness, label: string) =>
  [...h.doc.querySelectorAll<HTMLElement>('thead tr.cols th')].find((th) => th.textContent === label)!;
const stored = (h: Harness, k: string): unknown => JSON.parse(h.win.localStorage.getItem(k) ?? 'null');

function pointer(h: Harness, target: EventTarget, type: string, clientY: number): void {
  target.dispatchEvent(new h.win.PointerEvent(type, { bubbles: true, button: 0, clientY }) as unknown as Event);
}

/** Presses on `name`'s row and moves the pointer to `toY` in small steps; `drop` releases it. */
function dragRow(h: Harness, name: string, toY: number, { drop = true } = {}): void {
  const row = h.row(name);
  const y0 = row.getBoundingClientRect().top + ROW_HEIGHT / 2;
  pointer(h, row.cells[3]!, 'pointerdown', y0);
  const step = toY > y0 ? 4 : -4;
  for (let y = y0; step > 0 ? y < toY : y > toY; y += step) pointer(h, h.win as unknown as EventTarget, 'pointermove', y);
  pointer(h, h.win as unknown as EventTarget, 'pointermove', toY);
  if (drop) {
    pointer(h, h.win as unknown as EventTarget, 'pointerup', toY);
    row.click();
  }
}

// ───────────────────────────── table ─────────────────────────────

test('renders a row per repo, sorted by urgency by default', async () => {
  const h = await setup();
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha']);
  assert.equal(sortedHeader(h), 'Urgency');
  assert.equal(h.doc.querySelector('tfoot td')!.textContent, '3 repos');
  assert.equal(h.doc.getElementById('repo-count')!.textContent, '3');
  assert.ok(h.calls.some((c) => c.cmd === 'window_ready'));
});

test('clicking a header sorts by it, then flips it, and remembers', async () => {
  const h = await setup();
  header(h, 'Repo').click();
  assert.deepEqual(h.rows(), ['alpha', 'beta', 'gamma']);
  header(h, 'Repo').click();
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha']);
  assert.ok(h.doc.querySelector('th.sorted:not(.asc)'));
  assert.deepEqual(stored(h, 'sort'), { key: 'name', dir: 'desc' });
});

test('dragging a row reorders the table and switches it to manual order', async () => {
  const h = await setup();
  dragRow(h, 'beta', 2.5 * ROW_HEIGHT);
  assert.deepEqual(h.rows(), ['gamma', 'alpha', 'beta']);
  assert.equal(sortedHeader(h), null, 'no column is sorted');
  assert.deepEqual(stored(h, 'sort'), { key: 'manual' });
  assert.deepEqual(stored(h, 'order'), ['o/gamma', 'o/alpha', 'o/beta']);
  assert.equal(h.view(), 'repos', 'the click ending a drag does not open the repo');
  assert.ok(!h.doc.body.classList.contains('reordering'));
});

test('dragging upward and to the top works', async () => {
  const h = await setup();
  dragRow(h, 'alpha', 0);
  assert.deepEqual(h.rows(), ['alpha', 'beta', 'gamma']);
});

test('sorting after a drag goes back to the sorted view', async () => {
  const h = await setup();
  dragRow(h, 'beta', 2.5 * ROW_HEIGHT);
  header(h, 'Urgency').click();
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha']);
  assert.equal(sortedHeader(h), 'Urgency');
  assert.deepEqual(stored(h, 'order'), ['o/gamma', 'o/alpha', 'o/beta'], 'the manual order is kept');
});

test('a saved manual order is restored, with new repos last', async () => {
  const h = await setup({ storage: { sort: { key: 'manual' }, order: ['o/gamma', 'o/alpha'] } });
  assert.deepEqual(h.rows(), ['gamma', 'alpha', 'beta']);
  assert.equal(sortedHeader(h), null);
});

test('a poll arriving mid-drag waits for the drop', async () => {
  const h = await setup();
  dragRow(h, 'beta', 1.6 * ROW_HEIGHT, { drop: false });
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha']);
  h.emit('craft:snapshot', snapshot());
  assert.ok(h.row('beta').classList.contains('dragging'), 'the dragged row is still in hand');
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha']);
  pointer(h, h.win as unknown as EventTarget, 'pointerup', 1.6 * ROW_HEIGHT);
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha']);
  assert.ok(!h.doc.querySelector('tr.dragging'));
});

test('a cancelled drag restores the previous order', async () => {
  const h = await setup();
  dragRow(h, 'beta', 2.5 * ROW_HEIGHT, { drop: false });
  pointer(h, h.win as unknown as EventTarget, 'pointercancel', 0);
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha']);
  assert.equal(stored(h, 'order'), null);
});

test('the Type column names what each repo is, even before its first fetch', async () => {
  const h = await setup({ snap: snapshot([
    repo('lib', {}, { repo: 'storytold/lib', category: 'library' }),
    repo('new', null, { repo: 'storytold/new', category: 'ci', fetched_at: null }),
    repo('mine', {}, { repo: 'someone/mine', category: 'other' }),
  ]) });
  const i = COLUMNS.findIndex((c) => c.key === 'category');
  const type = (r: string) => h.doc.querySelector<HTMLTableRowElement>(`tr[data-repo="${r}"]`)!.cells[i]!.textContent;
  assert.equal(type('storytold/lib'), 'Library');
  assert.equal(type('storytold/new'), 'CI');
  assert.equal(type('someone/mine'), '—');
});

test('third-party repos are tagged 3P in the table', async () => {
  const h = await setup({ snap: snapshot([
    repo('ours', { urgency: 10, urgent: [issue(1, 10, false)] }, { repo: 'storytold/ours' }),
    repo('theirs', { urgency: 20, urgent: [issue(2, 20, false)] }, { repo: 'tangency-labs/theirs' }),
  ]) });
  const tag = (repo: string) => h.doc.querySelector(`tr[data-repo="${repo}"] .third-party`);
  assert.equal(tag('storytold/ours'), null);
  assert.equal(tag('tangency-labs/theirs')?.textContent, '3P');
  assert.equal(tag('tangency-labs/theirs')?.getAttribute('title'), 'Third-party app (tangency-labs)');
});

test('clicking a row, or barely moving it, opens its repo on the PR tab', async () => {
  const h = await setup();
  const row = h.row('alpha');
  const y = row.getBoundingClientRect().top + 5;
  pointer(h, row, 'pointerdown', y);
  pointer(h, h.win as unknown as EventTarget, 'pointermove', y + 3);
  pointer(h, h.win as unknown as EventTarget, 'pointerup', y + 3);
  row.click();
  assert.equal(h.view(), 'prs');
  assert.match(h.doc.getElementById('crumbs')!.textContent!, /alpha/);
  assert.equal(stored(h, 'order'), null, 'a click is not a reorder');
});

test('links are anchors the keyboard can reach, and opening one leaves the window where it is', async () => {
  const h = await setup();
  const link = h.row('gamma').querySelector<HTMLAnchorElement>('.repo .link')!;
  assert.equal(link.tagName, 'A');
  assert.equal(link.getAttribute('href'), 'https://github.com/o/gamma');
  const click = new h.win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event;
  link.dispatchEvent(click);
  assert.ok(click.defaultPrevented, 'the host opens the URL, not the webview');
  const middle = new h.win.MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }) as unknown as Event;
  link.dispatchEvent(middle);
  assert.ok(middle.defaultPrevented, 'a middle click opens no second window');
  const menu = new h.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }) as unknown as Event;
  link.dispatchEvent(menu);
  assert.ok(menu.defaultPrevented, 'a right click shows no menu whose Open Link would load the page in the window');
  const enter = new h.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }) as unknown as Event;
  link.dispatchEvent(enter);
  assert.ok(!enter.defaultPrevented, 'Enter keeps the link’s own activation');
  assert.equal(h.view(), 'repos');
  assert.deepEqual(h.calls.filter((c) => c.cmd === 'open_url').map((c) => c.args?.url),
    ['https://github.com/o/gamma', 'https://github.com/o/gamma'], 'the click and the middle click both open it through the host');
});

test('links whose text is a count are named for their repo and destination', async () => {
  const h = await setup();
  const at = (key: string) => h.row('gamma').cells[COLUMNS.findIndex((c) => c.key === key)]!.querySelector('.link')!;
  assert.equal(at('open_prs').textContent, '1');
  assert.equal(at('open_prs').getAttribute('aria-label'), '1 open pull requests in o/gamma');
  assert.equal(at('open_issues').getAttribute('aria-label'), '2 open issues in o/gamma');
});

test('links in a row open on GitHub without dragging or switching views', async () => {
  const h = await setup();
  const link = h.row('gamma').querySelector<HTMLElement>('.repo .link')!;
  pointer(h, link, 'pointerdown', 25);
  pointer(h, h.win as unknown as EventTarget, 'pointermove', 60);
  link.click();
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha']);
  assert.equal(h.view(), 'repos');
  assert.deepEqual(h.calls.filter((c) => c.cmd === 'open_url').map((c) => c.args?.url), ['https://github.com/o/gamma']);
});

type ParityReport = NonNullable<RepoEntry['parity']>;
type ParityGap = ParityReport['gaps'][number];
const noValue = { state: 'absent', why: 'Not read yet' } as const;

/** The parts of a parity report beyond the headline numbers, empty. */
const parityParts = () => ({
  breadth_links: [] as string[], reviewed: null, dims: [], heat: [], dims_total: noValue, top_drag: noValue, areas: [],
  areas_total: noValue, area_alts: [], area_weight_sum: null, area_weights_why: null, gaps: [], checklists: [], docs: [],
  gap_totals: { beta: null, partial: null, alpha: 0, alpha_none: false, stated: noValue, ids_stable: false, form: '', beta_unknown: true },
});

const okFigure = (pct: number, label: string, line = 12): ParityReport['breadth'] => ({
  state: 'ok', pct, low: null, high: null, label, text: `~${pct}%`, kind: 'estimated', basis: 'estimated', path: 'ROADMAP.md', line, from: null,
});

/** A parity report read at commit c1, with Breadth 80% and Ready 55%. */
const report = (p: Partial<ParityReport> = {}): ParityReport => ({
  version: 2, commit: 'c1', roadmap_oid: 'r1', parity_doc: true, na: null, last_reviewed: '2026-10-10',
  breadth: okFigure(80, 'Feature breadth'), ready: okFigure(55, 'Ready for real work', 13), breadth_alts: [], menu_breadth: noValue,
  menu_hint: null, mainstream: noValue, essentials: noValue, to_alpha: noValue, to_beta: noValue, to_full: noValue, stage: noValue,
  files: [], notes: [], ...parityParts(), ...p,
});

const parityGap = (id: string, g: Partial<ParityGap> = {}): ParityGap => ({
  key: id, id, rank: 0, group: null, title: `Gap ${id}`, alpha: 'no', beta: 'no', blocks_src: null, scope_note: null, priority: null,
  kinds: [], hours: noValue, counted_in: null, doc: null, workstream: null, src: { path: 'docs/gaps.md', line: 4 }, detail_src: null,
  detail: null, closed: false, paired_with: [], issues: [], ...g,
});

test('the parity columns show Breadth and Ready, explain dashes, sort, and open the parity document', async () => {
  type Parity = NonNullable<RepoEntry['parity']>;
  type Figure = Parity['breadth'];
  const figure = (pct: number, label: string): Figure => ({
    state: 'ok', pct, low: null, high: null, label, text: `~${pct}%`, kind: 'estimated', basis: 'estimated', path: 'ROADMAP.md', line: 12, from: null,
  });
  const absent = (why: string): Figure => ({ state: 'absent', why });
  const unread = { state: 'absent', why: 'Not read yet' } as const;
  const parity = (p: Partial<Parity>): Parity => ({
    version: 1, commit: 'abc123', roadmap_oid: 'r1', parity_doc: true, na: null, last_reviewed: '2026-10-10',
    breadth: figure(80, 'Feature breadth'), ready: figure(50, 'Ready for real work'), breadth_alts: [], menu_breadth: unread,
    menu_hint: null, mainstream: unread, essentials: unread, to_alpha: unread, to_beta: unread, to_full: unread,
    stage: unread, files: [], notes: [], ...parityParts(), ...p,
  });
  const none = 'No ROADMAP.md or docs/target-app-parity.md at HEAD';
  const h = await setup({ snap: snapshot([
    repo('alpha', { urgency: 100 }, { parity: parity({ ready: figure(61, 'Ready for real work') }) }),
    repo('beta', { urgency: 300 }, { parity: parity({ roadmap_oid: null, parity_doc: false, na: none, breadth: absent(none), ready: absent(none) }) }),
    repo('gamma', { urgency: 200 }, { parity: parity({
      parity_doc: false, breadth: { state: 'unreadable', why: 'No percentage in the Value cell of Feature breadth', raw: 'most', path: 'ROADMAP.md', line: 9 },
    }) }),
    repo('delta', null, { fetched_at: null }),
    repo('gone', null, { inaccessible: true }),
  ]) });
  const col = (label: string) => [...h.doc.querySelectorAll('thead tr.cols th')].findIndex((th) => th.textContent === label);
  const breadth = col('Breadth');
  const ready = col('Ready');
  assert.equal(ready, breadth + 1);
  const groups = [...h.doc.querySelectorAll('thead tr.groups th')].map((th) => th.textContent);
  assert.ok(groups.includes('Parity'));
  const cell = (name: string, i: number) => h.row(name).cells[i]!;
  assert.equal(cell('alpha', breadth).textContent, '80%');
  assert.equal(cell('alpha', ready).textContent, '61%');
  assert.match(cell('alpha', ready).querySelector<HTMLElement>('.parity')!.title, /^Ready for real work: ~61%\nEstimated · estimated\nROADMAP\.md last reviewed 2026-10-10\n/);
  // A repo without the documents shows a plain dash, and its tooltip gives the reason.
  assert.equal(cell('beta', ready).textContent, '—');
  assert.equal(cell('beta', ready).querySelector<HTMLElement>('.parity')!.title, none);
  assert.ok(cell('beta', ready).querySelector('.parity .muted'));
  assert.equal(cell('beta', ready).querySelector('.link'), null);
  // A row that did not parse shows a dash with an amber dot and links to its line.
  assert.ok(cell('gamma', breadth).querySelector('.warn-dot'));
  assert.match(cell('gamma', breadth).querySelector<HTMLElement>('.parity')!.title, /ROADMAP\.md line 9: most/);
  // A repo not read yet shows a dash, and an inaccessible repo shows nothing.
  assert.equal(cell('delta', ready).textContent, '—');
  assert.equal(cell('delta', ready).querySelector<HTMLElement>('.muted')!.title, 'Not read yet');
  assert.equal(cell('gone', ready).textContent, '');
  // Percentages have no total in the footer.
  assert.equal(h.doc.querySelector('tfoot tr')!.querySelectorAll('td')[ready]!.textContent, '');

  header(h, 'Ready').click();
  assert.deepEqual(h.rows(), ['alpha', 'gamma', 'beta', 'delta', 'gone'], 'highest first, missing numbers last');
  cell('alpha', breadth).querySelector<HTMLElement>('.link')!.click();
  cell('gamma', breadth).querySelector<HTMLElement>('.link')!.click();
  assert.deepEqual(h.calls.filter((c) => c.cmd === 'open_url').map((c) => c.args?.url), [
    'https://github.com/o/alpha/blob/abc123/docs/target-app-parity.md',
    'https://github.com/o/gamma/blob/abc123/ROADMAP.md?plain=1#L9',
  ]);
  assert.equal(h.view(), 'repos', 'a click on the number does not open the urgent view');
});

// ───────────────────────────── parity tab ─────────────────────────────

/** Two apps with parity documents (alpha, gamma), one without (beta), and one not accessible (gone). */
function paritySnapshot(): Snapshot {
  const daysAgo = (n: number) => new Date(Date.now() - n * 86400e3).toISOString().slice(0, 10);
  const hours = (lo: number, hi: number) => ({ state: 'ok' as const, v: { lo, hi, approx: false, basis: null, note: null, raw: `${lo}–${hi} h`, counted_in: null }, src: { path: 'docs/gaps.md', line: 6 } });
  const alpha = report({
    reviewed: daysAgo(30),
    stage: { state: 'ok', v: { name: 'alpha', steps: [] }, src: { path: 'ROADMAP.md', line: 3 } },
    heat: [{ column: 'features', value: 70, text: '70%', rows: ['Features: 70%'], src: { path: 'ROADMAP.md', line: 20 } }],
    files: [
      { path: 'ROADMAP.md', oid: 'r1', reviewed: daysAgo(30), updated: daysAgo(30), generated: null, target: 'Some App 7', date_lines: 1, line: 2, why: null, commit_date: '2026-10-17T09:00:00Z', commit: 'c1' },
      { path: 'docs/gaps.md', oid: 'g1', reviewed: daysAgo(2), updated: null, generated: null, target: null, date_lines: 1, line: 2, why: null, commit_date: null, commit: null },
    ],
    gaps: [
      parityGap('G1', { rank: 1, beta: 'yes', title: 'Color management', hours: hours(40, 80), kinds: ['feature'], detail_src: { path: 'docs/gaps.md', line: 30 } }),
      parityGap('G2', { rank: 2, alpha: 'yes', title: 'Crash on save', kinds: ['stability'] }),
      parityGap('G3', { group: 'Later', title: 'Plugin store' }),
    ],
    gap_totals: { beta: { count: 1, lo: 40, hi: 80, unknown: 0 }, partial: null, alpha: 1, alpha_none: false, stated: noValue, ids_stable: true, form: 'table', beta_unknown: false },
    areas: [{
      name: 'Text', full_name: 'Text and type', key: 'text', weight: 2, weight_src: null, breadth: noValue,
      ready: { state: 'ok', v: { kind: 'pct', value: 40, approx: false, low: null, high: null, basis: 'estimated', raw: '40%', note: null, computed: false }, src: { path: 'ROADMAP.md', line: 40 } },
      ready_from: null, hours: noValue, missing: [{ text: 'vertical text', hover: null }], more: 0, chips_from: 'marker',
      raw_gaps: 'Missing: vertical text', gaps_header: 'Gaps', unweighted: false, dup_lines: [], conflict: null, kind: '', doc: null,
      counts: null, src: { path: 'ROADMAP.md', line: 40 }, shortfall: 3,
    }],
    notes: [{ level: 'warn', text: 'two date lines', src: { path: 'ROADMAP.md', line: 2 } }],
  });
  const gamma = report({
    ready: okFigure(70, 'Ready for real work'),
    reviewed: daysAgo(1),
    gaps: [parityGap('H1', { rank: 1, beta: 'yes', title: 'Tables', kinds: ['feature'], hours: hours(10, 20) })],
    gap_totals: { beta: { count: 1, lo: 10, hi: 20, unknown: 0 }, partial: null, alpha: 0, alpha_none: true, stated: noValue, ids_stable: true, form: 'table', beta_unknown: false },
  });
  const none = 'No ROADMAP.md or docs/target-app-parity.md at HEAD';
  return {
    ...snapshot([
      repo('alpha', {}, { parity: alpha }),
      repo('beta', {}, { parity: report({ na: none, roadmap_oid: null, parity_doc: false, breadth: { state: 'absent', why: none }, ready: { state: 'absent', why: none } }) }),
      repo('gamma', {}, { parity: gamma }),
      repo('gone', null, { inaccessible: true }),
    ]),
    parity_warn_days: 14,
  };
}

const parityRows = (h: Harness) => [...h.doc.querySelectorAll<HTMLElement>('#parity-rows tr')].map((r) => r.dataset.repo?.slice(2));
const parityCell = (h: Harness, name: string, label: string) => {
  const i = [...h.doc.querySelectorAll('#parity-table thead tr.cols th')].findIndex((th) => th.textContent === label);
  return h.doc.querySelector<HTMLTableRowElement>(`#parity-rows tr[data-repo="o/${name}"]`)!.cells[i]!;
};
const press = (h: Harness, key: string, mod = false) =>
  h.doc.dispatchEvent(new h.win.KeyboardEvent('keydown', { key, metaKey: mod, bubbles: true }) as unknown as Event);

test('the Parity tab lists each app’s numbers, opens with ⌘3, sorts, and remembers', async () => {
  const h = await setup({ snap: paritySnapshot() });
  assert.equal(h.doc.getElementById('parity-count')!.textContent, '3', 'G1, G2 and H1 block alpha or beta');
  press(h, '3', true);
  assert.equal(h.doc.getElementById('parity-view')!.hidden, false);
  assert.equal(h.doc.getElementById('repos-view')!.hidden, true);
  assert.equal(stored(h, 'view'), 'parity');
  assert.deepEqual(parityRows(h), ['gamma', 'alpha', 'gone'], 'by Ready, highest first; apps without numbers last; beta has no parity documents');
  assert.equal(parityCell(h, 'alpha', 'Ready').textContent, '55%');
  assert.ok(parityCell(h, 'alpha', 'Ready').querySelector('.ready-bar .tick'), 'the tick marks Breadth');
  assert.equal(parityCell(h, 'alpha', 'Breadth').textContent, '80%');
  assert.equal(parityCell(h, 'alpha', 'Stage').textContent, 'alpha');
  assert.equal(parityCell(h, 'alpha', 'Beta gaps').textContent, '1 · 40–80 h');
  assert.equal(parityCell(h, 'alpha', 'Features').textContent, '70%');
  assert.equal(parityCell(h, 'alpha', 'Reviewed').textContent, '30d');
  assert.ok(parityCell(h, 'alpha', 'Reviewed').querySelector('.old'), 'older than parity_warn_days');
  assert.ok(!parityCell(h, 'gamma', 'Reviewed').querySelector('.old'));
  assert.match(parityCell(h, 'alpha', 'Changed').querySelector<HTMLElement>('span')!.title, /^Last commit to a parity document: /);
  assert.equal(parityCell(h, 'gone', 'Ready').textContent, '—');
  assert.equal(h.doc.querySelector('#parity-table tfoot td')!.textContent, '2 of 3 apps', 'beta is not counted');

  const header = [...h.doc.querySelectorAll<HTMLElement>('#parity-table thead tr.cols th')].find((th) => th.textContent === 'App')!;
  header.click();
  assert.deepEqual(parityRows(h), ['alpha', 'gamma', 'gone']);
  assert.deepEqual(stored(h, 'paritySort'), { key: 'app', dir: 'asc' });
  parityCell(h, 'alpha', 'Breadth').querySelector<HTMLElement>('.link')!.click();
  assert.equal(h.calls.at(-1)?.args?.url, 'https://github.com/o/alpha/blob/c1/ROADMAP.md?plain=1#L12');
  assert.equal(h.doc.getElementById('parity-detail')!.hidden, true, 'a click on a number does not open the detail pane');

  // The audience dropdown survives a snapshot.
  const picker = h.doc.querySelector<HTMLSelectElement>('#parity-table .window-picker')!;
  h.emit('craft:snapshot', paritySnapshot());
  assert.equal(h.doc.querySelector('#parity-table .window-picker'), picker);
});

test('a click on an app opens its detail pane; the arrows move it and Esc closes it before hiding the window', async () => {
  const h = await setup({ snap: paritySnapshot(), storage: { view: 'parity', paritySort: { key: 'app', dir: 'asc' } } });
  const pane = h.doc.getElementById('parity-detail')!;
  assert.equal(pane.hidden, true);
  h.doc.querySelector<HTMLElement>('#parity-rows tr[data-repo="o/alpha"]')!.click();
  assert.equal(pane.hidden, false);
  assert.equal(pane.querySelector('h2')!.textContent, 'alpha');
  assert.match(pane.querySelector('.detail-head')!.textContent ?? '', /vs Some App 7/);
  const numbers = [...pane.querySelectorAll('.number')].map((n) => n.textContent);
  assert.ok(numbers.includes('Breadth80%Estimated'), numbers.join(' | '));
  const gapTitles = () => [...pane.querySelectorAll<HTMLTableRowElement>('.detail-table.gaps tbody tr')].map((r) => r.cells[2]!.textContent);
  assert.deepEqual(gapTitles(), ['Color management', 'Crash on save', 'Plugin store']);
  assert.match(pane.querySelector('.gap-totals')!.textContent ?? '', /Σ beta gaps 40–80 h \(1\)/);
  assert.match(pane.querySelector('.notes')!.textContent ?? '', /two date lines/);
  const title = [...pane.querySelectorAll<HTMLElement>('.detail-table.gaps .link')].find((l) => l.textContent === 'Color management')!;
  title.click();
  assert.equal(h.calls.at(-1)?.args?.url, 'https://github.com/o/alpha/blob/c1/docs/gaps.md?plain=1#L30', 'the gap’s own heading');

  const beta = h.doc.querySelector<HTMLInputElement>('#detail-beta')!;
  beta.checked = true;
  beta.dispatchEvent(new h.win.Event('change') as unknown as Event);
  assert.deepEqual(gapTitles(), ['Color management']);

  press(h, 'ArrowDown');
  assert.equal(pane.querySelector('h2')!.textContent, 'gamma');
  press(h, 'ArrowUp');
  press(h, 'ArrowUp');
  assert.equal(pane.querySelector('h2')!.textContent, 'alpha', 'the first row stays selected');

  press(h, 'Escape');
  assert.equal(pane.hidden, true);
  assert.ok(!h.calls.some((c) => c.cmd === 'hide_window'), 'Esc closed the pane only');
  press(h, 'Enter');
  assert.equal(pane.hidden, false, 'Enter opens the selected app');
  press(h, 'Escape');
  press(h, 'Escape');
  assert.ok(h.calls.some((c) => c.cmd === 'hide_window'));
});

test('the Apps table leaves out repos with no parity documents, and says so when that is every repo', async () => {
  const h = await setup({ snap: paritySnapshot(), storage: { view: 'parity', paritySort: { key: 'app', dir: 'asc' } } });
  h.doc.querySelector<HTMLElement>('#parity-rows tr[data-repo="o/gamma"]')!.click();
  press(h, 'ArrowDown');
  assert.equal(h.doc.getElementById('parity-detail')!.querySelector('h2')!.textContent, 'gone', 'the arrows skip beta');

  const none = 'No ROADMAP.md or docs/target-app-parity.md at HEAD';
  const lib = report({ na: none, roadmap_oid: null, parity_doc: false, breadth: { state: 'absent', why: none }, ready: { state: 'absent', why: none } });
  h.emit('craft:snapshot', { ...snapshot([repo('lib', {}, { parity: lib })]), parity_warn_days: 14 });
  assert.deepEqual(parityRows(h), [undefined]);
  assert.equal(h.doc.querySelector('#parity-rows td.empty')!.textContent, 'No app repository has parity documents.');
  assert.equal(h.doc.querySelector('#parity-table tfoot td')!.textContent, '0 of 0 apps');
});

/** paritySnapshot plus library, assets, CI and tooling repos, and one added by hand, each with alpha's parity documents. */
function nonAppSnapshot(): Snapshot {
  const snap = paritySnapshot();
  const alpha = snap.repos.find((e) => e.repo === 'o/alpha')!.parity;
  snap.repos.push(
    repo('kit', {}, { category: 'library', parity: alpha }),
    repo('fonts', {}, { category: 'assets', parity: alpha }),
    repo('actions', {}, { category: 'ci', parity: alpha }),
    repo('skills', {}, { category: 'tooling', parity: alpha }),
    repo('added', {}, { category: 'other', parity: alpha }),
  );
  return snap;
}

test('the Apps table leaves out library, assets, CI and tooling repos even when they have parity documents', async () => {
  const snap = nonAppSnapshot();
  const h = await setup({ snap, storage: { view: 'parity', paritySort: { key: 'app', dir: 'asc' } } });
  assert.deepEqual(parityRows(h), ['added', 'alpha', 'gamma', 'gone'], 'a repo added by hand keeps its row');
  assert.equal(h.doc.querySelector('#parity-table tfoot td')!.textContent, '3 of 4 apps');
  assert.match(h.doc.querySelector('#parity-table tfoot')!.textContent!, /\(n=2\)/, 'the means count alpha and added only');
  h.doc.querySelector<HTMLElement>('#parity-rows tr[data-repo="o/gamma"]')!.click();
  press(h, 'ArrowDown');
  assert.equal(h.doc.getElementById('parity-detail')!.querySelector('h2')!.textContent, 'gone', 'the arrows skip the library');
  assert.equal(h.doc.getElementById('parity-count')!.textContent, '5', 'G1, G2 and H1, and added’s G1 and G2');
});

test('All gaps leaves out the gaps of library, assets, CI and tooling repos', async () => {
  const gaps = await setup({ snap: nonAppSnapshot(), storage: { view: 'parity', parityView: 'gaps' } });
  assert.equal(gaps.doc.querySelectorAll('#gaps-table tbody tr').length, 7, 'alpha’s and added’s three gaps and gamma’s one');
  const options = [...gaps.doc.querySelectorAll<HTMLOptionElement>('#gap-repo option')].map((o) => o.value);
  assert.deepEqual(options, ['', 'o/alpha', 'o/gamma', 'o/added']);
});

test('the detail pane keeps an expanded section through a snapshot, and explains apps without numbers', async () => {
  const h = await setup({ snap: paritySnapshot(), storage: { view: 'parity' } });
  h.doc.querySelector<HTMLElement>('#parity-rows tr[data-repo="o/alpha"]')!.click();
  const pane = h.doc.getElementById('parity-detail')!;
  const area = () => pane.querySelector<HTMLDetailsElement>('details[data-key="area/text"]')!;
  assert.equal(area().querySelector('.chip')!.textContent, 'vertical text');
  area().setAttribute('open', '');
  h.emit('craft:snapshot', paritySnapshot());
  assert.ok(area().hasAttribute('open'), 'a new snapshot draws the pane again with the section open');

  h.doc.querySelector<HTMLElement>('#parity-rows tr[data-repo="o/gone"]')!.click();
  assert.equal(pane.querySelector('p.muted')!.textContent, 'Not accessible (private, or not found).');
});

test('the Apps cells and the detail pane title each number with where it was read', async () => {
  type ParityDim = ParityReport['dims'][number];
  const hrs = (lo: number, hi: number) => ({ lo, hi, approx: false, basis: null, note: null, raw: `${lo}–${hi} h`, counted_in: null });
  const src = (line: number) => ({ path: 'ROADMAP.md', line });
  const pct = (value: number) => ({
    state: 'ok' as const, v: { kind: 'pct' as const, value, approx: false, low: null, high: null, basis: 'estimated' as const, raw: `${value}%`, note: null, computed: false }, src: src(30),
  });
  const dim = (name: string, d: Partial<ParityDim> = {}): ParityDim => ({
    name, group: 'features', weight: 2, weight_src: null, ready: pct(50), breadth: noValue, hours: noValue, kind: '', doc: null,
    counted: null, child: false, fills: 'ready', only_in: null, src: src(20), shortfall: null, ...d,
  });
  const alpha = report({
    stage: {
      state: 'ok', v: { name: 'alpha', steps: [{ stage: 'beta', points: 12, hours: hrs(40, 60), text: '' }, { stage: 'full', points: null, hours: null, text: '' }] },
      src: src(3), from: 'Stage row',
    },
    files: [
      { path: 'ROADMAP.md', oid: 'r1', reviewed: '2026-10-01', updated: '2026-10-02', generated: null, target: null, date_lines: 2, line: 2, why: null, commit_date: null, commit: null },
      { path: 'docs/gaps.md', oid: 'g1', reviewed: null, updated: null, generated: null, target: null, date_lines: 0, line: null, why: 'No date line', commit_date: null, commit: null },
    ],
    dims: [dim('Text', { shortfall: 4, only_in: 'w' }), dim('Vertical text', { child: true })],
    areas: [{
      name: 'Text', full_name: 'Text and type', key: 'text', weight: null, weight_src: null, breadth: noValue, ready: pct(40), ready_from: null,
      hours: { state: 'ok', v: hrs(10, 20), src: src(40) }, missing: [], more: 0, chips_from: 'none', raw_gaps: '', gaps_header: null,
      unweighted: false, dup_lines: [], conflict: null, kind: '', doc: null, counts: null, src: src(40), shortfall: null,
    }],
    area_weights_why: 'No Weight column',
    checklists: [{
      kind: 'tiered', path: 'parity/features.toml', overall: 50, more: 2,
      tiers: [{ name: 'P0', done: 5, ahead: 1, partial: 2, missing: 3, excluded: 0, not_measured: 0, unrecognized: 4, pct: 50 }],
      rows: [{ status: 'missing', group: 'P0', text: 'Row', notes: '', line: 4 }],
    }],
    gaps: [parityGap('G1', { rank: 1 })],
    gap_totals: {
      beta: null, partial: { count: 2, lo: 0, hi: 30, unknown: 1 }, alpha: 0, alpha_none: true, stated: { state: 'ok', v: hrs(100, 200), src: src(5) },
      ids_stable: true, form: 'table', beta_unknown: false,
    },
    to_beta: { state: 'ok', v: hrs(300, 400), src: src(6) },
  });
  const h = await setup({ snap: snapshot([
    repo('alpha', {}, { parity: alpha }),
    repo('delta', null, { fetched_at: null }),
    repo('gone', null, { inaccessible: true }),
  ]), storage: { view: 'parity' } });
  const appTitle = (name: string) => parityCell(h, name, 'App').querySelector<HTMLElement>('.repo')!.title;
  assert.deepEqual(['alpha', 'delta', 'gone'].map(appTitle), ['Read at c1', 'Not read yet', 'Not accessible']);
  assert.equal(parityCell(h, 'alpha', 'Stage').querySelector<HTMLElement>('.stage')!.title, 'next: beta, 12 points, 40–60 h\nnext: full\nFrom Stage row');
  const betaGaps = parityCell(h, 'alpha', 'Beta gaps');
  assert.equal(betaGaps.textContent, '0');
  assert.equal(betaGaps.querySelector<HTMLElement>('span')!.title, 'Open gaps that block beta\n+ part of 2 gaps (up to 30 h, 1 unestimated)');

  h.doc.querySelector<HTMLElement>('#parity-rows tr[data-repo="o/alpha"]')!.click();
  const pane = h.doc.getElementById('parity-detail')!;
  const chips = [...pane.querySelectorAll<HTMLElement>('.fresh-chip')];
  assert.deepEqual(chips.map((c) => c.textContent), ['ROADMAP.md reviewed 2026-10-01 · updated 2026-10-02', 'gaps.md No date line']);
  assert.deepEqual(chips.map((c) => c.title), ['ROADMAP.md\n2 date lines\nLast commit not read', 'docs/gaps.md\nLast commit not read']);
  const dimRows = [...pane.querySelector('table.detail-table')!.querySelectorAll<HTMLTableRowElement>('tbody tr')];
  assert.deepEqual(dimRows.map((r) => r.cells[0]!.title), ['Text\nOnly in the weight table', 'Vertical text\nPart of the row above; left out of the sums']);
  assert.ok([...pane.querySelectorAll('h4')].some((x) => x.textContent === 'Areas (sorted by hours: No Weight column)'));
  assert.equal(pane.querySelector<HTMLElement>('.tier')!.title, '5 done, 1 ahead, 2 partial, 3 missing, 0 out of scope, 4 unrecognized');
  assert.equal(pane.querySelector('details[data-key="rows/parity/features.toml"] summary')!.textContent, 'Partial and missing rows (1, +2 more)');
  assert.equal(pane.querySelector('.gap-totals')!.textContent,
    'No beta gaps + part of 2 gaps (up to 30 h, 1 unestimated); docs/gaps.md says 100–200 h; ROADMAP says 300–400 h to beta');
});

test('All gaps lists every app’s open gaps by blocking band, filters them, and sorts by a column', async () => {
  const h = await setup({ snap: paritySnapshot(), storage: { view: 'parity' } });
  h.doc.querySelector<HTMLElement>('#parity-view .seg[data-pview="gaps"]')!.click();
  assert.equal(stored(h, 'parityView'), 'gaps');
  const ids = () => [...h.doc.querySelectorAll('#gaps-table tbody tr')].map((r) => r.querySelectorAll('td')[2]!.textContent);
  assert.deepEqual(ids(), ['G2', 'G1', 'H1', 'G3'], 'the alpha blocker, the beta blockers by rank, then the rest');
  assert.match(h.doc.getElementById('kind-sums')!.textContent ?? '', /^4 gaps · 50–100 h \+ 2 unestimated/);
  const row = (id: string) => [...h.doc.querySelectorAll<HTMLTableRowElement>('#gaps-table tbody tr')].find((r) => r.cells[2]!.textContent === id)!;
  assert.equal(row('G2').cells[4]!.textContent, 'A');
  assert.equal(row('G1').cells[8]!.textContent, '2d', 'the age of docs/gaps.md’s review');

  const chip = [...h.doc.querySelectorAll<HTMLElement>('.kind-chip')].find((c) => c.textContent?.startsWith('feature:'))!;
  chip.click();
  assert.deepEqual(ids(), ['G1', 'H1']);
  assert.equal(stored(h, 'gapFilter') && (stored(h, 'gapFilter') as { kind: string }).kind, 'feature');
  const text = h.doc.querySelector<HTMLInputElement>('#gap-text')!;
  text.value = 'table';
  text.dispatchEvent(new h.win.Event('input') as unknown as Event);
  assert.deepEqual(ids(), ['H1']);
  assert.equal(h.doc.querySelector('#gap-text'), text, 'the filter keeps its box while typing');
  text.value = '';
  text.dispatchEvent(new h.win.Event('input') as unknown as Event);

  const hoursHeader = [...h.doc.querySelectorAll<HTMLElement>('#gaps-table thead th')].find((th) => th.textContent === 'Hours')!;
  hoursHeader.click();
  assert.deepEqual(ids(), ['G1', 'H1'], 'most hours first');
  assert.equal(h.doc.getElementById('parity-detail')!.hidden, true, 'All gaps has no detail pane');
  press(h, 'Escape');
  assert.ok(h.calls.some((c) => c.cmd === 'hide_window'), 'Esc in All gaps hides the window');
});

test('All gaps drops a saved app filter for a repo no longer configured', async () => {
  const h = await setup({ snap: paritySnapshot(), storage: { view: 'parity', parityView: 'gaps', gapFilter: { repo: 'o/removed' } } });
  assert.equal(h.doc.querySelectorAll('#gaps-table tbody tr').length, 4);
  assert.equal(h.doc.querySelector<HTMLSelectElement>('#gap-repo')!.value, '');
  assert.equal((stored(h, 'gapFilter') as { repo: string }).repo, '');
});

test('All gaps keeps a saved app filter while a kind toggle hides that app', async () => {
  const snap = paritySnapshot();
  snap.repos.find((e) => e.repo === 'o/gamma')!.category = 'app';
  const h = await setup({ snap, storage: { view: 'parity', parityView: 'gaps', hiddenKinds: ['app'], gapFilter: { repo: 'o/gamma' } } });
  assert.equal((stored(h, 'gapFilter') as { repo: string }).repo, 'o/gamma');
  assert.equal(h.doc.querySelector<HTMLSelectElement>('#gap-repo')!.value, 'o/gamma', 'the dropdown still names the hidden app');
});

test('the Fetched column shows each repo’s data age and sorts by it, freshest first ascending', async () => {
  const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  const h = await setup({ snap: snapshot([
    repo('alpha', {}, { fetched_at: ago(56 * 60) }),
    repo('beta', {}, { fetched_at: ago(55 * 60) }),
    repo('gamma', null, { fetched_at: null }),
    repo('delta', null, { fetched_at: ago(2 * 3600), error: 'boom' }),
  ]) });
  const fetched = (name: string) => h.row(name).cells[1]!.textContent;
  assert.equal(h.doc.querySelectorAll('thead tr.cols th')[1]!.textContent, 'Fetched');
  assert.equal(fetched('beta'), '55m');
  assert.equal(fetched('delta'), '2h', 'a failed poll still shows when the data was fetched');
  assert.equal(fetched('gamma'), '—');
  header(h, 'Fetched').click();
  assert.deepEqual(h.rows(), ['delta', 'alpha', 'beta', 'gamma'], 'oldest data first, never-fetched last');
  header(h, 'Fetched').click();
  assert.deepEqual(h.rows(), ['beta', 'alpha', 'delta', 'gamma']);
});

test('the Build DL Rate column sits left of Build DLs and sorts across units', async () => {
  const fetched = '2026-10-08T12:00:00Z';
  const dayAgo = '2026-10-07T12:00:00Z';
  const out = (latest_build_downloads: number): Partial<RepoStats> => ({ latest_build_downloads, latest_build_at: dayAgo });
  const h = await setup({ snap: snapshot([
    repo('alpha', out(8640), { fetched_at: fetched }),
    repo('beta', out(172800), { fetched_at: fetched }),
    repo('gamma', { latest_build: null, latest_build_at: null }, { fetched_at: fetched }),
    repo('delta', out(0), { fetched_at: fetched }),
    repo('pending', null, { fetched_at: null }),
  ]) });
  const i = COLUMNS.findIndex((c) => c.key === 'latest_build_rate');
  const heads = [...h.doc.querySelectorAll('thead tr.cols th')].map((th) => th.textContent);
  assert.equal(heads[i], 'Build DL Rate');
  assert.equal(heads[i + 1], 'Build DLs');
  const rate = (name: string) => h.row(name).cells[i]!;
  assert.equal(rate('alpha').textContent, '6.0/m');
  assert.equal(rate('beta').textContent, '2.0/s');
  assert.equal(rate('gamma').textContent, '—');
  assert.equal(rate('delta').textContent, '0.0/d');
  assert.ok(rate('delta').querySelector('.zero'));
  assert.equal(rate('pending').textContent, '—');
  assert.equal(rate('alpha').querySelector('span')!.title, '8,640 downloads of v1.0.0, out 1d when counted');
  assert.equal(h.doc.querySelector('tfoot tr')!.children[i]!.textContent, '', 'no total');
  header(h, 'Build DL Rate').click();
  assert.deepEqual(h.rows(), ['beta', 'alpha', 'delta', 'gamma', 'pending']);
  header(h, 'Build DL Rate').click();
  assert.deepEqual(h.rows(), ['delta', 'alpha', 'beta', 'gamma', 'pending']);
});

test('a check that found nothing changed shows in the Fetched tooltip and keeps the row fresh', async () => {
  const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  const h = await setup({ snap: { ...snapshot([
    repo('alpha', {}, { fetched_at: ago(90 * 60), checked_at: ago(5 * 60) }),
    repo('beta', {}, { fetched_at: ago(90 * 60) }),
    repo('gamma', {}, { fetched_at: ago(5 * 60), checked_at: ago(60 * 60) }),
  ]), stale_after_secs: 3600 } });
  const age = (name: string) => h.row(name).cells[1]!.querySelector('span[title]')!;
  assert.equal(age('alpha').textContent, '1h', 'the age of the last full fetch');
  const lines = age('alpha').getAttribute('title')!.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^Fetched /);
  assert.match(lines[1]!, /^Checked .+; nothing had changed since the fetch$/);
  assert.doesNotMatch(age('beta').getAttribute('title')!, /Checked/);
  assert.doesNotMatch(age('gamma').getAttribute('title')!, /Checked/, 'a check older than the fetch');
  assert.ok(!h.row('alpha').classList.contains('stale'), 'checked five minutes ago');
  assert.ok(h.row('beta').classList.contains('stale'));
  assert.ok(!h.row('gamma').classList.contains('stale'));
});

test('a row’s refresh button refetches only that repo, and spins while it waits', async () => {
  const h = await setup();
  const button = () => h.row('gamma').querySelector<HTMLButtonElement>('.row-refresh')!;
  pointer(h, button(), 'pointerdown', 25);
  pointer(h, h.win as unknown as EventTarget, 'pointermove', 60);
  button().click();
  assert.equal(h.view(), 'repos', 'not a click on the row');
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha'], 'not a drag');
  assert.deepEqual(h.calls.filter((c) => c.cmd.startsWith('refresh')), [{ cmd: 'refresh_repo', args: { repo: 'o/gamma' } }]);
  assert.ok(button().classList.contains('spinning'), 'spins at once, before the poller answers');

  h.emit('craft:snapshot', { ...snapshot(), fetching: 'o/gamma', requested: ['o/alpha'] });
  assert.ok(button().classList.contains('spinning'));
  assert.ok(h.row('alpha').querySelector('.row-refresh.spinning'), 'queued counts too');
  assert.ok(!h.row('beta').querySelector('.row-refresh.spinning'));
  h.emit('craft:snapshot', snapshot());
  assert.ok(!h.doc.querySelector('.row-refresh.spinning'), 'done');
});

const ciRun = (id: number, conclusion: string) => ({
  run_id: 100 + id, conclusion, event: 'push', head_sha: 'abc1234def', title: `Commit ${id}`, at: NOW,
  url: `https://github.com/o/alpha/actions/runs/${100 + id}`,
});
const ciWorkflow = (id: number, ...runs: ReturnType<typeof ciRun>[]) => ({ workflow_id: id, name: `W${id}`, path: `.github/workflows/w${id}.yml`, runs });

test('the Main CI column shows failing workflows, links the failed run, explains a dash and adds up failures', async () => {
  const h = await setup({
    snap: snapshot([
      repo('alpha', { urgency: 100 }, {
        main_ci: { branch: 'main', workflows: [ciWorkflow(1, ciRun(1, 'success')), ciWorkflow(2, ciRun(3, 'success'), ciRun(2, 'failure'))], checked_at: NOW },
      }),
      repo('beta', { urgency: 200 }, { main_ci: { branch: 'main', workflows: [ciWorkflow(3, ciRun(4, 'success'))], checked_at: NOW } }),
      repo('gamma', { urgency: 300 }),
    ]),
  });
  const i = COLUMNS.findIndex((c) => c.key === 'main_ci');
  assert.equal(h.doc.querySelectorAll('thead tr.cols th')[i]!.textContent, 'Main CI');
  const td = (name: string) => h.row(name).cells[i]!;
  assert.equal(td('alpha').textContent, '✗ 1 of 2');
  assert.match(td('alpha').querySelector<HTMLElement>('.ci-fail')!.title,
    /\n✗ W2: 1 of 2 runs failed \(push; abc1234\)\n {4}✓ success: Commit 3 \([^)]+\)\n {4}✗ failure: Commit 2 \([^)]+\)\n✓ W1: success/);
  td('alpha').querySelector<HTMLElement>('.link')!.click();
  assert.deepEqual(h.calls.at(-1), { cmd: 'open_url', args: { url: 'https://github.com/o/alpha/actions/runs/102' } });
  assert.equal(h.view(), 'repos', 'the link does not open the urgent view');
  assert.equal(td('beta').textContent, '✓ 1');
  assert.ok(td('beta').querySelector('.ci-ok'));
  assert.equal(td('gamma').textContent, '—');
  assert.match(td('gamma').querySelector<HTMLElement>('.muted')!.title, /not been read yet/);
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha'], 'by urgency');
  header(h, 'Main CI').click();
  assert.deepEqual(h.rows(), ['alpha', 'beta', 'gamma'], 'most failures first, no result last');
  assert.equal(h.doc.querySelector('tfoot tr')!.children[i]!.textContent, '1');
});

test('the Main CI hover shows a failed read, with or without a held result', async () => {
  const error = 'GitHub HTTP 403: forbidden';
  const h = await setup({
    snap: snapshot([
      repo('alpha', { urgency: 100 }, { main_ci: { branch: 'main', workflows: [ciWorkflow(1, ciRun(1, 'success'))], checked_at: NOW }, main_ci_error: error }),
      repo('beta', { urgency: 200 }, { main_ci_error: error }),
    ]),
  });
  const i = COLUMNS.findIndex((c) => c.key === 'main_ci');
  const alpha = h.row('alpha').cells[i]!;
  assert.equal(alpha.textContent, '✓ 1', 'the held result stays');
  assert.match(alpha.querySelector<HTMLElement>('.ci-ok')!.title, /\nThe last read of the workflow runs failed: GitHub HTTP 403: forbidden$/);
  const beta = h.row('beta').cells[i]!;
  assert.equal(beta.textContent, '—');
  assert.equal(beta.querySelector<HTMLElement>('.muted')!.title, `The last read of the workflow runs failed: ${error}`);
});

test('the Main CI hover gives times rather than ages and does not change as the clock ticks', async (t) => {
  // setup()'s tick() needs the real setTimeout; the 15 s clock runs on the mocked setInterval.
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse(NOW) + 25_000 });
  const h = await setup({
    snap: snapshot([repo('alpha', { urgency: 100 }, { main_ci: { branch: 'main', workflows: [ciWorkflow(1, ciRun(1, 'failure'))], checked_at: NOW } })]),
  });
  const i = COLUMNS.findIndex((c) => c.key === 'main_ci');
  const title = () => h.row('alpha').cells[i]!.querySelector<HTMLElement>('.ci-fail')!.title;
  const before = title();
  for (let n = 0; n < 8; n++) t.mock.timers.tick(15_000);
  assert.equal(title(), before, 'two minutes of clock ticks');
});

test('the window picker switches the activity columns and remembers', async () => {
  const h = await setup({ snap: snapshot([repo('alpha', { recent: { '7d': { commits: 7, prs_opened: 0, prs_merged: 0, issues_opened: 0, people: 0 } } })]) });
  const commits = () => h.row('alpha').cells[COLUMNS.findIndex((c) => c.key === 'recent_commits')]!.textContent;
  assert.equal(commits(), '—', 'the default 4 h window has no data');
  const picker = h.doc.querySelector<HTMLSelectElement>('.window-picker')!;
  picker.value = '7d';
  picker.dispatchEvent(new h.win.Event('change') as unknown as Event);
  assert.equal(commits(), '7');
  assert.equal(stored(h, 'window'), '7d');
});

test('a row the poller added is marked, and its Keep and Hide call the host', async () => {
  const h = await setup({ snap: snapshot([repo('alpha', { urgency: 100 }), repo('extra', { urgency: 50 }, { auto: true })]) });
  assert.equal(h.row('alpha').querySelector('.added'), null, 'a configured row has no marker');
  const mark = h.row('extra').querySelector<HTMLElement>('.added-mark')!;
  assert.equal(mark.title, 'Added because you have an open pull request here');
  const actions = () => [...h.row('extra').querySelectorAll<HTMLButtonElement>('.added-action')];
  assert.deepEqual(actions().map((b) => b.textContent), ['Keep', 'Hide']);

  const [keep, hide] = actions();
  pointer(h, keep!, 'pointerdown', 25);
  pointer(h, h.win as unknown as EventTarget, 'pointermove', 60);
  pointer(h, h.win as unknown as EventTarget, 'pointerup', 60);
  keep!.click();
  assert.deepEqual(h.rows(), ['alpha', 'extra'], 'not a drag');
  assert.equal(h.view(), 'repos', 'not a click on the row');
  assert.ok(keep!.disabled, 'once');
  hide!.click();
  const sent = h.calls.filter((c) => c.cmd.endsWith('_repo'));
  assert.deepEqual(sent, [{ cmd: 'keep_repo', args: { repo: 'o/extra' } }, { cmd: 'hide_repo', args: { repo: 'o/extra' } }]);
  assert.equal(stored(h, 'order'), null);

  h.emit('craft:snapshot', snapshot([repo('alpha', { urgency: 100 }), repo('extra', { urgency: 50 })]));
  assert.equal(h.row('extra').querySelector('.added'), null, 'kept: now a configured row');
});

test('an empty config says so', async () => {
  const h = await setup({ snap: snapshot([]) });
  assert.match(h.doc.getElementById('tbody')!.textContent ?? '', /No repositories configured/);
});

// ───────────────────────────── live updates ─────────────────────────────

/** The default snapshot with some repos' stats, entry fields or snapshot fields changed. */
function changed(stats: Record<string, Partial<RepoStats>>, entries: Record<string, Partial<RepoEntry>> = {}, extra: Partial<Snapshot> = {}): Snapshot {
  const s = snapshot();
  s.repos = s.repos.map((e) => {
    const name = e.repo.slice(2);
    return { ...e, ...entries[name], stats: e.stats && { ...e.stats, ...stats[name] } };
  });
  return { ...s, ...extra };
}

const hover = (h: Harness, type: 'pointerenter' | 'pointerleave') =>
  h.doc.getElementById('tbody')!.dispatchEvent(new h.win.PointerEvent(type) as unknown as Event);

const column = (key: string): number => COLUMNS.findIndex((c) => c.key === key);
const FETCHED = column('fetched');
const URGENCY = column('urgency');
const PRS = column('open_prs');

test('a snapshot updates rows in place', async () => {
  const h = await setup();
  const alpha = h.row('alpha');
  const prs = alpha.cells[PRS]!;
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 9 } }));
  // assert.ok rather than assert.equal: a failing equal prints both elements, which can take minutes.
  assert.ok(h.row('alpha') === alpha, 'the same row');
  assert.ok(alpha.cells[PRS] === prs, 'the same cell');
  assert.equal(prs.textContent, '9');
});

test('a snapshot keeps the nodes of cells whose content did not change', async () => {
  const h = await setup();
  const prs = () => h.row('alpha').cells[PRS]!.firstChild as HTMLElement;
  const link = prs();
  const name = h.row('alpha').cells[0]!.firstChild;
  h.emit('craft:snapshot', changed({ beta: { open_prs: 9 } }, {}, { fetching: 'o/alpha' }));
  assert.ok(prs() === link, 'the same link element');
  assert.ok(h.row('alpha').cells[0]!.firstChild === name, 'the same repo name');
  link.click();
  assert.equal(h.calls.at(-1)?.args?.url, 'https://github.com/o/alpha/pulls');
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 9 } }));
  assert.ok(prs() !== link, 'a new value gets a new element');
  assert.equal(prs().textContent, '9');
});

test('a fetch keeps the repo name and its link, and updates the tooltip', async () => {
  const h = await setup();
  const name = () => h.row('alpha').cells[0]!.firstChild as HTMLElement;
  const before = name();
  const link = before.querySelector('.link');
  const tip = before.title;
  h.emit('craft:snapshot', changed({}, { alpha: { fetched_at: '2026-01-02T03:04:05Z' } }));
  assert.ok(name() === before && name().querySelector('.link') === link, 'the same name and link');
  assert.notEqual(before.title, tip);
  assert.match(before.title, /^Fetched /);
});

test('a clock render keeps an activity cell whose tooltip has aged', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const built = new Date(Date.now() - 3600e3 + 5e3).toISOString();
  const act = { commits: 3, prs_opened: 0, prs_merged: 0, issues_opened: 0, people: 1 };
  const h = await setup({ snap: changed({ alpha: { latest_build_at: built, recent: { release: act } } }), storage: { window: 'release' } });
  const commits = () => h.row('alpha').cells[column('recent_commits')]!.firstChild as HTMLElement;
  const before = commits();
  assert.match(before.title, /\(59m ago\)$/);
  t.mock.timers.tick(15_000);
  assert.ok(commits() === before, 'the same element');
  assert.match(before.title, /\(1h ago\)$/);
});

test('a link whose address changes is replaced even when its text is the same', async () => {
  const lag = (from_sha: string) => ({ since_build: { commits: 5, basis: 'by_date' as const, from_sha } });
  const h = await setup({ snap: changed({ alpha: lag('aaaaaaa1') }) });
  const unreleased = () => h.row('alpha').cells[column('commits_since_build')]!.querySelector<HTMLElement>('.link')!;
  const before = unreleased();
  h.emit('craft:snapshot', changed({ alpha: lag('bbbbbbb2') }));
  assert.ok(unreleased() !== before, 'a new link');
  unreleased().click();
  assert.equal(h.calls.at(-1)?.args?.url, 'https://github.com/o/alpha/compare/bbbbbbb2...HEAD');
});

test('cells carry their tooltips, links and marks, and the footer its totals', async () => {
  const old = new Date(Date.now() - 20 * 86400e3).toISOString();
  const act = { commits: 3, prs_opened: 0, prs_merged: 0, issues_opened: 0, people: 1 };
  const h = await setup({ snap: snapshot([
    repo('alpha', {
      since_build: { commits: 4, basis: 'exact', from_sha: 'aaaaaaa1bbbb' }, latest_build_prerelease: true,
      oldest_open_pr_at: old, recent: { release: act },
    }),
    repo('beta', { since_build: { commits: 0, basis: 'by_date', from_sha: 'ccccccc3dddd' } }, { error: 'boom' }),
    repo('gamma', { since_build: { commits: 2, basis: 'by_date', from_sha: null } }, { fetched_at: null }),
    repo('delta', null, { inaccessible: true }),
    repo('eps', { latest_build: null }),
  ]), storage: { window: 'release' } });
  const at = (name: string, key: string) => h.row(name).cells[column(key)]!;
  const tip = (name: string, key: string) => (at(name, key).firstChild as HTMLElement).title;

  assert.match(tip('alpha', 'name'), /^Fetched /);
  assert.equal(tip('beta', 'name'), 'Last attempt failed: boom');
  assert.equal(tip('gamma', 'name'), 'Not fetched yet');
  assert.equal(tip('delta', 'name'), 'Not accessible (private, or not found)');
  assert.equal(at('delta', 'urgency').textContent, '');

  assert.equal(tip('alpha', 'commits_since_build'), '4 commits on main since v1.0.0 (aaaaaaa)');
  at('alpha', 'commits_since_build').querySelector<HTMLElement>('.link')!.click();
  assert.equal(h.calls.at(-1)?.args?.url, 'https://github.com/o/alpha/compare/v1.0.0...HEAD');
  assert.equal(tip('beta', 'commits_since_build'),
    'v1.0.0’s commit shares no history with main: ~0 commits on main are newer than it, counted from ccccccc');
  assert.ok(at('beta', 'commits_since_build').querySelector('.link.zero'), 'a zero count is a dimmed link');
  assert.equal(tip('gamma', 'commits_since_build'), 'v1.0.0’s commit shares no history with main: ~2 commits on main are newer than it');
  assert.ok(!at('gamma', 'commits_since_build').querySelector('.link'), 'no commit to compare from');
  assert.equal(at('gamma', 'commits_since_build').textContent, '~2');
  assert.ok(at('eps', 'commits_since_build').querySelector('.muted'));

  assert.equal(at('alpha', 'latest_build').textContent, 'v1.0.0PRE');
  assert.ok(at('alpha', 'latest_build').querySelector('.link + .pre'));
  assert.equal(at('beta', 'latest_build').querySelector('.pre'), null);
  assert.equal(at('eps', 'latest_build').querySelector('.muted')!.textContent, '—');

  assert.ok(at('alpha', 'oldest_open_pr_at').querySelector('.old'), 'an open PR older than 14 days');
  assert.equal(at('beta', 'oldest_open_pr_at').querySelector('.old'), null);
  assert.ok(tip('beta', 'oldest_open_pr_at'));

  assert.match(tip('alpha', 'recent_commits'), /^Since v1\.0\.0, published .+ \(now ago\)$/);
  assert.ok(at('alpha', 'recent_commits').querySelector('.active'));
  assert.equal(tip('beta', 'recent_commits'), 'Not fetched yet for this window');
  assert.equal(tip('eps', 'recent_commits'), 'No release yet');

  const foot = [...h.doc.querySelectorAll('tfoot td')];
  assert.equal(foot[0]!.textContent, '5 repos');
  assert.equal(foot[PRS]!.textContent, '4');
  assert.equal(foot[column('oldest_open_pr_at')]!.textContent, '');
});

test('rows move to their sorted place without being rebuilt', async () => {
  const h = await setup();
  const before = ['alpha', 'beta', 'gamma'].map((n) => h.row(n));
  h.emit('craft:snapshot', changed({ gamma: { urgency: 400 } }));
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha']);
  assert.ok(['alpha', 'beta', 'gamma'].every((n, i) => h.row(n) === before[i]), 'the same rows');
});

test('the Fetched cell keeps its refresh button while the clock and fetches change its age', async (t) => {
  // The 15 s clock is created by start(), so setInterval is mocked before setup(); setTimeout stays real for tick().
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const fresh = () => new Date().toISOString();
  const h = await setup({ snap: changed({}, { gamma: { fetched_at: fresh() } }) });
  const cell = () => h.row('gamma').cells[FETCHED]!;
  const button = cell().querySelector<HTMLButtonElement>('.row-refresh')!;
  assert.equal(cell().textContent, 'now');
  t.mock.timers.tick(15_000);
  assert.equal(cell().textContent, '15s', 'the clock aged the text');
  assert.ok(cell().querySelector('.row-refresh') === button, 'the same button after a clock render');
  h.emit('craft:snapshot', changed({}, { gamma: { fetched_at: fresh() } }, { fetching: 'o/gamma' }));
  assert.equal(cell().textContent, 'now');
  assert.ok(cell().querySelector('.row-refresh') === button, 'the same button after a fetch');
  assert.ok(button.classList.contains('spinning'));
  assert.ok(!cell().classList.contains('changed'), 'a new fetch time does not flash');
  h.emit('craft:snapshot', changed({}, { gamma: { fetched_at: fresh() } }));
  assert.ok(!button.classList.contains('spinning'), 'done');
  assert.equal(button.title, 'Refresh only gamma');
});

test('the row of the repo being fetched is marked', async () => {
  const h = await setup();
  h.emit('craft:snapshot', changed({}, {}, { fetching: 'o/alpha' }));
  assert.ok(h.row('alpha').classList.contains('fetching'));
  assert.ok(!h.row('beta').classList.contains('fetching'));
  h.emit('craft:snapshot', snapshot());
  assert.ok(!h.doc.querySelector('tr.fetching'));
});

test('rows do not move under the pointer', async () => {
  const h = await setup();
  hover(h, 'pointerenter');
  h.emit('craft:snapshot', changed({ gamma: { urgency: 400 } }));
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha'], 'the order waits');
  assert.equal(h.row('gamma').cells[URGENCY]!.textContent, '400', 'the values do not');
  hover(h, 'pointerleave');
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha']);
});

test('a hover ends when the window loses focus, and the held order applies', async () => {
  const h = await setup();
  hover(h, 'pointerenter');
  h.emit('craft:snapshot', changed({ gamma: { urgency: 400 } }));
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha'], 'the order waits');
  h.win.dispatchEvent(new h.win.Event('blur'));
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha']);
  h.emit('craft:snapshot', changed({ alpha: { urgency: 500 } }));
  assert.deepEqual(h.rows(), ['alpha', 'beta', 'gamma'], 'the next snapshot reorders at once');
  hover(h, 'pointerenter');
  h.emit('craft:snapshot', changed({ gamma: { urgency: 600 } }));
  assert.deepEqual(h.rows(), ['alpha', 'beta', 'gamma']);
  h.emit('craft:focus', true);
  assert.deepEqual(h.rows(), ['alpha', 'beta', 'gamma'], 'gaining focus changes nothing');
  h.emit('craft:focus', false);
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha'], 'the host’s focus event too');
  hover(h, 'pointerenter');
  h.emit('craft:snapshot', changed({ beta: { urgency: 700 } }));
  assert.deepEqual(h.rows(), ['gamma', 'beta', 'alpha']);
  Object.defineProperty(h.doc, 'hidden', { value: true, configurable: true });
  h.doc.dispatchEvent(new h.win.Event('visibilitychange') as unknown as Event);
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha'], 'hiding the window');
});

test('a header click reorders at once even while hovering', async () => {
  const h = await setup();
  hover(h, 'pointerenter');
  header(h, 'Repo').click();
  assert.deepEqual(h.rows(), ['alpha', 'beta', 'gamma']);
  dragRow(h, 'alpha', 2.5 * ROW_HEIGHT);
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha'], 'a drop too');
  assert.ok(!h.doc.querySelector('tr.dragging'), 'the dropped row is no longer marked as dragged');
  assert.deepEqual(stored(h, 'order'), ['o/beta', 'o/gamma', 'o/alpha']);
  h.emit('craft:snapshot', changed({ alpha: { urgency: 500 } }));
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha'], 'a snapshot keeps the manual order');
});

test('repos that leave the config lose their rows', async () => {
  const h = await setup();
  const beta = h.row('beta');
  h.emit('craft:snapshot', snapshot([repo('beta', {}), repo('delta', {})]));
  assert.deepEqual(h.rows().sort(), ['beta', 'delta']);
  assert.ok(h.row('beta') === beta, 'the same row');
  h.emit('craft:snapshot', snapshot([]));
  assert.match(h.doc.getElementById('tbody')!.textContent ?? '', /No repositories configured/);
  h.emit('craft:snapshot', snapshot());
  assert.deepEqual(h.rows(), ['beta', 'gamma', 'alpha']);
  assert.doesNotMatch(h.doc.getElementById('tbody')!.textContent ?? '', /No repositories configured/);
});

// setTimeout is mocked only after setup(), whose tick() needs the real one;
// setInterval (the 15 s clock) stays real.
const lit = (h: Harness) => [...h.doc.querySelectorAll('td.changed')];

test('a changed value flashes its cell, then the class goes', async (t) => {
  const h = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 9, urgency: 100.2 } }));
  const prs = h.row('alpha').cells[PRS]!;
  assert.ok(lit(h).length === 1 && lit(h)[0] === prs, 'only the PRs cell: urgency still shows 100');
  t.mock.timers.tick(2499);
  assert.ok(prs.classList.contains('changed'));
  t.mock.timers.tick(1);
  assert.equal(lit(h).length, 0);
});

test('no flash on first render, sort click, window change, or a snapshot with identical data', async (t) => {
  const h = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(lit(h).length, 0, 'first render');
  header(h, 'Repo').click();
  assert.equal(lit(h).length, 0, 'sort click');
  const picker = h.doc.querySelector<HTMLSelectElement>('.window-picker')!;
  picker.value = '7d';
  picker.dispatchEvent(new h.win.Event('change') as unknown as Event);
  assert.equal(lit(h).length, 0, 'window change');
  h.emit('craft:snapshot', snapshot());
  assert.equal(lit(h).length, 0, 'identical snapshot');
  h.doc.querySelector<HTMLElement>('[data-view="prs"]')!.click();
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 9 } }));
  h.doc.querySelector<HTMLElement>('[data-view="repos"]')!.click();
  assert.equal(lit(h).length, 0, 'a snapshot while the table is hidden');
  dragRow(h, 'beta', 2.5 * ROW_HEIGHT, { drop: false });
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 10 } }));
  pointer(h, h.win as unknown as EventTarget, 'pointerup', 2.5 * ROW_HEIGHT);
  assert.equal(h.row('alpha').cells[PRS]!.textContent, '10');
  assert.equal(lit(h).length, 0, 'a snapshot mid-drag, then the drop');
});

test('the first data for a repo does not flash', async (t) => {
  const h = await setup({ snap: snapshot([repo('alpha', null, { fetched_at: null }), repo('beta', {})]) });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  h.emit('craft:snapshot', snapshot([repo('alpha', { open_prs: 4 }), repo('beta', {}), repo('delta', { open_prs: 5 })]));
  assert.equal(h.row('alpha').cells[PRS]!.textContent, '4');
  assert.equal(lit(h).length, 0, 'a repo fetched for the first time, and a repo new to the config');
});

test('a get_snapshot reply that arrives after a snapshot event does not replace it', async (t) => {
  let reply = (): void => {};
  const h = await setup({ snapReply: new Promise<void>((r) => { reply = r; }) });
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 9 } }));
  reply();
  await tick();
  assert.equal(h.row('alpha').cells[PRS]!.textContent, '9');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 9 } }));
  assert.equal(lit(h).length, 0, 'the same data again');
});

test('a second change restarts the flash', async (t) => {
  const h = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 9 } }));
  const prs = h.row('alpha').cells[PRS]!;
  t.mock.timers.tick(2000);
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 10 } }));
  t.mock.timers.tick(2000);
  assert.ok(prs.classList.contains('changed'), 'the first flash’s timer was cleared');
  t.mock.timers.tick(500);
  assert.ok(!prs.classList.contains('changed'));
});

test('a highlight continues from its timer when its row moves or the table is shown again', async (t) => {
  const h = await setup();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 9 }, beta: { open_prs: 9 } }));
  const alphaPrs = h.row('alpha').cells[PRS]!;
  const betaPrs = h.row('beta').cells[PRS]!;
  t.mock.timers.tick(1000);
  h.emit('craft:snapshot', changed({ alpha: { open_prs: 9, urgency: 400 }, beta: { open_prs: 9 } }));
  assert.deepEqual(h.rows(), ['alpha', 'beta', 'gamma'], 'alpha moved; beta and gamma did not');
  assert.equal(alphaPrs.style.animationDelay, '-1000ms');
  assert.equal(betaPrs.style.animationDelay, '', 'a row that did not move keeps its running animation');
  assert.equal(h.row('alpha').cells[URGENCY]!.style.animationDelay, '', 'the urgency cell started its highlight now');
  h.doc.querySelector<HTMLElement>('[data-view="prs"]')!.click();
  t.mock.timers.tick(500);
  h.doc.querySelector<HTMLElement>('[data-view="repos"]')!.click();
  assert.equal(betaPrs.style.animationDelay, '-1500ms');
  assert.equal(h.row('alpha').cells[URGENCY]!.style.animationDelay, '-500ms');
  t.mock.timers.tick(1000);
  assert.ok(!alphaPrs.classList.contains('changed'));
  assert.equal(alphaPrs.style.animationDelay, '', 'the timer clears the delay with the class');
});

// ───────────────────────────── status ─────────────────────────────

test('status pill, failures banner and budget', async () => {
  const h = await setup({ snap: snapshot([repo('alpha', {}), repo('beta', null, { error: 'boom', fetched_at: null })]) });
  assert.equal(h.doc.getElementById('fresh-pill')!.textContent, 'STALE');
  const banner = h.doc.getElementById('banner')!;
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent ?? '', /1 repo failed last poll: beta \(boom\)/);
  assert.equal(h.doc.getElementById('budget')!.textContent, 'GitHub budget 4,000');
  assert.ok(h.row('beta').classList.contains('error'));

  assert.equal(h.doc.getElementById('token')!.textContent, '', 'nothing to say before the first poll');

  const token = h.doc.getElementById('token')!;
  h.emit('craft:snapshot', { ...snapshot(), token: { source: '$GITHUB_TOKEN', rejected: false } });
  assert.equal(token.textContent, 'Token: $GITHUB_TOKEN');
  assert.ok(!token.classList.contains('bad'));
  h.emit('craft:snapshot', { ...snapshot(), token: { source: 'config', rejected: true }, error: 'GitHub rejected the token from config (401)' });
  assert.equal(token.textContent, 'Token rejected (config)');
  assert.ok(token.classList.contains('bad'));
  assert.match(banner.textContent ?? '', /rejected the token from config/);
  h.emit('craft:snapshot', { ...snapshot(), token: { source: null, rejected: false } });
  assert.equal(token.textContent, 'No GitHub token');
  assert.ok(token.classList.contains('bad'));

  h.emit('craft:snapshot', { ...snapshot(), refreshing: true });
  assert.equal(h.doc.getElementById('fresh-pill')!.textContent, 'REFRESHING');
  assert.equal(banner.hidden, true);
  h.emit('craft:snapshot', snapshot());
  assert.equal(h.doc.getElementById('fresh-pill')!.textContent, 'FRESH');
});

test('a re-render keeps the keyboard focus on the same link, or moves it to the nearest one left', async () => {
  const h = await setup();
  const focused = () => h.doc.activeElement as HTMLElement | null;
  const link = h.row('gamma').querySelector<HTMLElement>('.repo .link')!;
  link.focus();
  h.emit('craft:snapshot', snapshot());
  assert.equal(focused(), link, 'the row keeps its cells');
  assert.equal(focused()?.getAttribute('href'), 'https://github.com/o/gamma');
  h.emit('craft:snapshot', snapshot([repo('alpha', { urgency: 100 }), repo('beta', { urgency: 300 })]));
  assert.equal(focused()?.closest('tr')?.dataset.repo, 'o/alpha');
  assert.equal(focused()?.getAttribute('href'), 'https://github.com/o/alpha');
});

test('a re-render keeps the keyboard focus on a row’s refresh button, not the row’s first link', async () => {
  const h = await setup();
  const button = h.row('gamma').querySelector<HTMLButtonElement>('.row-refresh')!;
  button.focus();
  h.emit('craft:snapshot', snapshot());
  const focused = h.doc.activeElement as HTMLElement | null;
  assert.equal(focused, button, 'the row keeps its refresh button');
  assert.ok(focused?.classList.contains('row-refresh'));
  assert.equal(focused?.closest('tr')?.dataset.repo, 'o/gamma');
});

test('a link drawn again when its value changes keeps the keyboard focus', async () => {
  const h = await setup();
  const i = COLUMNS.findIndex((c) => c.key === 'open_prs');
  const old = h.row('gamma').cells[i]!.querySelector<HTMLElement>('a')!;
  old.focus();
  h.emit('craft:snapshot', snapshot([repo('alpha', { urgency: 100 }), repo('beta', { urgency: 300 }), repo('gamma', { urgency: 200, open_prs: 41 })]));
  const now = h.row('gamma').cells[i]!.querySelector<HTMLElement>('a')!;
  assert.notEqual(now, old, 'the cell was drawn again');
  assert.equal(now.textContent, '41');
  assert.equal(h.doc.activeElement, now);
});

test('when the table has nothing left to focus, the focus moves to the refresh button', async () => {
  const h = await setup();
  h.row('gamma').querySelector<HTMLElement>('.repo .link')!.focus();
  h.emit('craft:snapshot', snapshot([]));
  assert.equal(h.doc.activeElement, h.doc.getElementById('refresh'));
});

test('a re-render keeps a focused link that was in view in view, and leaves one scrolled away alone', async () => {
  const h = await setup();
  const proto = h.win.HTMLAnchorElement.prototype as unknown as HTMLElement;
  let linkTop = 10;
  h.doc.getElementById('repos-view')!.getBoundingClientRect = () => ({ top: 0, bottom: 100, left: 0, right: 100 }) as DOMRect;
  proto.getBoundingClientRect = () => ({ top: linkTop, bottom: linkTop + 10, left: 0, right: 10 }) as DOMRect;
  const scrolled: [boolean, ScrollIntoViewOptions | undefined][] = [];
  proto.scrollIntoView = function (this: Element, o?: ScrollIntoViewOptions) { scrolled.push([this === h.doc.activeElement, o]); };
  h.row('gamma').querySelector<HTMLElement>('.repo .link')!.focus();
  h.emit('craft:snapshot', snapshot());
  assert.deepEqual(scrolled, [[true, { block: 'nearest', inline: 'nearest' }]]);
  linkTop = 500;
  h.emit('craft:snapshot', snapshot());
  assert.equal(scrolled.length, 1, 'the user scrolled the focused link away');
  assert.equal(h.doc.activeElement?.getAttribute('href'), 'https://github.com/o/gamma');
});

// ───────────────────────────── host ─────────────────────────────

test('keyboard shortcuts and buttons call the host', async () => {
  const h = await setup({ meta: { always_on_top: true, shortcut: 'CmdOrCtrl+Shift+G' } });
  const key = (key: string, mod = false) =>
    h.doc.dispatchEvent(new h.win.KeyboardEvent('keydown', { key, metaKey: mod, bubbles: true }) as unknown as Event);
  key('r', true);
  key('Escape');
  key('2', true);
  assert.equal(h.view(), 'prs');
  key('1', true);
  assert.equal(h.view(), 'repos');
  h.doc.getElementById('pin')!.click();
  h.doc.getElementById('resize')!.dispatchEvent(new h.win.MouseEvent('mousedown') as unknown as Event);
  const cmds = h.calls.map((c) => c.cmd).filter((c) => !['get_meta', 'get_snapshot', 'get_people', 'get_pr_overview', 'window_ready'].includes(c));
  assert.deepEqual(cmds, ['refresh_now', 'hide_window', 'set_always_on_top', 'startResize']);
  assert.deepEqual(h.calls.find((c) => c.cmd === 'set_always_on_top')?.args, { on: false });
  assert.equal(h.doc.getElementById('pin')!.getAttribute('aria-pressed'), 'true');
});

// ───────────────────────────── settings ─────────────────────────────

const config = (c: Partial<Config> = {}): Config => ({
  repos: ['o/alpha', 'o/beta'], poll_minutes: 30, stale_minutes: 60, github_token: '',
  window: { width: 1340, height: 560, always_on_top: false, start_hidden: false, opacity: 0.96 },
  tray: { hide_dock_icon: true, visible_on_all_workspaces: true, close_to_tray: true },
  shortcuts: { toggle_window: 'CmdOrCtrl+Shift+G' },
  ...c,
});

const settingsOf = (c: Config = config(), token_set = false): Settings => ({ config: c, token_set, path: '/home/someone/.craft_status_config.toml' });

/** A host whose config file holds `file`; `save_settings` writes it unless `refuse` names an error. */
function fileHost(file: { settings: Settings }, refuse: string | null = null): Host {
  return (cmd, args) => {
    if (cmd === 'get_settings') return file.settings;
    if (cmd === 'save_settings') {
      if (refuse) return Promise.reject(refuse);
      const saved = args!.config as Config;
      file.settings = settingsOf({ ...saved, github_token: '' }, args!.keepToken ? file.settings.token_set : saved.github_token !== '');
      return null;
    }
    return undefined;
  };
}

const settingsShown = (h: Harness) => !h.doc.getElementById('settings-view')!.hidden;
const field = (h: Harness, key: string) => h.doc.getElementById(`setting-${key.replaceAll('.', '-')}`) as HTMLInputElement;
const fieldError = (h: Harness, key: string) => h.doc.querySelector(`.field-error[data-for="${key}"]`)!.textContent;
const saveButton = (h: Harness) => h.doc.getElementById('settings-save') as HTMLButtonElement;
const settingsStatus = (h: Harness) => h.doc.getElementById('settings-status')!.textContent;
const listed = (h: Harness) => [...h.doc.querySelectorAll<HTMLElement>('#settings-repos li[data-repo]')].map((li) => li.dataset.repo);

function type(h: Harness, input: HTMLInputElement, text: string): void {
  input.value = text;
  input.dispatchEvent(new h.win.Event('input', { bubbles: true }) as unknown as Event);
}

function check(h: Harness, input: HTMLInputElement, on: boolean): void {
  input.checked = on;
  input.dispatchEvent(new h.win.Event('change', { bubbles: true }) as unknown as Event);
}

async function openSettings(h: Harness): Promise<void> {
  h.doc.getElementById('settings')!.click();
  await tick();
}

test('the gear, ⌘, the footer and the host’s event open Settings with the file’s values', async () => {
  const h = await setup({ host: fileHost({ settings: settingsOf(config({ poll_minutes: 45 }), true) }) });
  await openSettings(h);
  assert.ok(settingsShown(h));
  assert.equal(h.view(), '', 'the table, the PRs and Fix first are hidden');
  assert.equal(field(h, 'poll_minutes').value, '45');
  assert.equal(field(h, 'window.opacity').value, '0.96');
  assert.equal(field(h, 'tray.close_to_tray').checked, true);
  assert.equal(field(h, 'shortcuts.toggle_window').value, 'CmdOrCtrl+Shift+G');
  assert.equal(field(h, 'github_token').type, 'password');
  assert.equal(field(h, 'github_token').value, '', 'the host never sends the token');
  assert.match(field(h, 'github_token').placeholder, /Saved token kept/);
  assert.deepEqual(listed(h), ['o/alpha', 'o/beta']);
  const key = (key: string, mod = false) =>
    h.doc.dispatchEvent(new h.win.KeyboardEvent('keydown', { key, metaKey: mod, bubbles: true }) as unknown as Event);
  key('Escape');
  assert.ok(!settingsShown(h) && h.view() === 'repos', 'Escape goes back to the table');
  assert.ok(!h.calls.some((c) => c.cmd === 'hide_window'), 'and leaves the window up');
  key(',', true);
  await tick();
  assert.ok(settingsShown(h));
  h.doc.getElementById('settings-close')!.click();
  assert.ok(!settingsShown(h));
  h.doc.getElementById('edit-config')!.click();
  await tick();
  assert.ok(settingsShown(h));
  h.doc.getElementById('settings')!.click();
  assert.ok(!settingsShown(h), 'the gear closes Settings too');
  h.emit('craft:settings', null);
  await tick();
  assert.ok(settingsShown(h));
  h.doc.getElementById('settings-open-file')!.click();
  assert.equal(h.calls.at(-1)?.cmd, 'open_config', 'the raw file is one click away');
  assert.equal(stored(h, 'view'), 'repos', 'Settings is not remembered as the view to start in');
});

test('a fetch leaves the open Settings form alone', async () => {
  const h = await setup({ host: fileHost({ settings: settingsOf() }) });
  await openSettings(h);
  const poll = field(h, 'poll_minutes');
  type(h, poll, '7');
  h.emit('craft:snapshot', { ...snapshot(), fetching: 'o/alpha' });
  assert.ok(field(h, 'poll_minutes') === poll && poll.value === '7');
  assert.ok(settingsShown(h));
});

test('invalid values disable Save and say why', async () => {
  const h = await setup({ host: fileHost({ settings: settingsOf() }) });
  await openSettings(h);
  assert.equal(saveButton(h).disabled, false);
  type(h, field(h, 'poll_minutes'), '0.5');
  assert.match(fieldError(h, 'poll_minutes'), /from 1 to 1440/);
  assert.equal(field(h, 'poll_minutes').getAttribute('aria-invalid'), 'true');
  assert.equal(saveButton(h).disabled, true);
  type(h, field(h, 'poll_minutes'), '90');
  assert.equal(fieldError(h, 'poll_minutes'), '');
  assert.match(fieldError(h, 'stale_minutes'), /at least the fetch interval/);
  type(h, field(h, 'stale_minutes'), '90');
  assert.equal(saveButton(h).disabled, false);
  for (const [key, bad, why] of [
    ['poll_minutes', '1441', /from 1 to 1440/], ['stale_minutes', '10081', /from 1 to 10080/], ['window.opacity', '', /Enter a number/],
    ['window.width', '100', /from 520/], ['shortcuts.toggle_window', 'Ctrl++G', /single \+/],
  ] as const) {
    const good = field(h, key).value;
    type(h, field(h, key), bad);
    assert.match(fieldError(h, key), why, key);
    assert.equal(saveButton(h).disabled, true, key);
    type(h, field(h, key), good);
    assert.equal(saveButton(h).disabled, false, key);
  }
  saveButton(h).click();
  await tick();
  assert.equal((h.calls.find((c) => c.cmd === 'save_settings')?.args?.config as Config).poll_minutes, 90);
});

test('each field names its message for screen readers', async () => {
  const h = await setup({ host: fileHost({ settings: settingsOf(config({ repos: ['o/a', 'O/A'] }), true) }) });
  await openSettings(h);
  const errorOf = (key: string) => h.doc.querySelector(`.field-error[data-for="${key}"]`);
  const describes = (input: Element, expected: (Element | null)[], what: string) => {
    const linked = (input.getAttribute('aria-describedby') ?? '').split(' ').map((id) => h.doc.getElementById(id));
    assert.ok(linked.length === expected.length && linked.every((n, i) => n !== null && n === expected[i]), what);
  };
  for (const key of ['poll_minutes', 'window.opacity', 'tray.close_to_tray', 'shortcuts.toggle_window']) {
    describes(field(h, key), [errorOf(key)], key);
  }
  describes(field(h, 'github_token'), [h.doc.getElementById('settings-token-source'), errorOf('github_token')], 'github_token');
  const repoInput = h.doc.getElementById('settings-repo-input')!;
  describes(repoInput, [h.doc.getElementById('settings-repo-error'), errorOf('repos')], 'repos');
  assert.match(fieldError(h, 'repos'), /listed twice/);
  assert.equal(repoInput.getAttribute('aria-invalid'), 'true', 'a repos problem marks the repo input');
  (h.doc.querySelector('#settings-repos button[aria-label="Remove O/A"]') as HTMLButtonElement).click();
  assert.equal(repoInput.getAttribute('aria-invalid'), 'false');
});

test('the repo list adds, checks, reorders and removes repos', async () => {
  const h = await setup({ host: fileHost({ settings: settingsOf() }) });
  await openSettings(h);
  const input = h.doc.getElementById('settings-repo-input') as HTMLInputElement;
  const add = (text: string) => { type(h, input, text); h.doc.getElementById('settings-repo-add')!.click(); };
  const error = () => h.doc.getElementById('settings-repo-error')!.textContent;
  add('nonsense');
  assert.match(error(), /owner\/name/);
  assert.deepEqual(listed(h), ['o/alpha', 'o/beta']);
  add('https://github.com/o/delta.git');
  assert.deepEqual(listed(h), ['o/alpha', 'o/beta', 'o/delta']);
  assert.equal(input.value, '');
  type(h, input, 'O/Delta');
  input.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event);
  assert.match(error(), /already listed/);
  type(h, input, '');
  assert.equal(error(), '', 'typing clears the message');
  const button = (label: string) => h.doc.querySelector<HTMLButtonElement>(`#settings-repos button[aria-label="${label}"]`)!;
  assert.equal(button('Move o/alpha up').disabled, true);
  assert.equal(button('Move o/delta down').disabled, true);
  button('Move o/delta up').click();
  assert.deepEqual(listed(h), ['o/alpha', 'o/delta', 'o/beta']);
  button('Move o/alpha down').click();
  assert.deepEqual(listed(h), ['o/delta', 'o/alpha', 'o/beta']);
  button('Remove o/alpha').click();
  assert.deepEqual(listed(h), ['o/delta', 'o/beta']);
  saveButton(h).click();
  await tick();
  assert.deepEqual((h.calls.find((c) => c.cmd === 'save_settings')?.args?.config as Config).repos, ['o/delta', 'o/beta']);
});

test('the repo list keeps the keyboard focus through moves and removals', async () => {
  const h = await setup({ host: fileHost({ settings: settingsOf(config({ repos: ['o/a', 'o/b', 'o/c'] })) }) });
  await openSettings(h);
  const focused = () => h.doc.activeElement?.getAttribute('aria-label');
  const press = () => (h.doc.activeElement as HTMLButtonElement).click();
  const button = (label: string) => h.doc.querySelector<HTMLButtonElement>(`#settings-repos button[aria-label="${label}"]`)!;
  button('Move o/c up').click();
  assert.deepEqual(listed(h), ['o/a', 'o/c', 'o/b']);
  assert.equal(focused(), 'Move o/c up', 'the same button in the moved row');
  press();
  assert.deepEqual(listed(h), ['o/c', 'o/a', 'o/b'], 'pressed again, it moves again');
  assert.equal(focused(), 'Move o/c down', 'at the top, the other move button');
  button('Remove o/a').click();
  assert.deepEqual(listed(h), ['o/c', 'o/b']);
  assert.equal(focused(), 'Remove o/b', 'the next row’s Remove');
  press();
  assert.equal(focused(), 'Remove o/c', 'the last row removed: the row before it');
  press();
  assert.deepEqual(listed(h), []);
  assert.equal(h.doc.activeElement?.id, 'settings-repo-input', 'an empty list: the input');
});

test('a save sends the values Settings opened with, so the host keeps later file edits', async () => {
  const file = { settings: settingsOf(config({ stale_minutes: 90 })) };
  const h = await setup({ host: fileHost(file) });
  await openSettings(h);
  type(h, field(h, 'window.opacity'), '0.8');
  saveButton(h).click();
  await tick();
  const args = h.calls.find((c) => c.cmd === 'save_settings')!.args!;
  assert.deepEqual(args.base, config({ stale_minutes: 90 }));
  assert.equal((args.config as Config).window.opacity, 0.8);
});

test('saving sends the edits, keeps the saved token unless replaced or removed, and reloads', async () => {
  const file = { settings: settingsOf(config(), true) };
  const h = await setup({ host: fileHost(file) });
  await openSettings(h);
  type(h, field(h, 'window.opacity'), '0.8');
  check(h, field(h, 'window.always_on_top'), true);
  saveButton(h).click();
  await tick();
  const saves = () => h.calls.filter((c) => c.cmd === 'save_settings').map((c) => c.args!);
  assert.deepEqual(saves()[0], { config: config({ window: { ...config().window, opacity: 0.8, always_on_top: true } }), base: config(), keepToken: true });
  assert.equal(settingsStatus(h), 'Saved.');
  assert.equal(field(h, 'window.opacity').value, '0.8', 'the form shows the file as saved');
  type(h, field(h, 'github_token'), '  new-token ');
  saveButton(h).click();
  await tick();
  assert.deepEqual([saves()[1]!.keepToken, (saves()[1]!.config as Config).github_token], [false, 'new-token']);
  assert.equal(field(h, 'github_token').value, '', 'the typed token is not kept in the form');
  check(h, h.doc.getElementById('setting-token-clear') as HTMLInputElement, true);
  saveButton(h).click();
  await tick();
  assert.deepEqual([saves()[2]!.keepToken, (saves()[2]!.config as Config).github_token], [false, '']);
  assert.equal(file.settings.token_set, false);
  assert.equal(h.doc.getElementById('setting-token-clear'), null, 'no saved token left to remove');
});

test('the token field says which token the last fetch used', async () => {
  const h = await setup({
    snap: { ...snapshot(), token: { source: '$GITHUB_TOKEN', rejected: false } },
    host: fileHost({ settings: settingsOf(config(), true) }),
  });
  await openSettings(h);
  const note = () => h.doc.getElementById('settings-token-source')!.textContent;
  assert.equal(note(), 'The last fetch used $GITHUB_TOKEN. A token saved here is not used while $GITHUB_TOKEN is set.');
  h.emit('craft:snapshot', { ...snapshot(), token: { source: 'config', rejected: true } });
  assert.equal(note(), 'The last fetch used the token saved here, and GitHub rejected it.');
});

test('relaunch-only fields are marked, and saving one says to relaunch', async () => {
  const h = await setup({ host: fileHost({ settings: settingsOf() }) });
  await openSettings(h);
  const marked = [...h.doc.querySelectorAll('.setting')].filter((s) => s.querySelector('.relaunch')).map((s) => s.querySelector('input')!.id);
  assert.deepEqual(marked, ['setting-window-width', 'setting-window-height', 'setting-window-start_hidden', 'setting-tray-hide_dock_icon']);
  check(h, field(h, 'window.start_hidden'), true);
  saveButton(h).click();
  await tick();
  assert.equal(settingsStatus(h), 'Saved. Relaunch Craft Status to apply: Start hidden.');
});

test('the form cannot be edited while a save runs', async () => {
  let finish = (): void => {};
  const file = { settings: settingsOf() };
  const host = fileHost(file);
  const h = await setup({
    host: (cmd, args) => (cmd === 'save_settings' ? new Promise((r) => { finish = () => r(host(cmd, args)); }) : host(cmd, args)),
  });
  await openSettings(h);
  type(h, field(h, 'poll_minutes'), '40');
  saveButton(h).click();
  const fieldsets = () => [...h.doc.querySelectorAll<HTMLFieldSetElement>('#settings-form fieldset')];
  assert.ok(fieldsets().length > 0 && fieldsets().every((f) => f.disabled), 'every section is disabled');
  assert.equal(saveButton(h).disabled, true);
  type(h, field(h, 'poll_minutes'), '50');
  finish();
  await tick();
  await tick();
  assert.equal(file.settings.config.poll_minutes, 40);
  assert.equal(field(h, 'poll_minutes').value, '40', 'the form shows what was saved');
  assert.ok(fieldsets().every((f) => !f.disabled));
});

test('a refused save shows the host’s reason and keeps the edits', async () => {
  const h = await setup({ host: fileHost({ settings: settingsOf() }, 'shortcuts.toggle_window: Couldn\'t recognize "Nope"') });
  await openSettings(h);
  type(h, field(h, 'shortcuts.toggle_window'), 'Ctrl+Nope');
  saveButton(h).click();
  await tick();
  const status = h.doc.getElementById('settings-status')!;
  assert.equal(status.textContent, 'Not saved: shortcuts.toggle_window: Couldn\'t recognize "Nope"');
  assert.equal(status.className, 'error');
  assert.equal(field(h, 'shortcuts.toggle_window').value, 'Ctrl+Nope');
  assert.equal(saveButton(h).disabled, false, 'Save can be tried again');
});

test('a save whose file cannot be read back says it was saved', async () => {
  const file = { settings: settingsOf() };
  const host = fileHost(file);
  let saved = false;
  const h = await setup({
    host: (cmd, args) => {
      if (cmd === 'get_settings' && saved) return Promise.reject('config: invalid type');
      if (cmd === 'save_settings') saved = true;
      return host(cmd, args);
    },
  });
  await openSettings(h);
  type(h, field(h, 'poll_minutes'), '40');
  saveButton(h).click();
  await tick();
  await tick();
  assert.equal(file.settings.config.poll_minutes, 40);
  assert.equal(settingsStatus(h), 'Saved, but the file could not be read back: config: invalid type');
});

test('a config file that does not load says so and still offers the raw file', async () => {
  const h = await setup({ host: (cmd) => (cmd === 'get_settings' ? Promise.reject('config: invalid type') : undefined) });
  await openSettings(h);
  assert.ok(settingsShown(h));
  assert.equal(settingsStatus(h), 'Could not read the config file: config: invalid type');
  assert.equal(saveButton(h).disabled, true);
  h.doc.getElementById('settings-open-file')!.click();
  assert.equal(h.calls.at(-1)?.cmd, 'open_config');
});

test('in a browser, where get_settings answers null, Settings says it needs the app', async () => {
  const h = await setup();
  await openSettings(h);
  assert.ok(settingsShown(h));
  assert.equal(settingsStatus(h), 'Settings need the app.');
  assert.equal(h.doc.querySelector('#settings-form fieldset'), null, 'no form to fill in');
  assert.equal(saveButton(h).disabled, true);
});

// ───────────────────────────── people tab ─────────────────────────────

const keydown = (h: Harness, key: string, mod = false) =>
  h.doc.dispatchEvent(new h.win.KeyboardEvent('keydown', { key, metaKey: mod, bubbles: true }) as unknown as Event);
const hoursBack = (h: number): string => new Date(Date.now() - h * 3600e3).toISOString();
const ws = (w: Partial<WorkState>): WorkState => ({
  state: 'awaiting_first_maintainer_response', subtype: null, waits_on: ['maintainer'], waits_for: [], since: hoursBack(1), guess: false,
  low: false, rule: '63: no maintainer comment, review, push or close yet', why: '', evidence: null, also: [], flags: [], hold: null,
  blocked_by: [], competing: [], ...w,
});
const prItem = (name: string, number: number, author: string, w: Partial<WorkState>): Item => ({
  repo: `o/${name}`, number, title: `Change ${number}`, url: `https://github.com/o/${name}/pull/${number}`, author, created_at: hoursBack(100), work: ws(w),
});
const pflow = (f: Partial<Flow>): Flow => ({
  merged: 0, merged_by: {}, landed_elsewhere: 0, closed: {}, closed_total: 0, median_merge_secs: null, median_ready_secs: null, ...f,
});
const prow = (key: string, p: Partial<PersonRow> = {}): PersonRow => ({
  key, login: key, name: null, on_roster: false, maintainer_of: [], owner_of: [], flow: {}, given: {}, response: {}, ...p,
});
const COMMENT_URL = 'https://github.com/o/alpha/pull/1#issuecomment-11';
const rank = (r: Partial<Rank>): Rank => ({
  merged: 0, landed: 0, added: 0, removed: 0, gen_added: 0, gen_removed: 0, files: 0, commits: 0, co_authored: 0, direct: null,
  active_days: 0, merges: 0, batch_merges: 0, reviews: 0, approved: 0, changes_requested: 0, commented: 0, reviewed_prs: 0,
  review_commits: 0, review_added: 0, review_removed: 0, types: {}, guessed: {}, stacked: 0, truncated: 0, unverified: false, ...r,
});
const rankRow = (key: string, windows: Record<string, Rank>, r: Partial<RankRow> = {}): RankRow => ({
  key, login: key, name: null, on_roster: false, maintainer: false, windows, ...r,
});
const people = (): PeopleView => ({
  generated_at: NOW, records: 12, fetched: 10,
  rankings: [
    rankRow('ann-example', {
      '7d': rank({ merged: 3, added: 500, removed: 20, gen_added: 40, commits: 4, active_days: 3, types: { feature: 2, docs: 1 }, guessed: { docs: 1 } }),
      '1d': rank({ merged: 1, added: 100, commits: 1, active_days: 1, types: { feature: 1 } }),
    }, { login: 'Ann-Example', name: 'Ann', on_roster: true }),
    rankRow('maint-one', {
      '7d': rank({ merges: 14, batch_merges: 14, reviews: 5, approved: 3, commented: 2, reviewed_prs: 4, review_commits: 2, review_added: 207, unverified: true, direct: 2, active_days: 2 }),
    }, { maintainer: true }),
    rankRow('bo-example', { '7d': rank({ merged: 1, landed: 1, added: 900, removed: 5, commits: 2, types: { fix: 1 }, active_days: 1 }) }),
  ],
  co_unlinked: { '7d': { 'Cy Unlinked': 2 } },
  unlinked: ['Roster Only'],
  discord: {},
  load: { merged: 9747, total: 9747, closed: 120, closed_total: 120, done: true },
  checked: { 'o/alpha': NOW },
  repos: {
    'o/alpha': {
      '4h': {
        merged: 2, merged_by: { direct: 1, batch: 1 }, landed_elsewhere: 1, closed: { closed_withdrawn_or_abandoned: 1 },
        median_merge_secs: 7200, median_response_secs: 3600, methods: { 'merge commit': 2 }, mergers: { 'maint-one': 2 },
      },
    },
  },
  main: { 'o/alpha': { oid: 'head', rollup: 'FAILURE', failing: ['test'], passing: [] } },
  items: [
    prItem('alpha', 1, 'ann-example', {
      state: 'held_for_owner', waits_on: ['owner'], waits_for: ['boss-one'], since: hoursBack(96), guess: true,
      rule: '10: a maintainer’s hold phrase, not lifted since', why: "matched the phrase 'owner's call' in maint-one's comment",
      evidence: { quote: 'It is the owner’s call.', author: 'maint-one', at: hoursBack(96), url: COMMENT_URL, phrase: "owner's call" },
      hold: { since: hoursBack(96), by: 'maint-one', category: 'brand', reaffirmed: null, owners: ['boss-one'] },
    }),
    prItem('alpha', 2, 'ann-example', { state: 'changes_requested_by_maintainer', waits_on: ['author'], waits_for: ['ann-example'], guess: true }),
    prItem('beta', 3, 'ann-example', { state: 'draft', waits_on: ['author'], waits_for: ['ann-example'], rule: '20: isDraft' }),
    prItem('beta', 5, 'bo-example', { state: 'author_stepped_back', waits_for: ['maint-one'], guess: true, low: true }),
  ],
  people: [
    prow('ann-example', {
      login: 'Ann-Example', name: 'Ann',
      flow: {
        '7d': { '*': pflow({ merged: 2, merged_by: { direct: 2 }, closed_total: 2 }), 'o/alpha': pflow({ merged: 2, closed_total: 2 }) },
        '1d': { '*': pflow({ merged: 1, closed_total: 1 }) },
      },
    }),
    prow('maint-one', { maintainer_of: ['o/alpha', 'o/beta'] }),
    prow('bo-example'),
    prow('boss-one', { owner_of: ['o/alpha'] }),
  ],
});

/** A harness whose host answers get_people with `view`, opened on the People tab. */
async function peopleSetup(view: PeopleView | null = people()): Promise<Harness> {
  const h = await setup({ storage: { peopleWindow: '7d' }, host: (cmd) => (cmd === 'get_people' ? view : undefined) });
  keydown(h, '4', true);
  return h;
}
const personRows = (h: Harness) => [...h.doc.querySelectorAll<HTMLElement>('#people-table tr.person-row')].map((r) => r.dataset.key);
const personCell = (h: Harness, key: string, col: number) =>
  h.doc.querySelector<HTMLTableRowElement>(`#people-table tr.person-row[data-key="${key}"]`)!.cells[col]!;
const caret = (h: Harness, key: string) => h.doc.querySelector<HTMLButtonElement>(`#people-table tr.person-row[data-key="${key}"] .caret`)!;
const peopleShown = (h: Harness) => !h.doc.getElementById('people-view')!.hidden;

test('Cmd+4 and the tab open People, which says it has no records until a view arrives', async () => {
  const h = await peopleSetup(null);
  assert.ok(peopleShown(h));
  assert.equal(h.doc.getElementById('repos-view')!.hidden, true);
  assert.equal(h.doc.querySelector('.view[data-view="people"]')!.getAttribute('aria-selected'), 'true');
  assert.match(h.doc.getElementById('people-main')!.textContent!, /No pull request records yet/);
  h.emit('craft:people', people());
  assert.deepEqual(personRows(h), ['ann-example', 'boss-one', 'maint-one', 'bo-example']);
  assert.equal(h.doc.getElementById('people-cached')!.textContent, '10 of 12 timelines read');
  assert.equal(h.doc.getElementById('people-count')!.textContent, '1', 'one pull request held for the owner');
  keydown(h, '1', true);
  assert.ok(!peopleShown(h));
  (h.doc.querySelector('.view[data-view="people"]') as HTMLElement).click();
  assert.ok(peopleShown(h));
  assert.equal(stored(h, 'view'), 'people');
});

test('the People view from get_people shows even when a snapshot drew the tab while it loaded', async () => {
  let release: (v: PeopleView) => void = () => {};
  const pending = new Promise<PeopleView>((resolve) => { release = resolve; });
  const h = await setup({ storage: { view: 'people', peopleWindow: '7d' }, host: (cmd) => (cmd === 'get_people' ? pending : undefined) });
  h.emit('craft:snapshot', snapshot());
  assert.match(h.doc.getElementById('people-main')!.textContent!, /No pull request records yet/);
  release(people());
  await tick();
  assert.deepEqual(personRows(h), ['ann-example', 'boss-one', 'maint-one', 'bo-example']);
  assert.equal(h.doc.getElementById('people-count')!.textContent, '1');
});

test('each person row counts open work, what waits on them and their flow, with the part read from comments dotted', async () => {
  const h = await peopleSetup();
  const open = personCell(h, 'ann-example', 1);
  assert.equal(open.textContent, '3 (2 from comments)');
  assert.ok(open.querySelector('.guess-count'), 'a count with states read from comments is dotted');
  assert.equal(open.querySelector<HTMLElement>('.guess-count')!.title, '2 of 3 states were read from a comment’s text, not from a GitHub field');
  assert.equal(personCell(h, 'ann-example', 2).textContent, '2 (1 from comments)');
  assert.equal(personCell(h, 'ann-example', 3).querySelector('span')!.title, 'Waiting on the owner 1');
  assert.equal(personCell(h, 'ann-example', 5).textContent, '2');
  assert.equal(personCell(h, 'ann-example', 9).textContent, '100%');
  assert.equal(personCell(h, 'boss-one', 2).textContent, '1 (1 from comments)');
  assert.equal(personCell(h, 'ann-example', 0).querySelector('.name')!.textContent, 'Ann', 'the roster name');
  assert.equal(personCell(h, 'boss-one', 0).querySelector('.name'), null, 'a login off the roster shows alone');
  // The window and repo pickers change the figures.
  const win = h.doc.getElementById('people-window') as HTMLSelectElement;
  win.value = '1d';
  win.dispatchEvent(new h.win.Event('change') as unknown as Event);
  assert.equal(personCell(h, 'ann-example', 5).textContent, '1');
  assert.equal(stored(h, 'peopleWindow'), '1d');
  const picker = h.doc.getElementById('people-repo') as HTMLSelectElement;
  picker.value = 'o/beta';
  picker.dispatchEvent(new h.win.Event('change') as unknown as Event);
  assert.equal(personCell(h, 'ann-example', 1).textContent, '1');
  assert.deepEqual(personRows(h), ['ann-example', 'maint-one', 'bo-example']);
  // A header click sorts.
  [...h.doc.querySelectorAll<HTMLElement>('#people-table th')].find((th) => th.textContent === 'Person')!.click();
  assert.deepEqual(personRows(h), ['ann-example', 'bo-example', 'maint-one']);
  assert.deepEqual(stored(h, 'peopleSort'), { key: 'person', dir: 'asc' });
  // A repo listed again in other letter case keeps the filter.
  h.emit('craft:snapshot', snapshot([repo('alpha', {}), repo('Beta', {}, { repo: 'o/Beta' }), repo('gamma', {})]));
  assert.equal(picker.value, 'o/Beta');
  assert.equal(personCell(h, 'ann-example', 1).textContent, '1');
  // When the filtered repo leaves the list, the filter goes back to every repo.
  h.emit('craft:snapshot', snapshot([repo('alpha', {}), repo('gamma', {})]));
  assert.equal(picker.value, '');
  assert.equal(personCell(h, 'ann-example', 1).textContent, '3 (2 from comments)');
});

test('a snapshot or the clock leaves the People table alone; a new view redraws it', async () => {
  const h = await peopleSetup();
  const row = () => h.doc.querySelector('#people-table tr.person-row[data-key="ann-example"]');
  const before = row();
  h.emit('craft:snapshot', snapshot());
  assert.ok(row() === before, 'the same node after a snapshot');
  h.emit('craft:people', people());
  assert.ok(row() !== before, 'a new People view draws it again');
});

test('the caret opens a row per repo and the person’s detail, and keeps its focus through a new view', async () => {
  const h = await peopleSetup();
  const c = caret(h, 'ann-example');
  assert.equal(c.getAttribute('aria-expanded'), 'false');
  c.click();
  const opened = caret(h, 'ann-example');
  assert.equal(opened.getAttribute('aria-expanded'), 'true');
  const subs = [...h.doc.querySelectorAll<HTMLElement>('#people-table tr.sub')];
  assert.deepEqual(subs.map((r) => r.dataset.repo), ['o/alpha', 'o/beta']);
  assert.equal((subs[0] as HTMLTableRowElement).cells[1]!.textContent, '2 (2 from comments)');
  assert.equal((subs[1] as HTMLTableRowElement).cells[1]!.textContent, '1');
  const detail = h.doc.querySelector('#people-table tr.detail[data-key="ann-example"]')!;
  assert.deepEqual([...detail.querySelectorAll('h4')].map((n) => n.textContent),
    ['Open work by state', 'Waiting on them', 'Held for the owner', 'Responses', 'Reviews given, last week', 'Flow, last week', 'Where their work went, last week']);
  assert.match(detail.textContent!, /Waiting on the author/);
  assert.match(detail.textContent!, /held 4d, by maint-one, brand/);
  opened.focus();
  h.emit('craft:people', people());
  assert.equal((h.doc.activeElement as HTMLElement).dataset.focus, 'caret:ann-example', 'a new view keeps the caret focused');
  assert.ok(h.doc.querySelector('#people-table tr.detail[data-key="ann-example"]'), 'and the person open');
  caret(h, 'ann-example').click();
  assert.equal(h.doc.querySelectorAll('#people-table tr.sub').length, 0);
});

test('states read from comment text are dotted, with their rule and sentence on hover, and a ? at low confidence', async () => {
  const h = await peopleSetup();
  caret(h, 'ann-example').click();
  const chips = [...h.doc.querySelectorAll<HTMLElement>('#people-table tr.detail .oldest .wstate')];
  const held = chips.find((c) => c.textContent === 'Held for owner')!;
  assert.ok(held.classList.contains('guess'));
  assert.match(held.title, /Rule 10: a maintainer’s hold phrase/);
  assert.match(held.title, /“It is the owner’s call\.” \(maint-one, /);
  assert.match(held.title, /Read from a comment’s text, not from a GitHub field: matched the phrase 'owner's call'/);
  held.click();
  assert.deepEqual(h.calls.at(-1), { cmd: 'open_url', args: { url: COMMENT_URL } });
  const draft = chips.find((c) => c.textContent === 'Draft')!;
  assert.ok(!draft.classList.contains('guess'), 'a field state shows plainly');
  caret(h, 'maint-one').click();
  const theirs = h.doc.querySelector('#people-table tr.detail[data-key="maint-one"]')!;
  const stepped = [...theirs.querySelectorAll<HTMLElement>('.wstate')].find((c) => c.textContent?.startsWith('Author stepped back'))!;
  assert.equal(stepped.querySelector('.q')?.textContent, '?');
  assert.match(stepped.title, /Low confidence\./);
});

test('a pull request not read yet shows as Not read yet, not as a rule’s state', async () => {
  const view = people();
  view.items.push(prItem('alpha', 9, 'bo-example', { state: NOT_READ_YET, waits_on: [], waits_for: [], since: hoursBack(6), rule: 'the timeline has not been read yet' }));
  const h = await peopleSetup(view);
  assert.equal(personCell(h, 'bo-example', 1).textContent, '2 (1 from comments)', 'it counts as their open work, not as one read from comments');
  assert.equal(personCell(h, 'maint-one', 2).textContent, '1 (1 from comments)', 'it waits on no maintainer');
  caret(h, 'bo-example').click();
  const detail = h.doc.querySelector('#people-table tr.detail[data-key="bo-example"]')!;
  const heads = [...detail.querySelectorAll('.muted.small')].map((n) => n.textContent);
  assert.ok(heads.includes('Not read yet'), heads.join(' | '));
  const chip = [...detail.querySelectorAll<HTMLElement>('.wstate')].find((c) => c.textContent === 'Not read yet')!;
  assert.ok(chip.classList.contains('unread') && !chip.classList.contains('guess'));
  assert.match(chip.title, /^Not read yet: the app has found this pull request but has not read its comments/);
  assert.match(detail.textContent!, /updated 6h ago/);
  assert.doesNotMatch(detail.textContent!, /Awaiting first response/);
});

// ───────────────────────────── rankings ─────────────────────────────

const detailRow = (key: string, d: Partial<DetailRow> = {}): DetailRow => ({
  key, merged: 0, added: 0, removed: 0, share: 0, merges: 0, reviews: 0, review_commits: 0, guessed: 0, rules: [], children: [], ...d,
});
const annDetail = (window: string): PersonDetail => ({
  key: 'ann-example', window, added: 500, removed: 20, merged: 3,
  by_repo: [detailRow('o/alpha', { merged: 3, added: 500, removed: 20, share: 1, reviews: 2 })],
  by_area: [detailRow('pen', { merged: 2, added: 400, share: 0.8, rules: ['the title’s Area: prefix'] })],
  by_type: [detailRow('docs', { merged: 1, added: 20, share: 0.04, guessed: 1, rules: ['R2: the area "Docs" names a kind of work'] })],
  by_dir: [detailRow('crates/pen', { merged: 2, added: 450, share: 0.9, children: [detailRow('tools', { merged: 1, added: 300, share: 0.6 })] })],
});

/** A harness on the People tab's Rankings view; the host answers the carets' requests. */
async function rankSetup(view: PeopleView = people()): Promise<Harness> {
  const h = await setup({
    storage: { peopleWindow: '7d', peopleMode: 'rankings' },
    host: (cmd, args) => (cmd === 'get_people' ? view : cmd === 'person_detail' ? annDetail(String(args?.window)) : undefined),
  });
  keydown(h, '4', true);
  return h;
}
const rankKeys = (h: Harness) => [...h.doc.querySelectorAll<HTMLElement>('#rank-table tr.rank-row')].map((r) => r.dataset.key);
const rankCell = (h: Harness, key: string, label: string) => {
  const ths = [...h.doc.querySelectorAll<HTMLElement>('#rank-table th')];
  const i = ths.findIndex((th) => th.textContent === label);
  return h.doc.querySelector<HTMLTableRowElement>(`#rank-table tr.rank-row[data-key="${key}"]`)!.cells[i]!;
};
const pick = (h: Harness, id: string, value: string) => {
  const s = h.doc.getElementById(id) as HTMLSelectElement;
  s.value = value;
  s.dispatchEvent(new h.win.Event('change') as unknown as Event);
};
const hostCalls = (h: Harness) => h.calls.filter((c) => !['get_meta', 'get_snapshot', 'get_people', 'window_ready', 'startResize'].includes(c.cmd));

test('the Rankings view sorts by each column of each ranking', async () => {
  const h = await rankSetup();
  assert.equal(h.doc.querySelector('#people-view .seg[data-pmode="rankings"]')!.getAttribute('aria-selected'), 'true');
  assert.equal((h.doc.getElementById('people-repo') as HTMLSelectElement).hidden, true);
  assert.deepEqual(rankKeys(h), ['ann-example', 'bo-example', 'maint-one'], 'most merged first; maint-one has direct commits');
  assert.equal(rankCell(h, 'ann-example', 'Lines').textContent, '+500 −20');
  assert.equal(rankCell(h, 'bo-example', 'Direct to main').textContent, '—');
  assert.match(rankCell(h, 'bo-example', 'Direct to main').querySelector('span')!.title, /7-day and release windows/);
  assert.equal(rankCell(h, 'maint-one', 'Direct to main').textContent, '2');
  for (const mode of ['merged', 'maintainer', 'type'] as const) {
    pick(h, 'people-rank', mode);
    assert.equal(stored(h, 'rankMode'), mode);
    for (const col of RANK_COLUMNS[mode]) {
      [...h.doc.querySelectorAll<HTMLElement>('#rank-table th')].find((th) => th.textContent === col.label)!.click();
      const sort = stored(h, 'rankSort') as { key: string; dir: 'asc' | 'desc' };
      assert.equal(sort.key, col.key);
      assert.equal(h.doc.querySelector('#rank-table th.sorted')!.textContent, col.label);
      assert.deepEqual(rankKeys(h), rankRows(people(), '7d', mode, sort).map((r) => r.row.key), `${mode} by ${col.key}`);
    }
  }
  // The type picker sorts the Type ranking, and lists a sort by person.
  const typeSel = h.doc.getElementById('people-type') as HTMLSelectElement;
  assert.equal(typeSel.hidden, false);
  pick(h, 'people-type', 'type:fix');
  assert.deepEqual(rankKeys(h), ['bo-example', 'ann-example']);
  assert.equal(h.doc.querySelector('#rank-table th.sorted')!.textContent, 'fix');
  [...h.doc.querySelectorAll<HTMLElement>('#rank-table th')].find((th) => th.textContent === 'Person')!.click();
  assert.equal(typeSel.value, 'person');
  assert.ok(typeSel.selectedIndex >= 0, 'an option is selected');
  pick(h, 'people-type', PRODUCT);
  pick(h, 'people-type', 'person');
  assert.deepEqual(stored(h, 'rankSort'), { key: 'person', dir: 'asc' });
});

test('the People tab shows how old its records are, in the alert color once stale', async () => {
  const h = await rankSetup({ ...people(), checked: { 'o/alpha': new Date().toISOString() } });
  const age = h.doc.getElementById('people-age')!;
  assert.match(age.textContent!, /^Pull requests as of .+ \(now\)$/);
  assert.equal(age.classList.contains('stale'), false);
  const old = new Date(Date.now() - 3 * 86400e3).toISOString();
  h.emit('craft:people', { ...people(), checked: { 'o/alpha': old, 'o/beta': null } });
  assert.match(age.textContent!, /^Pull requests as of .+ \(3d ago\) · not checked yet: beta$/);
  assert.equal(age.classList.contains('stale'), true);
  assert.match(age.title, /Stale after 15 min/);
});

test('changing the window redraws the rankings without a request', async () => {
  const h = await rankSetup();
  const before = hostCalls(h).length;
  pick(h, 'people-window', '1d');
  assert.deepEqual(rankKeys(h), ['ann-example']);
  assert.equal(rankCell(h, 'ann-example', 'Merged').textContent, '1');
  assert.equal(hostCalls(h).length, before, 'no fetch command');
  // Since the latest build, each header says how the spans add up.
  pick(h, 'people-window', 'release');
  const merged = [...h.doc.querySelectorAll<HTMLElement>('#rank-table th')].find((th) => th.textContent === 'Merged')!;
  assert.match(merged.title, /each repository starts at its own latest build/);
  (h.doc.querySelector('#people-view .seg[data-pmode="work"]') as HTMLElement).click();
  assert.ok(h.doc.getElementById('people-table'));
  assert.equal(stored(h, 'peopleMode'), 'work');
});

test('the ? marker, the batch badge and the unverified mark show their hover text', async () => {
  const h = await rankSetup();
  pick(h, 'people-rank', 'type');
  const docs = rankCell(h, 'ann-example', 'docs');
  assert.equal(docs.querySelector('.q')!.textContent, '?');
  assert.match(docs.querySelector<HTMLElement>('.q')!.title, /^1 of 1 docs pull requests got their type from a fallback rule/);
  assert.equal(rankCell(h, 'ann-example', 'feature').querySelector('.q'), null, 'no fallback, no marker');
  assert.equal(rankCell(h, 'ann-example', 'Product work').textContent, '2');
  pick(h, 'people-rank', 'maintainer');
  const merges = rankCell(h, 'maint-one', 'Merges');
  assert.equal(merges.querySelector('.batch')!.textContent, '14 in batch pushes');
  assert.equal(merges.querySelector<HTMLElement>('.batch')!.title, BATCH_TIP);
  assert.equal(merges.querySelector<HTMLElement>('.unverified')!.title, UNVERIFIED_TIP);
  assert.equal(rankCell(h, 'maint-one', 'Review lines').textContent, '+207 −0');
  // Unlinked roster rows and co-authors are listed under the table.
  assert.match(h.doc.getElementById('rank-unlinked')!.textContent!, /Not linked to a GitHub account: Roster Only\./);
  assert.match(h.doc.getElementById('people-main')!.textContent!, /Co-authors without a known account: Cy Unlinked \(2\)\./);
});

test('the partial-load header shows until every merged and closed pull request is loaded', async () => {
  const loading = { ...people(), load: { merged: 1240, total: 9747, closed: 30, closed_total: 120, done: false } };
  const h = await rankSetup(loading);
  assert.equal(h.doc.getElementById('people-cached')!.textContent,
    '10 of 12 timelines read · 1,240 of 9,747 merged and 30 of 120 closed pull requests loaded');
  h.emit('craft:people', { ...people(), fetched: 12 });
  assert.equal(h.doc.getElementById('people-cached')!.textContent, '');
});

test('opening a caret asks for that person’s tables in the current window', async () => {
  const h = await rankSetup();
  const caretOf = (key: string) => h.doc.querySelector<HTMLButtonElement>(`#rank-table tr.rank-row[data-key="${key}"] .caret`)!;
  caretOf('ann-example').click();
  assert.deepEqual(hostCalls(h).at(-1), { cmd: 'person_detail', args: { login: 'ann-example', window: '7d' } });
  await tick();
  const detail = () => h.doc.querySelector('#rank-table tr.detail[data-key="ann-example"]')!;
  assert.deepEqual([...detail().querySelectorAll('h4')].map((n) => n.textContent), ['By repository', 'By area', 'By type', 'By directory']);
  assert.match(detail().textContent!, /3 merged pull requests and \+500 −20 product lines, last week\. GitHub records no hours/);
  const typeQ = detail().querySelector<HTMLElement>('.q')!;
  assert.match(typeQ.title, /R2: the area "Docs" names a kind of work/, 'the ? shows the rule that fired');
  // A directory opens its modules.
  assert.equal(detail().textContent!.includes('tools'), false);
  detail().querySelector<HTMLButtonElement>('.dir-toggle')!.click();
  assert.ok(detail().querySelector('tr.sub .module'));
  assert.match(detail().textContent!, /tools/);
  // A second click closes it.
  detail().querySelector<HTMLButtonElement>('.dir-toggle')!.click();
  assert.equal(detail().textContent!.includes('tools'), false);
  // The window picker asks again with the new window; the same answer is not asked twice.
  pick(h, 'people-window', '1d');
  assert.deepEqual(hostCalls(h).at(-1), { cmd: 'person_detail', args: { login: 'ann-example', window: '1d' } });
  const n = hostCalls(h).length;
  pick(h, 'people-window', '7d');
  assert.equal(hostCalls(h).length, n, 'the 7d answer is kept');
  // A new People view asks again for the open caret, and shows the kept answer meanwhile.
  h.emit('craft:people', people());
  assert.deepEqual(hostCalls(h).at(-1), { cmd: 'person_detail', args: { login: 'ann-example', window: '7d' } });
  assert.match(detail().textContent!, /^3 merged pull requests/);
  // A second click on the caret closes the detail row.
  caretOf('ann-example').click();
  assert.ok(!h.doc.querySelector('#rank-table tr.detail[data-key="ann-example"]'), 'the detail row is gone');
  assert.equal(caretOf('ann-example').getAttribute('aria-expanded'), 'false');
});

test('an answer asked for before a new People view is dropped, and the caret asks again', async () => {
  const answers: ((d: PersonDetail) => void)[] = [];
  const h = await setup({
    storage: { peopleWindow: '7d', peopleMode: 'rankings' },
    host: (cmd) => (cmd === 'get_people' ? people() : cmd === 'person_detail' ? new Promise<PersonDetail>((r) => answers.push(r)) : undefined),
  });
  keydown(h, '4', true);
  h.doc.querySelector<HTMLButtonElement>('#rank-table tr.rank-row[data-key="ann-example"] .caret')!.click();
  assert.equal(answers.length, 1);
  h.emit('craft:people', people());
  assert.equal(answers.length, 2, 'the open caret asks again for the new view');
  answers[0]!({ ...annDetail('7d'), merged: 99 });
  await tick();
  const detail = () => h.doc.querySelector('#rank-table tr.detail[data-key="ann-example"]')!.textContent!;
  assert.match(detail(), /Loading where their work went/, 'the old answer is dropped');
  answers[1]!(annDetail('7d'));
  await tick();
  assert.match(detail(), /^3 merged pull requests/);
});

test('the work view’s caret shows where the person’s work went, in the picked repo alone when there is one', async () => {
  const h = await setup({
    storage: { peopleWindow: '7d' },
    host: (cmd, args) => (cmd === 'get_people' ? people() : cmd === 'person_detail' ? annDetail(String(args?.window)) : undefined),
  });
  keydown(h, '4', true);
  caret(h, 'ann-example').click();
  assert.deepEqual(hostCalls(h).at(-1), { cmd: 'person_detail', args: { login: 'ann-example', window: '7d' } });
  await tick();
  const detail = () => h.doc.querySelector('#people-table tr.detail[data-key="ann-example"]')!;
  assert.ok([...detail().querySelectorAll('h4')].some((n) => n.textContent === 'By directory'));
  pick(h, 'people-repo', 'o/alpha');
  assert.deepEqual(hostCalls(h).at(-1), { cmd: 'person_detail', args: { login: 'ann-example', window: '7d', repo: 'o/alpha' } });
  assert.ok([...detail().querySelectorAll('h4')].some((n) => n.textContent === 'Where their work went in alpha, last week'));
});

// ───────────────────────────── repo carets ─────────────────────────────

test('the caret on a Repos row shows its people and open work without opening its issues', async () => {
  const repoPeople: RepoPeople = {
    repo: 'o/alpha', window: '4h', batch: true,
    people: [rankRow('ann-example', { '4h': rank({ merged: 2, added: 30, removed: 1, merges: 0, types: { fix: 2 } }) }, { login: 'Ann-Example' }),
      rankRow('maint-one', { '4h': rank({ merges: 2, reviews: 1, unverified: true }) })],
  };
  const h = await setup({ host: (cmd) => (cmd === 'get_people' ? people() : cmd === 'repo_detail' ? repoPeople : undefined) });
  const repoCaret = () => h.row('alpha').querySelector<HTMLButtonElement>('.caret')!;
  assert.equal(repoCaret().getAttribute('aria-expanded'), 'false');
  repoCaret().click();
  assert.equal(h.view(), 'repos', 'the row’s own click is not taken');
  assert.deepEqual(hostCalls(h).at(-1), { cmd: 'repo_detail', args: { repo: 'o/alpha', window: '4h' } });
  assert.equal(repoCaret().getAttribute('aria-expanded'), 'true');
  assert.equal((h.doc.activeElement as HTMLElement).dataset.focus, 'repo-caret:o/alpha');
  await tick();
  const detail = h.doc.querySelector<HTMLTableRowElement>('#tbody tr.repo-detail[data-detail="o/alpha"]')!;
  assert.equal(detail.previousElementSibling, h.row('alpha'), 'right under its row');
  const text = detail.textContent!;
  assert.match(text, /Ann-Example/);
  assert.ok(detail.querySelector('.unverified'), 'a batch-branch repo marks its merges');
  assert.match(text, /Open pull requests: 2/);
  assert.match(text, /Waiting on the owner: 1 \(50%\)\. Held for owner 1\./);
  assert.match(text, /1 held for the owner/);
  assert.match(text, /Maintainer requests: fixes 1\./);
  assert.match(text, /Checks on main: failure, failing test\./);
  assert.match(text, /Merged 2 \(direct 1, batch 1\), landed elsewhere 1\./);
  assert.match(text, /Merge method: merge commit 2\. Mergers: maint-one 2\./);
  // A drag that starts on the caret is no drag.
  pointer(h, repoCaret(), 'pointerdown', 10);
  pointer(h, h.doc, 'pointermove', 80);
  pointer(h, h.doc, 'pointerup', 80);
  assert.equal(stored(h, 'sort'), null, 'no manual order saved');
  repoCaret().click();
  assert.equal(h.doc.querySelector('#tbody tr.repo-detail'), null);
});

test('an open repo detail keeps its nodes through snapshots and the clock, and a new People view redraws it', async () => {
  const h = await setup({ host: (cmd) => (cmd === 'get_people' ? people() : undefined) });
  await tick();
  h.row('alpha').querySelector<HTMLButtonElement>('.caret')!.click();
  await tick();
  const chip = () => h.doc.querySelector('#tbody tr.repo-detail .wstate');
  const before = chip();
  assert.ok(before, 'the detail shows a state chip');
  // A repo starting and finishing its fetch sends two snapshots.
  h.emit('craft:snapshot', { ...snapshot(), fetching: 'o/alpha' });
  h.emit('craft:snapshot', snapshot());
  assert.equal(h.doc.querySelector('#tbody tr.repo-detail')!.previousElementSibling, h.row('alpha'), 'still under its row');
  // Compared with ===: a failed assert.equal would print two DOM trees.
  assert.ok(chip() === before, 'the hovered chip is the same node');
  h.emit('craft:people', people());
  assert.ok(chip() !== before, 'a new People view redraws the detail');
});

test('a repo caret keeps the keyboard focus when its row is drawn again', async () => {
  const h = await setup({ host: (cmd) => (cmd === 'get_people' ? people() : undefined) });
  const repoCaret = () => h.row('alpha').querySelector<HTMLButtonElement>('.caret')!;
  repoCaret().focus();
  const old = repoCaret();
  assert.ok(h.doc.activeElement === old);
  const later = new Date(Date.parse(NOW) + 5 * 60e3).toISOString();
  h.emit('craft:snapshot', snapshot([repo('alpha', { urgency: 100 }, { fetched_at: later }), repo('beta', {}), repo('gamma', {})]));
  assert.equal((h.doc.activeElement as HTMLElement | null)?.dataset?.focus, 'repo-caret:o/alpha', 'the caret has the focus');
});

// ───────────────────────────── my prs ─────────────────────────────

const mineKeys = (h: Harness) => [...h.doc.querySelectorAll<HTMLElement>('#mine-table tr.mine-row')].map((r) => r.dataset.key);
const mineRow = (h: Harness, key: string) => h.doc.querySelector<HTMLTableRowElement>(`#mine-table tr[data-key="${key}"]`)!;
const mineText = (h: Harness) => h.doc.getElementById('mine-main')!.textContent!;
const REQUEST_URL = 'https://github.com/o/alpha/pull/2#issuecomment-21';

test('the My PRs tab and Cmd+5 open the login’s open pull requests with blocker, reply and held chips, filtered and sorted', async () => {
  const view = { ...people(), viewer: 'Ann-Example' };
  view.items[1]!.reply = { at: hoursBack(30), by: 'maint-one', subtype: 'rebase', url: REQUEST_URL };
  view.items.push(prItem('elsewhere', 8, 'ann-example', { state: 'merge_conflict', waits_on: ['author'], waits_for: ['ann-example'] }));
  const h = await setup({ host: (cmd) => (cmd === 'get_people' ? view : undefined) });
  const tab = h.doc.querySelector<HTMLElement>('.view[data-view="mine"]')!;
  assert.equal(tab.firstChild!.textContent!.trim(), 'My PRs');
  assert.match(tab.title, /⌘5/);
  assert.equal(h.doc.getElementById('mine-count')!.textContent, '2', '#2 and #3 wait on Ann');
  keydown(h, '5', true);
  assert.equal(h.doc.getElementById('mine-view')!.hidden, false);
  assert.equal(h.doc.getElementById('repos-view')!.hidden, true);
  assert.equal(tab.getAttribute('aria-selected'), 'true');
  assert.equal(stored(h, 'view'), 'mine');
  assert.match(h.doc.getElementById('mine-who')!.textContent!, /by Ann-Example in the 3 configured repos \(the token’s user/);
  assert.deepEqual(mineKeys(h), ['o/beta#3', 'o/alpha#2', 'o/alpha#1'], 'on Ann first; o/elsewhere is not configured');
  const held = mineRow(h, 'o/alpha#1');
  const blocker = held.querySelector<HTMLElement>('.blocker')!;
  assert.equal(blocker.textContent, 'Held');
  assert.ok(blocker.classList.contains('tone-them') && blocker.classList.contains('guess'));
  assert.match(blocker.title, /^Held for owner\nRule 10/);
  blocker.click();
  assert.deepEqual(h.calls.at(-1), { cmd: 'open_url', args: { url: COMMENT_URL } });
  assert.match(held.cells[5]!.querySelector<HTMLElement>('.wstate')!.title, /^Held for 4d, by maint-one, reason: brand/);
  assert.equal(held.cells[6]!.textContent, 'the owner');
  const asked = mineRow(h, 'o/alpha#2');
  assert.ok(asked.querySelector('.blocker')!.classList.contains('tone-me'));
  const reply = asked.cells[4]!.querySelector<HTMLElement>('.wstate')!;
  assert.equal(reply.textContent, 'Reply needed');
  assert.match(reply.title, /^maint-one asked 1d ago \(rebase\)/);
  reply.click();
  assert.deepEqual(h.calls.at(-1), { cmd: 'open_url', args: { url: REQUEST_URL } });
  assert.equal(asked.cells[6]!.textContent, 'you');
  assert.equal(mineRow(h, 'o/beta#3').cells[4]!.textContent, '', 'no request on the draft');
  // Needs me only, remembered.
  setChecked(h, h.doc.getElementById('mine-needs') as HTMLInputElement, true);
  assert.deepEqual(mineKeys(h), ['o/beta#3', 'o/alpha#2']);
  assert.equal(stored(h, 'mineNeedsOnly'), true);
  setChecked(h, h.doc.getElementById('mine-needs') as HTMLInputElement, false);
  // A header sorts, and a second click flips it.
  const th = (label: string) => [...h.doc.querySelectorAll<HTMLElement>('#mine-table th')].find((n) => n.textContent === label)!;
  th('#').click();
  assert.deepEqual(mineKeys(h), ['o/beta#3', 'o/alpha#2', 'o/alpha#1']);
  th('#').click();
  assert.deepEqual(mineKeys(h), ['o/alpha#1', 'o/alpha#2', 'o/beta#3']);
  assert.deepEqual(stored(h, 'mineSort'), { key: 'number', dir: 'asc' });
  // A login set in the config replaces the token’s user.
  h.emit('craft:people', { ...view, my_login: 'bo-example' });
  assert.deepEqual(mineKeys(h), ['o/beta#5']);
  assert.doesNotMatch(h.doc.getElementById('mine-who')!.textContent!, /token/);
  assert.equal(h.doc.getElementById('mine-count')!.textContent, '', 'nothing waits on bo');
});

test('a pull request by the login that the app has not read yet shows in My PRs as Not read yet', async () => {
  const view = { ...people(), viewer: 'ann-example' };
  view.items.push(prItem('beta', 9, 'ann-example', { state: NOT_READ_YET, waits_on: [], waits_for: [], since: hoursBack(6), rule: 'the timeline has not been read yet' }));
  const h = await setup({ storage: { view: 'mine' }, host: (cmd) => (cmd === 'get_people' ? view : undefined) });
  await tick();
  assert.deepEqual(mineKeys(h), ['o/beta#3', 'o/alpha#2', 'o/alpha#1', 'o/beta#9'], 'after every state that has a blocker');
  const row = mineRow(h, 'o/beta#9');
  const chip = row.querySelector<HTMLElement>('.blocker')!;
  assert.equal(chip.textContent, 'Not read yet');
  assert.ok(chip.classList.contains('unread') && chip.classList.contains('tone-unread'));
  assert.match(chip.title, /^Not read yet: the app has found this pull request/);
  assert.equal(row.cells[6]!.textContent, 'nobody yet');
  assert.equal(h.doc.getElementById('mine-count')!.textContent, '2', 'it does not count as waiting on Ann');
});

test('My PRs refreshes elapsed times on clock ticks while retaining rows and links', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse(NOW) });
  const view = { ...people(), viewer: 'ann-example' };
  const item = view.items[0]!;
  const recent = hoursBack(1 / 60);
  item.created_at = recent;
  item.work.since = recent;
  item.work.hold!.since = recent;
  item.reply = { at: recent, by: 'maint-one', subtype: 'rebase', url: REQUEST_URL };
  const h = await setup({ host: (cmd) => (cmd === 'get_people' ? view : undefined) });
  keydown(h, '5', true);
  const row = mineRow(h, 'o/alpha#1');
  const link = row.cells[1]!.firstElementChild;
  const reply = row.cells[4]!.firstElementChild as HTMLElement;
  const held = row.cells[5]!.firstElementChild as HTMLElement;
  const before = [reply.title, held.title, row.cells[7]!.textContent, row.cells[8]!.textContent];
  t.mock.timers.tick(120_000);
  const after = [reply.title, held.title, row.cells[7]!.textContent, row.cells[8]!.textContent];
  assert.ok(mineRow(h, 'o/alpha#1') === row);
  assert.ok(row.cells[1]!.firstElementChild === link);
  for (let i = 0; i < before.length; i++) assert.notEqual(after[i], before[i]);
});

test('My PRs says when there are no records or no login yet, and redraws for a new view or repo list, not for every snapshot', async () => {
  const h = await setup({ host: (cmd) => (cmd === 'get_people' ? null : undefined) });
  keydown(h, '5', true);
  assert.match(mineText(h), /No pull request records yet/);
  h.emit('craft:people', people());
  assert.match(mineText(h), /No login yet/);
  assert.equal(h.doc.getElementById('mine-count')!.textContent, '');
  h.emit('craft:people', { ...people(), viewer: 'ann-example' });
  assert.deepEqual(mineKeys(h), ['o/beta#3', 'o/alpha#2', 'o/alpha#1']);
  const table = h.doc.getElementById('mine-table');
  h.emit('craft:snapshot', { ...snapshot(), fetching: 'o/alpha' });
  h.emit('craft:snapshot', snapshot());
  assert.ok(h.doc.getElementById('mine-table') === table, 'the same repos keep the table');
  h.emit('craft:snapshot', snapshot([repo('beta', {})]));
  assert.deepEqual(mineKeys(h), ['o/beta#3'], 'a repo left the list');
  assert.equal(h.doc.getElementById('mine-count')!.textContent, '1');
});

// ───────────────────────────── search and groups ─────────────────────────────

/** Types `text` into a field as the user would, replacing what it held. */
function typeInto(h: Harness, input: HTMLInputElement, text: string): void {
  input.value = text;
  input.dispatchEvent(new h.win.Event('input', { bubbles: true }) as unknown as Event);
}

/** Ticks or clears a checkbox as the user would. */
function setChecked(h: Harness, input: HTMLInputElement, on: boolean): void {
  input.checked = on;
  input.dispatchEvent(new h.win.Event('change', { bubbles: true }) as unknown as Event);
}

const peopleSearch = (h: Harness) => h.doc.getElementById('people-search') as HTMLInputElement;
const groupBox = (h: Harness) => h.doc.getElementById('people-group') as HTMLInputElement;
/** The keys of the person rows in repo section `repo`. */
const groupKeys = (h: Harness, table: string, repo: string) =>
  [...h.doc.querySelectorAll<HTMLElement>(`#${table} tr[data-group="${repo}"]:not(.repo-group):not(.detail)`)].map((r) => r.dataset.key);
const sections = (h: Harness, table: string) => [...h.doc.querySelectorAll<HTMLElement>(`#${table} tr.repo-group`)].map((r) => r.dataset.group);
const hides = (h: Harness) => h.calls.filter((c) => c.cmd === 'hide_window').length;

test('the People search filters Work and Rankings as you type, counts the matches, and Esc clears it first', async () => {
  const h = await setup({
    storage: { peopleWindow: '7d' },
    host: (cmd) => (cmd === 'get_people' ? { ...people(), discord: { 'bo-example': 'bo_d' } } : undefined),
  });
  keydown(h, '4', true);
  const search = peopleSearch(h);
  const matches = h.doc.getElementById('people-matches')!;
  assert.equal(matches.tagName.toLowerCase(), 'output', 'the count is announced as a status');
  assert.equal(matches.textContent, '', 'no search, no count');
  keydown(h, 'f', true);
  assert.ok(h.doc.activeElement === search, '⌘F focuses the search');
  typeInto(h, search, 'ANN');
  assert.deepEqual(personRows(h), ['ann-example'], 'by login or roster name, in any case');
  assert.equal(matches.textContent, '1 of 4 people');
  h.emit('craft:snapshot', snapshot());
  assert.deepEqual(personRows(h), ['ann-example'], 'a snapshot keeps the search');
  typeInto(h, search, 'bo_d');
  assert.deepEqual(personRows(h), ['bo-example'], 'by the roster’s Discord name');
  typeInto(h, search, 'beta');
  assert.deepEqual(personRows(h), ['ann-example', 'maint-one', 'bo-example'], 'by a repo they have figures in');
  typeInto(h, search, 'nobody-here');
  assert.match(h.doc.getElementById('people-main')!.textContent!, /Nobody matches “nobody-here”\./);
  (h.doc.querySelector('#people-view .seg[data-pmode="rankings"]') as HTMLElement).click();
  typeInto(h, search, 'ann');
  assert.deepEqual(rankKeys(h), ['ann-example'], 'the rankings take the same search');
  assert.equal(matches.textContent, '', 'no count while the repos are asked for the others');
  await tick();
  assert.equal(matches.textContent, '1 of 3 people');
  keydown(h, 'Escape');
  assert.equal(search.value, '');
  assert.equal(matches.textContent, '');
  assert.deepEqual(rankKeys(h), ['ann-example', 'bo-example', 'maint-one']);
  assert.equal(hides(h), 0, 'the first Esc clears the search');
  keydown(h, 'Escape');
  assert.ok(h.doc.activeElement !== search, 'the next leaves the box');
  assert.equal(hides(h), 0);
  keydown(h, 'Escape');
  assert.equal(hides(h), 1, 'and only then does Esc hide the window');
  keydown(h, '1', true);
  keydown(h, 'f', true);
  assert.ok(h.doc.activeElement !== search, '⌘F does nothing outside the People tab');
  typeInto(h, search, 'ann');
  keydown(h, 'Escape');
  assert.equal(hides(h), 2, 'outside the People tab Esc hides the window at once');
});

test('Group by repo shows each repo’s people with that repo’s figures, totals, collapsing, sorting and search', async () => {
  const h = await peopleSetup();
  setChecked(h, groupBox(h), true);
  assert.equal(stored(h, 'peopleGroup'), true, 'remembered');
  assert.deepEqual(sections(h, 'people-table'), ['o/alpha', 'o/beta'], 'gamma has nobody');
  assert.deepEqual(groupKeys(h, 'people-table', 'o/alpha'), ['ann-example', 'boss-one']);
  assert.deepEqual(groupKeys(h, 'people-table', 'o/beta'), ['ann-example', 'maint-one', 'bo-example']);
  const head = h.doc.querySelector<HTMLTableRowElement>('#people-table tr.repo-group[data-group="o/alpha"]')!;
  assert.match(head.cells[0]!.textContent!, /alpha.*2 people/);
  assert.deepEqual([head.cells[1]!.textContent, head.cells[2]!.textContent, head.cells[5]!.textContent], ['2', '', '2'], 'open and merged add up; on them is blank');
  assert.match(head.title, /On them, To merge, Landed, They answer and First response do not add up/);
  const annAlpha = h.doc.querySelector<HTMLTableRowElement>('#people-table tr.person-row[data-group="o/alpha"][data-key="ann-example"]')!;
  assert.equal(annAlpha.cells[1]!.textContent, '2 (2 from comments)', 'that repo’s figures');
  // A person's caret opens their detail in that repo.
  annAlpha.querySelector<HTMLButtonElement>('.caret')!.click();
  const open = h.doc.querySelector('#people-table tr.detail[data-group="o/alpha"]')!;
  assert.deepEqual([...open.querySelectorAll('.oldest .wstate')].map((n) => n.textContent), ['Changes requested', 'Held for owner']);
  assert.deepEqual(hostCalls(h).filter((c) => c.cmd === 'person_detail').at(-1)!.args, { login: 'ann-example', window: '7d', repo: 'o/alpha' },
    'where their work went, in that repo');
  assert.ok([...open.querySelectorAll('h4')].some((n) => n.textContent === 'Where their work went in alpha, last week'));
  assert.equal(h.doc.querySelector('#people-table tr.detail[data-group="o/beta"]'), null, 'the same person in beta stays closed');
  // A header sorts inside each section.
  [...h.doc.querySelectorAll<HTMLElement>('#people-table th')].find((th) => th.textContent === 'Person')!.click();
  assert.deepEqual(groupKeys(h, 'people-table', 'o/beta'), ['ann-example', 'bo-example', 'maint-one']);
  // The section caret collapses it, keeps its focus, and is remembered.
  const sectionCaret = () => h.doc.querySelector<HTMLButtonElement>('#people-table tr.repo-group[data-group="o/beta"] .caret')!;
  sectionCaret().focus();
  sectionCaret().click();
  assert.deepEqual(groupKeys(h, 'people-table', 'o/beta'), []);
  assert.equal(sectionCaret().getAttribute('aria-expanded'), 'false');
  assert.equal((h.doc.activeElement as HTMLElement).dataset.focus, 'group:o/beta');
  assert.deepEqual(stored(h, 'groupClosed'), ['o/beta']);
  sectionCaret().click();
  // The search applies inside sections; a repo's name shows its whole section.
  typeInto(h, peopleSearch(h), 'maint');
  assert.deepEqual(sections(h, 'people-table'), ['o/beta']);
  assert.deepEqual(groupKeys(h, 'people-table', 'o/beta'), ['maint-one']);
  assert.equal(h.doc.getElementById('people-matches')!.textContent, '1 of 4 people');
  typeInto(h, peopleSearch(h), 'alpha');
  assert.deepEqual(sections(h, 'people-table'), ['o/alpha']);
  assert.deepEqual(groupKeys(h, 'people-table', 'o/alpha'), ['ann-example', 'boss-one']);
  setChecked(h, groupBox(h), false);
  assert.equal(h.doc.querySelector('#people-table tr.repo-group'), null, 'ungrouped again');
  assert.equal(stored(h, 'peopleGroup'), false);
});

test('grouped Rankings ask each repo for its people and show that repo’s figures, sorted, totaled and searched', async () => {
  const perRepo = (repo: string, window: string): RepoPeople => ({
    repo, window, batch: false,
    people: repo === 'o/alpha'
      ? [rankRow('ann-example', { [window]: rank({ merged: 2, added: 30, removed: 1 }) }, { login: 'Ann-Example', name: 'Ann' }),
        rankRow('bo-example', { [window]: rank({ merged: 1, added: 500 }) })]
      : repo === 'o/beta' ? [rankRow('bo-example', { [window]: rank({ merged: 1, added: 9 }) })] : [],
  });
  const h = await setup({
    storage: { peopleWindow: '7d', peopleMode: 'rankings', peopleGroup: true },
    host: (cmd, args) => (cmd === 'get_people' ? people() : cmd === 'repo_detail' ? perRepo(String(args?.repo), String(args?.window)) : undefined),
  });
  keydown(h, '4', true);
  assert.equal(groupBox(h).checked, true, 'the saved choice');
  assert.deepEqual(hostCalls(h).filter((c) => c.cmd === 'repo_detail').map((c) => c.args), ['o/alpha', 'o/beta', 'o/gamma'].map((repo) => ({ repo, window: '7d' })));
  assert.match(h.doc.getElementById('rank-table')!.textContent!, /loading…/);
  await tick();
  assert.deepEqual(sections(h, 'rank-table'), ['o/alpha', 'o/beta']);
  assert.deepEqual(groupKeys(h, 'rank-table', 'o/alpha'), ['ann-example', 'bo-example'], 'most merged first');
  const head = h.doc.querySelector<HTMLTableRowElement>('#rank-table tr.repo-group[data-group="o/alpha"]')!;
  assert.deepEqual([head.cells[1]!.textContent, head.cells[3]!.textContent], ['3', '+530 −1'], 'Merged and Lines totals');
  [...h.doc.querySelectorAll<HTMLElement>('#rank-table th')].find((th) => th.textContent === 'Lines')!.click();
  assert.deepEqual(groupKeys(h, 'rank-table', 'o/alpha'), ['bo-example', 'ann-example']);
  // A person's caret in a section shows where their work went in that repo.
  h.doc.querySelector<HTMLButtonElement>('#rank-table tr.rank-row[data-group="o/beta"][data-key="bo-example"] .caret')!.click();
  assert.deepEqual(hostCalls(h).filter((c) => c.cmd === 'person_detail').at(-1)!.args, { login: 'bo-example', window: '7d', repo: 'o/beta' });
  assert.ok(h.doc.querySelector('#rank-table tr.detail[data-group="o/beta"]'));
  assert.equal(h.doc.querySelector('#rank-table tr.detail[data-group="o/alpha"]'), null, 'the same person in alpha stays closed');
  typeInto(h, peopleSearch(h), 'bo-ex');
  assert.deepEqual(sections(h, 'rank-table'), ['o/alpha', 'o/beta']);
  assert.deepEqual(groupKeys(h, 'rank-table', 'o/alpha'), ['bo-example']);
  assert.equal(h.doc.getElementById('people-matches')!.textContent, '1 of 2 people');
});

test('grouped Rankings keep their rows, open details and focus through a new People view, and show the new answers when they arrive', async () => {
  let polls = 0;
  const perRepo = (repo: string, window: string): RepoPeople => ({
    repo, window, batch: false,
    people: repo === 'o/alpha'
      ? [rankRow('ann-example', { [window]: rank({ merged: 2 + polls }) }), rankRow('bo-example', { [window]: rank({ merged: 1 }) })]
      : [],
  });
  const h = await setup({
    storage: { peopleWindow: '7d', peopleMode: 'rankings', peopleGroup: true },
    host: (cmd, args) => (cmd === 'get_people' ? people() : cmd === 'repo_detail' ? perRepo(String(args?.repo), String(args?.window))
      : cmd === 'person_detail' ? annDetail(String(args?.window)) : undefined),
  });
  keydown(h, '4', true);
  await tick();
  const caretOf = (key: string) => h.doc.querySelector<HTMLButtonElement>(`#rank-table tr.rank-row[data-group="o/alpha"][data-key="${key}"] .caret`)!;
  caretOf('ann-example').click();
  await tick();
  caretOf('bo-example').focus();
  const before = hostCalls(h).filter((c) => c.cmd === 'repo_detail').length;
  const head = () => h.doc.querySelector<HTMLTableRowElement>('#rank-table tr.repo-group[data-group="o/alpha"]')!;
  assert.equal(head().cells[1]!.textContent, '3');
  assert.match(head().title, /Co-authored, Active days and PRs reviewed do not add up and are left blank/);
  polls = 1;
  h.emit('craft:people', people());
  assert.deepEqual(groupKeys(h, 'rank-table', 'o/alpha'), ['ann-example', 'bo-example'], 'the earlier answer stays while the host is asked');
  assert.doesNotMatch(h.doc.getElementById('rank-table')!.textContent!, /loading…/);
  assert.ok(h.doc.querySelector('#rank-table tr.detail[data-group="o/alpha"] .work-tables'), 'the open detail keeps its tables');
  assert.equal((h.doc.activeElement as HTMLElement).dataset.focus, 'rank-caret:o/alpha|bo-example', 'the focus stays');
  assert.ok(hostCalls(h).filter((c) => c.cmd === 'repo_detail').length > before, 'each repo is asked again');
  await tick();
  assert.equal(head().cells[1]!.textContent, '4', 'the new answer replaces the earlier one');
  assert.equal((h.doc.activeElement as HTMLElement).dataset.focus, 'rank-caret:o/alpha|bo-example', 'and the focus is still there');
});

test('a repo search in Rankings finds the people that repo’s own figures list, co-authors included, and keeps them through a new view', async () => {
  const view = people();
  view.rankings.push(rankRow('cy-coauthor', { '7d': rank({ co_authored: 2, active_days: 1 }) }));
  const h = await setup({
    storage: { peopleWindow: '7d', peopleMode: 'rankings' },
    host: (cmd, args) => (cmd === 'get_people' ? view : cmd === 'repo_detail'
      ? { repo: String(args?.repo), window: String(args?.window), batch: false, people: args?.repo === 'o/beta' ? [rankRow('cy-coauthor', { '7d': rank({ co_authored: 2, active_days: 1 }) })] : [] }
      : undefined),
  });
  keydown(h, '4', true);
  assert.equal(hostCalls(h).filter((c) => c.cmd === 'repo_detail').length, 0, 'no search, no per-repo request');
  typeInto(h, peopleSearch(h), 'beta');
  assert.doesNotMatch(h.doc.getElementById('rank-table')!.textContent!, /Nobody matches/, 'not while the repos are asked');
  assert.match(h.doc.getElementById('rank-table')!.textContent!, /Looking up each repo’s people…/);
  assert.equal(h.doc.getElementById('people-matches')!.textContent, '', 'and no count yet');
  await tick();
  assert.deepEqual(rankKeys(h), ['cy-coauthor'], 'not in the Work figures, but in beta’s rankings');
  const count = h.doc.getElementById('people-matches')!.textContent;
  assert.equal(count, '1 of 4 people');
  h.emit('craft:people', view);
  assert.deepEqual(rankKeys(h), ['cy-coauthor'], 'no empty table while the host is asked again');
  assert.equal(h.doc.getElementById('people-matches')!.textContent, count);
  await tick();
  assert.deepEqual(rankKeys(h), ['cy-coauthor']);
});

// ───────────────────────────── track record ─────────────────────────────

const trackRow = (key: string, repo: string, over: Partial<TrackRow> = {}): TrackRow => ({
  key, login: key, name: null, repo, you: false, new_to_repo: false, level: 'not_enough', rule: `${key}: rule`,
  prs: 6, mature: 6, decided: 6, counted: 5, faults: 0, low: 0, high: 0.351, baseline: null, waiting: 1, pending: 0,
  clean: 5, landed: 5, maintainer_commits: 0, ci_ran: 0, ci_own: 0, first_activity: null, last_fault: null, recent_fault: null,
  events: [], ...over,
});
const trackEvent = (number: number, kind: string, fault: boolean, over: Partial<TrackEvent> = {}): TrackEvent => ({
  kind, fault, number, url: `https://github.com/o/beta/pull/${number}`, title: `Change ${number}`, at: '2026-10-10T00:00:00Z',
  rule: `rule for #${number}`, other: null, involves_you: false, ci_did_not_run: false, ...over,
});
const trackView = (): PeopleView => ({
  ...people(),
  track: {
    window_days: 60,
    rows: [
      trackRow('ux-one', 'o/beta', {
        level: 'untrusted', rule: 'Untrusted: 2 of 5 counted pull requests had a confirmed fault.', faults: 2, low: 0.14, high: 0.73,
        baseline: { rate: 0.05, faults: 1, counted: 20, scope: 'repo', authors: ['peer-a', 'peer-b'] }, recent_fault: '2026-10-15T00:00:00Z',
        events: [
          trackEvent(4, 'revert', true, { other: { number: 9, url: 'https://github.com/o/beta/pull/9', title: 'Revert', author: 'maint-one' } }),
          trackEvent(6, 'possible_follow_up', false),
        ],
      }),
      trackRow('ann-example', 'o/alpha', { login: 'Ann-Example', name: 'Ann', level: 'trusted', new_to_repo: true }),
      trackRow('bo-example', 'o/beta', { counted: 3, faults: 1, low: 0.078, high: 0.746 }),
      trackRow('me-example', 'o/alpha', { you: true, level: 'review' }),
    ],
  },
});
const trackKeys = (h: Harness) => [...h.doc.querySelectorAll<HTMLElement>('#track-table tr.track-row')].map((r) => r.dataset.key);
const trackSeg = (h: Harness) => h.doc.querySelector<HTMLElement>('#people-view .seg[data-pmode="track"]')!;

test('the Track record button shows only while the People view carries a Track record', async () => {
  const h = await peopleSetup();
  assert.equal(trackSeg(h).hidden, true, 'off in the config: no button');
  assert.equal(h.doc.getElementById('track-table'), null);
  h.emit('craft:people', trackView());
  assert.equal(trackSeg(h).hidden, false);
});

test('a Track record chosen earlier waits for a People view that carries one', async () => {
  const off = await setup({ storage: { peopleMode: 'track' }, host: (cmd) => (cmd === 'get_people' ? people() : undefined) });
  keydown(off, '4', true);
  assert.equal(trackSeg(off).hidden, true);
  assert.ok(off.doc.getElementById('people-table'), 'the Work view instead');
  assert.equal(off.doc.querySelector('#people-view .seg[data-pmode="work"]')!.getAttribute('aria-selected'), 'true');
});

test('the Track record lists rows in the host’s order with the viewer apart, and each level’s evidence', async () => {
  const h = await peopleSetup(trackView());
  trackSeg(h).click();
  assert.equal(stored(h, 'peopleMode'), 'track');
  assert.deepEqual(trackKeys(h), ['ux-one', 'ann-example', 'bo-example', 'me-example']);
  const rows = [...h.doc.querySelectorAll<HTMLElement>('#track-table tbody tr')];
  assert.equal(rows[3]!.className, 'you-head', 'the viewer’s row comes after a You heading');
  assert.match(rows[3]!.textContent!, /You: your own record/);
  assert.equal((h.doc.getElementById('people-window') as HTMLElement).hidden, true, 'the Track record has its own window');
  assert.equal((h.doc.getElementById('people-repo') as HTMLElement).hidden, false);
  assert.match(h.doc.getElementById('people-hint')!.textContent!, /confirmed faults read from GitHub fields/);
  const heads = [...h.doc.querySelectorAll<HTMLElement>('#track-table th')];
  assert.deepEqual(heads.map((th) => th.textContent), ['Person', 'Repo', 'Level', 'Counted', 'Faults', 'Rate', 'Clean merges', 'Maint. commits', 'Waiting', 'Pending']);
  heads.find((th) => th.textContent === 'Faults')!.click();
  assert.deepEqual(trackKeys(h), ['ux-one', 'ann-example', 'bo-example', 'me-example'], 'no header reorders the rows');
  const ux = h.doc.querySelector<HTMLTableRowElement>('#track-table tr.track-row[data-key="ux-one"]')!;
  const chip = ux.querySelector<HTMLElement>('.level')!;
  assert.equal(chip.textContent, 'Untrusted');
  assert.match(chip.title, /^Untrusted: 2 of 5/);
  assert.match(chip.title, /#4 Reverted \(#9 by maint-one\), 2026-10-10: rule for #4/);
  assert.match(ux.cells[2]!.textContent!, /fault 2026-10-15/, 'a recent fault shows a dated badge');
  assert.ok(ux.querySelector('.rate-bar .rate-band') && ux.querySelector('.rate-bar .rate-base'));
  assert.match(h.doc.querySelector('#track-table tr.track-row[data-key="ann-example"]')!.textContent!, /new to this repo/);
  assert.equal(h.doc.querySelector('#track-table tr.track-row[data-key="bo-example"] .rate-bar'), null, 'Not enough record shows no rate');
  assert.ok(h.doc.querySelector('#track-table tr.track-row[data-key="ann-example"] .rate-bar'), 'a level shows its rate');
  pick(h, 'people-repo', 'o/alpha');
  assert.deepEqual(trackKeys(h), ['ann-example', 'me-example'], 'the repo picker');
  pick(h, 'people-repo', '');
  // The config turns it off: the Work view comes back, and the choice stays.
  h.emit('craft:people', people());
  assert.equal(trackSeg(h).hidden, true);
  assert.ok(h.doc.getElementById('people-table'));
  assert.equal((h.doc.getElementById('people-window') as HTMLElement).hidden, false, 'the Work view’s window picker is back');
  assert.equal(stored(h, 'peopleMode'), 'track');
});

test('a Track record caret lists every fault and listed event with links, and keeps its focus and table through the clock', async () => {
  const h = await peopleSetup(trackView());
  trackSeg(h).click();
  const caretOf = () => h.doc.querySelector<HTMLButtonElement>('#track-table tr.track-row[data-key="ux-one"] .caret')!;
  caretOf().focus();
  caretOf().click();
  const open = h.doc.querySelector<HTMLElement>('#track-table tr.detail[data-key="ux-one"]')!;
  assert.deepEqual([...open.querySelectorAll('h4')].map((n) => n.textContent), ['Confirmed faults (1)', 'Listed, not counted (1)']);
  assert.match(open.textContent!, /pools 1 faults in 20 counted pull requests by peer-a, peer-b/);
  const links = [...open.querySelectorAll<HTMLElement>('.track-event.fault .link')];
  assert.deepEqual(links.map((l) => l.textContent), ['#4', '#9']);
  links[1]!.click();
  assert.deepEqual(h.calls.at(-1), { cmd: 'open_url', args: { url: 'https://github.com/o/beta/pull/9' } });
  const table = h.doc.getElementById('track-table');
  h.emit('craft:snapshot', snapshot());
  assert.ok(h.doc.getElementById('track-table') === table, 'a snapshot leaves the table alone');
  h.emit('craft:people', trackView());
  assert.equal((h.doc.activeElement as HTMLElement).dataset.focus, 'track-caret:o/beta|ux-one');
  assert.ok(h.doc.querySelector('#track-table tr.detail[data-key="ux-one"]'), 'still open after a new view');
  caretOf().click();
  assert.equal(h.doc.querySelector('#track-table tr.detail[data-key="ux-one"]'), null, 'a second click closes the caret');
  assert.equal(caretOf().getAttribute('aria-expanded'), 'false');
});

// ───────────────────────────── tabs ─────────────────────────────

test('the tabs are Downloads, PRs, Parity, People and My PRs, in that order, opening on Downloads', async () => {
  const h = await setup();
  assert.deepEqual([...h.doc.querySelectorAll<HTMLElement>('[data-view]')].map((b) => b.dataset.view), ['repos', 'prs', 'parity', 'people', 'mine']);
  assert.match(h.doc.querySelector('[data-view="repos"]')!.textContent!, /Downloads/);
  assert.equal(h.view(), 'repos');
  assert.equal(h.doc.querySelector('[data-view="repos"]')!.getAttribute('aria-selected'), 'true');
});

test('Downloads leads with the build, then its download columns', async () => {
  const keys = COLUMNS.map((c) => c.key);
  const first = keys.indexOf('latest_build');
  assert.equal(first, keys.indexOf('category') + 1, 'right after the repo\'s name and type');
  assert.deepEqual(keys.slice(first, first + 4), ['latest_build', 'latest_build_at', 'latest_build_rate', 'latest_build_downloads']);
  const h = await setup();
  const groups = [...h.doc.querySelectorAll('thead tr.groups th')].map((th) => th.textContent);
  assert.equal(groups.includes('Downloads'), true);
  assert.equal(groups[groups.indexOf('Downloads') + 1], 'Pipeline', 'unreleased work sits right after Downloads');
  assert.deepEqual(COLUMNS.filter((c) => c.group === 'Pipeline').map((c) => c.key), ['commits_since_build', 'pr_backlog']);
});

test('third-party repos stay on Downloads, tagged', async () => {
  const third = { repo: 'tangency-labs/solidcraft', stats: stats({ urgent: [issue(9, 70, false)] }), fetched_at: NOW };
  const h = await setup({ snap: snapshot([repo('alpha', {}), third]) });
  const row = h.doc.querySelector('tr[data-repo="tangency-labs/solidcraft"]')!;
  assert.equal(row.querySelector('.third-party')!.textContent, '3P');
});

test('keys move between the tabs and refresh follows the tab', async () => {
  const h = await setup();
  const key = (k: string) => h.doc.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: k, metaKey: true, bubbles: true }) as unknown as Event);
  key('2');
  assert.equal(h.view(), 'prs');
  key('r');
  assert.equal(h.calls.at(-1)!.cmd, 'refresh_prs');
  key('1');
  assert.equal(h.view(), 'repos');
  key('r');
  assert.equal(h.calls.at(-1)!.cmd, 'refresh_now');
});

test('a config problem shows on the PR tab as well', async () => {
  const h = await setup({ snap: { ...snapshot(), error: 'Config error: bad toml' }, storage: { view: 'prs' } });
  assert.equal(h.view(), 'prs');
  assert.match(h.doc.getElementById('banner')!.textContent!, /Config error/);
});

// ───────────────────────────── repo toggles ─────────────────────────────

test('the toggles sit beside the tabs, hide repos on Downloads, and are remembered', async () => {
  const fonts = repo('fonts', { urgency: 1, urgent: [issue(7, 30, false)], critical_issues: 2 }, { category: 'assets' });
  const third = { repo: 'tangency-labs/solidcraft', category: 'app' as const, stats: stats({}), fetched_at: NOW };
  const alpha = { ...repo('alpha', { open_prs: 3 }, { category: 'app' }), repo: 'storytold/alpha' };
  const h = await setup({ snap: snapshot([alpha, { ...fonts, repo: 'storytold/fonts' }, third]) });
  const toggle = (id: string) => h.doc.querySelector<HTMLElement>(`[data-kind="${id}"]`)!;
  assert.equal(h.doc.getElementById('repo-kinds')!.previousElementSibling!.getAttribute('role'), 'tablist');
  assert.equal(toggle('assets').getAttribute('aria-pressed'), 'true');
  assert.equal(h.rows().length, 3);

  toggle('assets').click();
  assert.equal(toggle('assets').getAttribute('aria-pressed'), 'false');
  assert.equal(h.rows().includes('orytold/fonts'), false);
  assert.match(h.doc.getElementById('tfoot')!.textContent!, /2 repos/);
  assert.equal(h.doc.getElementById('repo-count')!.textContent, '2');
  assert.deepEqual(JSON.parse(h.win.localStorage.getItem('hiddenKinds')!), ['assets']);

  toggle('third_party').click();
  assert.equal(h.rows().length, 1, 'only the first party app is left');
});

test('hiding everything says why, and saved toggles apply from the start', async () => {
  const h = await setup({ storage: { hiddenKinds: ['third_party'] } });
  assert.equal(h.doc.querySelector('[data-kind="third_party"]')!.getAttribute('aria-pressed'), 'false');
  assert.equal(h.doc.querySelector('tr[data-repo]'), null);
  assert.match(h.doc.getElementById('tbody')!.textContent!, /hidden by the toggles/);
});

test('People kind filters request exact combined figures and remove hidden repositories', async () => {
  const full = people();
  full.people[0]!.flow['7d']!['*'] = pflow({ merged: 9, closed_total: 9, median_merge_secs: 10800 });
  const scoped = structuredClone(full);
  scoped.items = scoped.items.filter((i) => i.repo === 'o/alpha');
  scoped.people[0]!.flow['7d']!['*'] = pflow({ merged: 3, closed_total: 3, median_merge_secs: 3600 });
  scoped.rankings[0]!.windows['7d']!.merged = 1;
  const h = await setup({
    snap: snapshot([repo('alpha', {}, { category: 'app' }), repo('beta', {}, { category: 'assets' })]),
    storage: { view: 'people', peopleWindow: '7d' },
    host: (cmd, args) => cmd === 'get_people' ? (Array.isArray(args?.repos) ? scoped : full) : undefined,
  });
  assert.match(personCell(h, 'ann-example', 1).textContent!, /^3(?: |$)/);
  assert.equal(personCell(h, 'ann-example', 5).textContent, '9');
  const toggle = h.doc.querySelector<HTMLElement>('[data-kind="assets"]')!;
  toggle.click();
  await tick();
  assert.deepEqual(h.calls.filter((c) => c.cmd === 'get_people').at(-1)!.args?.repos, ['o/alpha']);
  const picker = h.doc.getElementById('people-repo') as HTMLSelectElement;
  assert.deepEqual([...picker.options].map((o) => o.value), ['', 'o/alpha']);
  assert.match(personCell(h, 'ann-example', 1).textContent!, /^2(?: |$)/);
  assert.equal(personCell(h, 'ann-example', 5).textContent, '3');
  assert.equal(personCell(h, 'ann-example', 8).textContent, '1h');
  assert.ok(!personRows(h).includes('bo-example'));
  const reads = h.calls.filter((c) => c.cmd === 'get_people').length;
  h.emit('craft:people', full);
  assert.equal(personCell(h, 'ann-example', 5).textContent, '3');
  await tick();
  assert.equal(h.calls.filter((c) => c.cmd === 'get_people').length, reads + 1);
  assert.equal(personCell(h, 'ann-example', 5).textContent, '3');
  h.doc.querySelector<HTMLElement>('[data-pmode="rankings"]')!.click();
  assert.equal(rankCell(h, 'ann-example', 'Merged').textContent, '1');
  h.doc.querySelector<HTMLElement>('[data-pmode="work"]')!.click();
  toggle.click();
  await tick();
  assert.match(personCell(h, 'ann-example', 1).textContent!, /^3(?: |$)/);
  assert.equal(personCell(h, 'ann-example', 5).textContent, '9');
});

test('People ignores a scoped response after the hidden kind is restored', async () => {
  const full = people();
  const scoped = structuredClone(full);
  scoped.people[0]!.flow['7d']!['*'] = pflow({ merged: 77 });
  let release: (v: PeopleView) => void = () => {};
  const h = await setup({
    snap: snapshot([repo('alpha', {}, { category: 'app' }), repo('beta', {}, { category: 'assets' })]),
    storage: { view: 'people', peopleWindow: '7d' },
    host: (cmd, args) => cmd === 'get_people'
      ? (Array.isArray(args?.repos) ? new Promise<PeopleView>((resolve) => { release = resolve; }) : full)
      : undefined,
  });
  const toggle = h.doc.querySelector<HTMLElement>('[data-kind="assets"]')!;
  toggle.click();
  await tick();
  assert.match(h.doc.getElementById('people-main')!.textContent!, /Loading people/);
  toggle.click();
  await tick();
  assert.equal(personCell(h, 'ann-example', 5).textContent, '2');
  release(scoped);
  await tick();
  assert.equal(personCell(h, 'ann-example', 5).textContent, '2');
  const picker = h.doc.getElementById('people-repo') as HTMLSelectElement;
  assert.deepEqual([...picker.options].map((o) => o.value), ['', 'o/alpha', 'o/beta']);
});

test('People applies saved kind filters before its first data request', async () => {
  const scoped = people();
  scoped.items = scoped.items.filter((i) => i.repo === 'o/alpha');
  const h = await setup({
    snap: snapshot([repo('alpha', {}, { category: 'app' }), repo('beta', {}, { category: 'assets' })]),
    storage: { view: 'people', peopleWindow: '7d', hiddenKinds: ['assets'] },
    host: (cmd, args) => cmd === 'get_people'
      ? (Array.isArray(args?.repos) && args.repos.length === 0
        ? { ...scoped, items: [], people: [], rankings: [], repos: {}, main: {}, checked: {} } : scoped)
      : undefined,
  });
  assert.ok(h.calls.filter((c) => c.cmd === 'get_people').length > 0);
  for (const call of h.calls.filter((c) => c.cmd === 'get_people')) assert.deepEqual(call.args?.repos, ['o/alpha']);
  assert.ok(!personRows(h).includes('bo-example'));
  const picker = h.doc.getElementById('people-repo') as HTMLSelectElement;
  assert.deepEqual([...picker.options].map((o) => o.value), ['', 'o/alpha']);
  h.doc.querySelector<HTMLElement>('[data-kind="app"]')!.click();
  await tick();
  assert.deepEqual(h.calls.filter((c) => c.cmd === 'get_people').at(-1)!.args?.repos, []);
  assert.deepEqual(personRows(h), []);
  assert.deepEqual([...picker.options].map((o) => o.value), ['']);
});

test('People clears detail figures from the previous repository scope', async () => {
  const full = people();
  const scoped = structuredClone(full);
  scoped.items = scoped.items.filter((i) => i.repo === 'o/alpha');
  let release: (v: PersonDetail) => void = () => {};
  const h = await setup({
    snap: snapshot([repo('alpha', {}, { category: 'app' }), repo('beta', {}, { category: 'assets' })]),
    storage: { view: 'people', peopleWindow: '7d' },
    host: (cmd, args) => {
      if (cmd === 'get_people') return Array.isArray(args?.repos) ? scoped : full;
      if (cmd === 'person_detail') return Array.isArray(args?.repos)
        ? new Promise<PersonDetail>((resolve) => { release = resolve; }) : annDetail('7d');
      return undefined;
    },
  });
  caret(h, 'ann-example').click();
  await tick();
  assert.ok(h.doc.querySelector('#people-main .work-tables'));
  h.doc.querySelector<HTMLElement>('[data-kind="assets"]')!.click();
  await tick();
  assert.equal(h.doc.querySelector('#people-main .work-tables'), null);
  assert.match(h.doc.getElementById('people-main')!.textContent!, /Loading where their work went/);
  assert.deepEqual(h.calls.filter((c) => c.cmd === 'person_detail').at(-1)!.args?.repos, ['o/alpha']);
  release(annDetail('7d'));
  await tick();
  assert.ok(h.doc.querySelector('#people-main .work-tables'));
});

test('the toggles hide repos on the Parity tab and its badge too', async () => {
  const h = await setup({ snap: paritySnapshot() });
  const toggle = h.doc.querySelector<HTMLElement>('[data-kind="third_party"]')!;
  press(h, '3', true);
  assert.deepEqual(parityRows(h), ['gamma', 'alpha', 'gone']);
  toggle.click();
  assert.equal(h.doc.querySelector('#parity-rows tr[data-repo]'), null, 'every o/ repo is third party');
  assert.equal(h.doc.getElementById('parity-count')!.textContent, '');
  toggle.click();
  assert.deepEqual(parityRows(h), ['gamma', 'alpha', 'gone']);
  assert.equal(h.doc.getElementById('parity-count')!.textContent, '3');
});

test('the backlog marks estimates, preserves tiny ratios, and leaves unknown totals empty', async () => {
  const i = COLUMNS.findIndex((c) => c.key === 'pr_backlog');
  const h = await setup({ snap: snapshot([repo('alpha', { open_prs: 1, since_build: { commits: 300, basis: 'branched', from_sha: 'x' } })]) });
  const cell = () => h.row('alpha').cells[i]!.textContent;
  const foot = () => (h.doc.querySelector('#tfoot tr') as HTMLTableRowElement).cells[i]!.textContent;
  assert.equal(cell(), '~<0.01');
  assert.equal(foot(), '~<0.01');
  h.emit('craft:snapshot', snapshot([repo('alpha', { open_prs: 1, since_build: { commits: 300, basis: 'exact', from_sha: 'x' } })]));
  assert.equal(cell(), '<0.01');
  assert.equal(foot(), '<0.01');
  h.emit('craft:snapshot', snapshot([repo('alpha', { open_prs: 1, since_build: null })]));
  assert.equal(cell(), '—');
  assert.equal(foot(), '');
  h.emit('craft:snapshot', snapshot([]));
  assert.equal(foot(), '');
  h.emit('craft:snapshot', snapshot([repo('alpha', { open_prs: 0, since_build: { commits: 300, basis: 'exact', from_sha: 'x' } })]));
  assert.equal(cell(), '0');
  assert.equal(foot(), '0');
});

test('the backlog footer names the repos included in its ratio', async () => {
  const i = COLUMNS.findIndex((c) => c.key === 'pr_backlog');
  const h = await setup({ snap: snapshot([
    repo('alpha', { open_prs: 1, since_build: { commits: 1, basis: 'exact', from_sha: 'x' } }),
    repo('beta', { open_prs: 100, since_build: null }),
  ]) });
  const foot = (h.doc.querySelector('#tfoot tr') as HTMLTableRowElement).cells[i]!;
  assert.equal(foot.textContent, '1');
  assert.match(foot.title, /repos with known open PR and unreleased counts/);
});

test('Total DLs sits with the activity columns and only counts under All time', async () => {
  const i = COLUMNS.findIndex((c) => c.key === 'downloads_total');
  assert.equal(COLUMNS[i]!.group, RECENT);
  assert.equal(COLUMNS[i - 1]!.group, RECENT, 'beside the others, so the dropdown spans it');
  const h = await setup({ snap: snapshot([repo('alpha', { downloads_total: 1234 })]), storage: { window: '4h' } });
  const cell = () => h.row('alpha').cells[i]!.textContent;
  const foot = () => (h.doc.getElementById('tfoot')!.querySelector('tr') as HTMLTableRowElement).cells[i]!.textContent;
  assert.equal(cell(), '—');
  assert.equal(foot(), '');
  const picker = h.doc.querySelector<HTMLSelectElement>('.window-picker')!;
  picker.value = 'all';
  picker.dispatchEvent(new h.win.Event('change') as unknown as Event);
  assert.equal(cell(), '1,234');
  assert.equal(foot(), '1,234');
});

test('the config can turn the Downloads headings vertical, live, and it leaves text columns level', async () => {
  const h = await setup();
  const th = (label: string) => [...h.doc.querySelectorAll<HTMLElement>('thead tr.cols th')].find((n) => n.textContent === label)!;
  assert.equal(th('Build').classList.contains('vertical'), false, 'level by default');
  h.emit('craft:meta', { table_headings: { downloads: 'vertical', prs: 'horizontal' } });
  assert.ok(th('Build').classList.contains('vertical'));
  assert.ok(th('Build').querySelector('.vertical-label'));
  assert.equal(th('Repo').classList.contains('vertical'), false);
  assert.ok(h.doc.getElementById('table')!.classList.contains('vertical-headings'));
  h.emit('craft:meta', { table_headings: { downloads: 'horizontal', prs: 'vertical' } });
  assert.equal(th('Build').classList.contains('vertical'), false);
});
