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
    view: () => (['repos', 'prs'].find((v) => !doc.getElementById(`${v}-view`)!.hidden) ?? ''),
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
    stage: unread, files: [], notes: [], ...p,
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
  const cmds = h.calls.map((c) => c.cmd).filter((c) => !['get_meta', 'get_snapshot', 'get_pr_overview', 'window_ready'].includes(c));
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

// ───────────────────────────── tabs ─────────────────────────────

test('the tabs are Downloads and PRs, opening on Downloads', async () => {
  const h = await setup();
  assert.deepEqual([...h.doc.querySelectorAll<HTMLElement>('[data-view]')].map((b) => b.dataset.view), ['repos', 'prs']);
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
