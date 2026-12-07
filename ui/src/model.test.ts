import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sortEntries, manualOrder, orderedEntries, nextSort, dropIndex, MANUAL, versionKey, freshness, isStale, ago, compact, formatRate, buildRate, tokenStatus, prBacklog, formatRatio,
  totals, isRefreshing, isThirdParty, isRepoHidden, toggleKind, reorderVisible, defaultDir, value, windowById, WINDOWS, COLUMNS, COLUMN,
  displayValue, changedCells,
  SETTING_FIELDS, getSetting, withSetting, normalizeRepo, repoProblem, settingsProblems, relaunchChanges, tokenSourceNote,
  mainCiFailing, mainCiText, mainCiTip, mainCiUrl,
} from './model.ts';
import type { Activity, Config, MainCi, MainRun, MainWorkflow, RepoEntry, RepoStats, UrgentIssue } from './model.ts';

import { figurePct, formatPct, parityTip, parityUrl } from './model.ts';
import type { Figure, Parity } from './model.ts';
import {
  NOT_READ_YET, countText, fromTextTip, durationText, stateLabel, stateTip, firstRole, roleHeading, personFigures, peopleRows,
  nextPeopleSort, personRepos, stateBreakdown, waitsOn, heldCount, cachedText, recordsAge, rankRows, rankValue, nextRankSort,
  rankSortFor, PRODUCT, loadText, linesText, batchText, guessTip, workLead, repoFigures,
} from './model.ts';
import type { Flow, Given, Item, PeopleView, PersonResponse, PersonRow, Rank, RankRow, WorkState } from './model.ts';
import { blockerOf, heldTip, isHeld, mineRows, mineValue, myLogin, nextMineSort, replyTip, waitsText } from './model.ts';
import {
  searchWords, matchesSearch, personSearchFields, personMatches, matchText, peopleGroups, groupTotals, rankRowsOf, rankTotal,
  RANK_TOTALS_TIP,
} from './model.ts';
import {
  allGaps, areaStrip, audienceFigure, betaUnknownWhy, blocksLabel, changedAt, checklistSummary, dimsByDrag, docUrl, gapTotal, heatMeans, hoursText, kindSums,
  nextGapSort, parityBadge, parityNextSort, parityOrder, partText, reviewAgeDays, sourceUrl, sumText, whyMissing, NO_GAP_FILTER,
} from './model.ts';
import type { Area, Checklist, Dim, DocFile, Gap, Heat, Hours } from './model.ts';
import {
  LEVEL_LABELS, eventLabel, eventText, levelLabel, levelTip, pctText, peopleModeIn, peopleModeOf, trackBar, trackRows,
} from './model.ts';
import type { TrackEvent, TrackRecord, TrackRow } from './model.ts';

const entry = (repo: string, stats: Partial<RepoStats> | null, fetched_at: string | null = '2026-10-08T12:00:00Z'): RepoEntry =>
  ({ repo: `o/${repo}`, stats: stats as RepoStats | null, fetched_at });

const issue = (number: number, score: number, critical = false, created_at: string | null = null): UrgentIssue => ({
  number, score, critical, created_at, title: `#${number}`, url: '', updated_at: null, comments: 0, reactions: 0, labels: [], reasons: [],
});

const rows = [
  entry('b', { urgency: 10, latest_build: 'v0.10.0', last_commit_at: '2026-10-08T10:00:00Z' }),
  entry('a', { urgency: 50, latest_build: 'v0.9.0', last_commit_at: '2026-10-08T11:00:00Z' }),
  entry('c', null, null),
  entry('d', { urgency: 50, latest_build: 'v0.10.0-rc.2', last_commit_at: null }),
];

const names = (list: RepoEntry[]): string => list.map((e) => e.repo.slice(2)).join('');

test('numbers sort descending with ties by name, missing last', () => {
  assert.equal(names(sortEntries(rows, 'urgency', 'desc')), 'adbc');
  assert.equal(names(sortEntries(rows, 'urgency', 'asc')), 'badc');
});

test('sorting by an unknown column falls back to urgency', () => {
  assert.equal(names(sortEntries(rows, 'bogus', 'desc')), 'adbc');
});

test('sorting leaves its input alone', () => {
  const before = names(rows);
  sortEntries(rows, 'name', 'asc');
  manualOrder(rows, ['o/d']);
  assert.equal(names(rows), before);
});

test('versions sort semantically, prereleases below their release', () => {
  assert.equal(names(sortEntries(rows, 'latest_build', 'desc')), 'bdac');
  assert.deepEqual(versionKey('v0.10.0-rc.2'), [0, 10, 0, -1, 2]);
  assert.deepEqual(versionKey('V2'), [2, 0, 0, 0, 0]);
  assert.deepEqual(versionKey('1.2.3-beta'), [1, 2, 3, -1, 0]);
  assert.deepEqual(versionKey('nightly'), [-1]);
});

test('commits since the build read through to since_build', () => {
  const lagged = [
    entry('a', { since_build: { commits: 3, basis: 'exact', from_sha: 'x' } }),
    entry('b', { since_build: { commits: 40, basis: 'branched', from_sha: null } }),
    entry('c', { since_build: null }),
    entry('d', null, null),
  ];
  assert.equal(names(sortEntries(lagged, 'commits_since_build', 'desc')), 'bacd');
  assert.equal(value(lagged[2]!, 'commits_since_build'), null);
  assert.equal(totals(lagged).commits_since_build, 43);
});

test('PR backlog is open PRs per unreleased commit, never NaN', () => {
  assert.equal(prBacklog(6, 3), 2);
  assert.equal(prBacklog(4, 0), 4, 'nothing unreleased: the PR count');
  assert.equal(prBacklog(0, 0), 0);
  const rows = [
    entry('a', { open_prs: 2, since_build: { commits: 8, basis: 'exact', from_sha: 'x' } }),
    entry('b', { open_prs: 5, since_build: { commits: 0, basis: 'exact', from_sha: 'x' } }),
    entry('c', { open_prs: 9, since_build: null }),
  ];
  assert.equal(value(rows[0]!, 'pr_backlog'), 0.25);
  assert.equal(value(rows[1]!, 'pr_backlog'), 5);
  assert.equal(value(rows[2]!, 'pr_backlog'), null, 'unknown without a release comparison');
  assert.equal(names(sortEntries(rows, 'pr_backlog', 'desc')), 'bac');
  assert.equal(totals(rows).pr_backlog, 7 / 8, 'the ratio of the known rows\' totals');
  assert.deepEqual([0.333, 2.54, 12.4, 0].map(formatRatio), ['0.33', '2.5', '12', '0']);
  assert.deepEqual([1 / 300, 0.00001, 0.0099].map(formatRatio), ['<0.01', '<0.01', '<0.01']);
});

test('the backlog total stays unavailable without any comparable rows', () => {
  assert.equal(totals([entry('a', { open_prs: 9, since_build: null })]).pr_backlog, undefined);
  assert.equal(totals([]).pr_backlog, undefined);
});

test('the build download rate is downloads over the time out when they were counted', () => {
  const fetched = '2026-10-08T12:00:00Z';
  const built = (hoursAgo: number) => new Date(Date.parse(fetched) - hoursAgo * 3600e3).toISOString();
  const out = (latest_build_downloads: number, hoursAgo: number) => entry('x', { latest_build_downloads, latest_build_at: built(hoursAgo) }, fetched);
  assert.equal(buildRate(out(3600, 1)), 1);
  assert.equal(value(out(7200, 1), 'latest_build_rate'), 2);
  assert.equal(buildRate(out(0, 1)), 0, 'out, but no downloads yet');
  assert.equal(buildRate(entry('x', { latest_build_downloads: 0, latest_build_at: null }, fetched)), null, 'no build');
  assert.equal(buildRate(entry('x', null, fetched)), null, 'no stats');
  assert.equal(buildRate(entry('x', { latest_build_downloads: 5, latest_build_at: built(1) }, null)), null, 'never fetched');
  assert.equal(buildRate(out(5, 0)), null, 'no time out yet');
  assert.equal(buildRate(out(5, -1)), null, 'published after the fetch, by clock skew');
});

test('build download rates sort by speed across units, missing last', () => {
  const fetched = '2026-10-08T12:00:00Z';
  const dayAgo = '2026-10-07T12:00:00Z';
  const out = (repo: string, latest_build_downloads: number) => entry(repo, { latest_build_downloads, latest_build_at: dayAgo }, fetched);
  const e = [
    out('m', 8640), // 6.0/m
    out('s', 172800), // 2.0/s
    entry('none', { latest_build_downloads: 0, latest_build_at: null }, fetched),
    out('h', 120), // 5.0/h
    out('M', 86400 * 59 / 60), // 59.0/m, numerically above 2.0/s
    out('d', 3), // 3.0/d
    out('z', 0), // 0.0/d
  ];
  const order = (list: RepoEntry[]) => list.map((x) => x.repo.slice(2)).join(' ');
  assert.equal(defaultDir('latest_build_rate'), 'desc', 'fastest first on the first click');
  assert.equal(order(sortEntries(e, 'latest_build_rate', 'desc')), 's M m h d z none');
  assert.equal(order(sortEntries(e, 'latest_build_rate', 'asc')), 'z d h m M s none');
  assert.deepEqual(e.map((x) => { const r = buildRate(x); return r === null ? null : formatRate(r); }),
    ['6.0/m', '2.0/s', null, '5.0/h', '59.0/m', '3.0/d', '0.0/d']);
});

test('dates and names', () => {
  assert.equal(names(sortEntries(rows, 'last_commit_at', 'desc')), 'abcd');
  assert.equal(names(sortEntries(rows, 'name', 'asc')), 'abcd');
  assert.equal(names(sortEntries(rows, 'name', 'desc')), 'dcba');
  assert.equal(defaultDir('name'), 'asc');
  assert.equal(defaultDir('downloads_total'), 'desc');
  assert.equal(defaultDir('oldest_open_pr_at'), 'asc');
});

test('data age sorts by the exact fetch time, whatever the coarse label', () => {
  const at = [
    entry('a', {}, '2026-10-08T10:04:00Z'),
    entry('b', {}, '2026-10-08T10:05:00Z'),
    entry('c', null, null),
    entry('d', null, '2026-10-08T08:00:00Z'),
  ];
  const now = Date.parse('2026-10-08T12:00:00Z');
  assert.equal(ago(at[0]!.fetched_at, now), ago(at[1]!.fetched_at, now), '1 h 56 m and 1 h 55 m both read 1h');
  assert.equal(names(sortEntries(at, 'fetched', 'asc')), 'badc', 'ascending: youngest first');
  assert.equal(names(sortEntries(at, 'fetched', 'desc')), 'dabc');
  assert.equal(defaultDir('fetched'), 'desc', 'stalest first on the first click');
  assert.equal(COLUMNS[1]!.key, 'fetched');
});

test('names compare numerically and ignore case', () => {
  const e = [entry('app10', {}), entry('App2', {}), entry('app1', {})];
  assert.deepEqual(sortEntries(e, 'name', 'asc').map((x) => x.repo), ['o/app1', 'o/App2', 'o/app10']);
});

test('value is null for missing stats and fields, and for non-scalar fields', () => {
  assert.equal(value(entry('x', null), 'urgency'), null);
  assert.equal(value(entry('x', {}), 'urgency'), null);
  assert.equal(value(entry('x', { urgent: [] }), 'urgent'), null);
  assert.equal(value(entry('x', { urgency: 0 }), 'urgency'), 0);
  assert.equal(value({ repo: 'solo', stats: null, fetched_at: null }, 'name'), 'solo');
});

test('manual order follows the saved list, new repos last in config order', () => {
  assert.equal(names(manualOrder(rows, ['o/d', 'o/b'])), 'dbac');
  assert.equal(names(manualOrder(rows, ['o/gone', 'o/c'])), 'cbad');
  assert.equal(names(manualOrder(rows, [])), 'bacd');
});

test('the table order is manual or by column', () => {
  assert.equal(names(orderedEntries(rows, { key: MANUAL }, ['o/c', 'o/a'])), 'cabd');
  assert.equal(names(orderedEntries(rows, { key: 'urgency', dir: 'desc' }, ['o/c', 'o/a'])), 'adbc');
});

test('clicking a header flips its direction, or starts a new column at its default', () => {
  assert.deepEqual(nextSort({ key: 'urgency', dir: 'desc' }, 'urgency'), { key: 'urgency', dir: 'asc' });
  assert.deepEqual(nextSort({ key: 'urgency', dir: 'asc' }, 'urgency'), { key: 'urgency', dir: 'desc' });
  assert.deepEqual(nextSort({ key: 'urgency', dir: 'desc' }, 'name'), { key: 'name', dir: 'asc' });
  assert.deepEqual(nextSort({ key: MANUAL }, 'urgency'), { key: 'urgency', dir: 'desc' });
  assert.deepEqual(nextSort({ key: MANUAL }, 'oldest_open_pr_at'), { key: 'oldest_open_pr_at', dir: 'asc' });
});

test('a dragged row drops before the first row whose middle is below the pointer', () => {
  const mids = [10, 30, 50];
  assert.equal(dropIndex(mids, 0), 0);
  assert.equal(dropIndex(mids, 10), 1, 'exactly on a midpoint goes after it');
  assert.equal(dropIndex(mids, 29), 1);
  assert.equal(dropIndex(mids, 49), 2);
  assert.equal(dropIndex(mids, 99), 3, 'past the last row');
  assert.equal(dropIndex([], 5), 0);
});

test('freshness', () => {
  const now = Date.parse('2026-10-08T12:10:00Z');
  const snap = { stale_after_secs: 900, repos: [entry('a', {}), entry('b', {}, '2026-10-08T12:05:00Z')] };
  assert.deepEqual(freshness(snap, now), { oldest: Date.parse('2026-10-08T12:00:00Z'), stale: false });
  assert.equal(freshness(snap, now + 6 * 60_000).stale, true);
  assert.equal(freshness({ ...snap, repos: [...snap.repos, entry('x', null, null)] }, now).oldest, null);
  assert.equal(freshness({ stale_after_secs: 1, repos: [] }, now).stale, true);
});

test('a repo is stale once its data is older than the limit, or never fetched', () => {
  const now = Date.parse('2026-10-08T12:10:00Z');
  assert.equal(isStale(entry('a', {}), 600, now), false, 'exactly at the limit');
  assert.equal(isStale(entry('a', {}), 599, now), true);
  assert.equal(isStale(entry('a', null, null), 1e9, now), true);
});

test('a check that found nothing changed keeps old data current', () => {
  const now = Date.parse('2026-10-08T13:00:00Z');
  const checked = { ...entry('a', {}), checked_at: '2026-10-08T12:55:00Z' };
  assert.equal(isStale(entry('a', {}), 600, now), true, 'fetched an hour ago');
  assert.equal(isStale(checked, 600, now), false, 'checked five minutes ago');
  const snap = { stale_after_secs: 600, repos: [checked, entry('b', {}, '2026-10-08T12:52:00Z')] };
  assert.deepEqual(freshness(snap, now), { oldest: Date.parse('2026-10-08T12:52:00Z'), stale: false });
  // A check from before the fetch does not make the data current.
  const early = { ...entry('a', {}), checked_at: '2026-10-08T11:00:00Z' };
  assert.equal(isStale(early, 600, now), true);
  assert.equal(freshness({ stale_after_secs: 600, repos: [early] }, now).oldest, Date.parse('2026-10-08T12:00:00Z'));
});

test('formatting', () => {
  const now = Date.parse('2026-10-08T12:00:00Z');
  assert.equal(ago('2026-10-08T11:59:55Z', now), 'now');
  assert.equal(ago('2026-10-08T11:59:15Z', now), '45s');
  assert.equal(ago('2026-10-08T11:58:00Z', now), '2m');
  assert.equal(ago('2026-10-08T09:00:00Z', now), '3h');
  assert.equal(ago('2026-10-06T12:00:00Z', now), '2d');
  assert.equal(ago('2024-10-01T12:00:00Z', now), '2y');
  assert.equal(ago('2026-10-08T12:05:00Z', now), 'now', 'clock skew never goes negative');
  assert.equal(ago(null, now), '');
  assert.equal(compact(279524), '280k');
  assert.equal(compact(57247), '57.2k');
  assert.equal(compact(950), '950');
  assert.equal(compact(2_340_000), '2.3M');
  assert.equal(compact(null), '');
  assert.equal(formatRate(12.34), '12.3/s');
  assert.equal(formatRate(1), '1.0/s');
  assert.equal(formatRate(0.5), '30.0/m');
  assert.equal(formatRate(1 / 60), '1.0/m');
  assert.equal(formatRate(1 / 120), '30.0/h');
  assert.equal(formatRate(1 / 3600), '1.0/h');
  assert.equal(formatRate(1 / 7200), '12.0/d');
  assert.equal(formatRate(0), '0.0/d');
});

test('totals add the numeric columns', () => {
  assert.equal(totals(rows).urgency, 110);
  assert.equal(totals(rows).latest_build_rate, undefined, 'rates have no total');
  assert.equal(totals(rows).latest_build, undefined, 'versions have no total');
});

test('recent-activity columns follow the selected window', () => {
  const act = (commits: number, prs_merged: number, people = 0): Activity => ({ commits, prs_opened: 0, prs_merged, issues_opened: 0, people });
  const e = [
    entry('a', { recent: { '4h': act(5, 1, 2), '7d': act(9, 40), all: act(1234, 300, 12) } }),
    entry('b', { recent: { '4h': act(8, 2), '7d': act(8, 10) } }),
    entry('old', { commits_4h: 99 } as Partial<RepoStats>),
  ];
  const [a, b, old] = e as [RepoEntry, RepoEntry, RepoEntry];
  assert.equal(value(a, 'recent_commits'), 5, 'defaults to 4 h');
  assert.equal(value(a, 'recent_merged', '7d'), 40);
  assert.equal(value(a, 'recent_commits', '10m'), null, 'window not fetched yet');
  assert.equal(value(old, 'recent_commits'), null, 'cache from before windows');
  assert.equal(names(sortEntries(e, 'recent_commits', 'desc', '4h')), 'baold');
  assert.equal(names(sortEntries(e, 'recent_commits', 'desc', '7d')), 'abold');
  assert.equal(totals(e, '7d').recent_merged, 50);
  assert.equal(windowById('bogus').id, '4h');
  assert.equal(value(a, 'recent_people'), 2);
  assert.equal(value(a, 'recent_people', 'all'), 12, 'all time is just another window');
  assert.equal(value(b, 'recent_commits', 'all'), null, 'cache from before all time');
  assert.equal(names(sortEntries(e, 'recent_merged', 'desc', 'all')), 'abold');
  assert.equal(value(a, 'recent_commits', 'release'), null, 'no release');
  assert.deepEqual(WINDOWS.map((w) => w.id), ['10m', '30m', '1h', '4h', '12h', '1d', '7d', 'release', 'all']);
});

test('displayValue is the text each column shows', () => {
  const now = Date.parse('2026-10-08T12:00:00Z');
  const act: Activity = { commits: 1234, prs_opened: 0, prs_merged: 2, issues_opened: 0, people: 3 };
  const e = entry('app', {
    urgency: 100.4, critical_issues: 0, open_prs: 1234, open_issues: 2, last_commit_at: '2026-10-08T09:00:00Z', last_issue_at: null,
    recent: { '4h': act }, latest_build: 'v1.2.0', latest_build_prerelease: true, latest_build_downloads: 12345,
    since_build: { commits: 1500, basis: 'branched', from_sha: null },
  }, '2026-10-08T10:00:00Z');
  const shown = (key: string, x: RepoEntry = e, window = '4h') => displayValue(x, key, window, now);
  assert.equal(shown('name'), 'app');
  assert.equal(shown('fetched'), '2h');
  assert.equal(shown('urgency'), '100');
  assert.equal(shown('critical_issues'), '0');
  assert.equal(shown('open_prs'), '1,234');
  assert.equal(shown('last_commit_at'), '3h');
  assert.equal(shown('last_issue_at'), '—', 'a missing date');
  assert.equal(shown('recent_commits'), '1,234');
  assert.equal(shown('recent_commits', e, '7d'), '—', 'a window not fetched yet');
  assert.equal(shown('commits_since_build'), '~1,500', 'an estimated lag');
  assert.equal(shown('latest_build'), 'v1.2.0 PRE');
  assert.equal(shown('latest_build_downloads'), '12,345');
  const plain = entry('app', { latest_build: 'v1.2.0', latest_build_prerelease: false, since_build: { commits: 3, basis: 'exact', from_sha: 'x' } });
  assert.equal(shown('latest_build', plain), 'v1.2.0');
  assert.equal(shown('commits_since_build', plain), '3');
  assert.equal(shown('urgency', plain), '0', 'a stat the cache lacks');
  const bare = entry('app', { latest_build: null, since_build: null });
  assert.equal(shown('latest_build', bare), '—');
  assert.equal(shown('commits_since_build', bare), '—');
  assert.equal(shown('urgency', entry('app', null, null)), '—', 'no stats yet');
  assert.equal(shown('fetched', entry('app', null, null)), '—', 'never fetched');
  const hidden = { ...entry('app', null), inaccessible: true };
  assert.equal(shown('urgency', hidden), '', 'an inaccessible repo');
  assert.equal(shown('fetched', hidden), 'now', 'an inaccessible repo still shows when it was checked');
  assert.equal(shown('name', entry('app', null, null)), 'app');
  assert.equal(shown('category', { ...e, category: 'library' }), 'Library');
  assert.equal(shown('category', { ...entry('app', null, null), category: 'ci' }), 'CI', 'a type before the first fetch');
  assert.equal(shown('category', e), '—', 'a repo outside the list');
  const built = entry('app', { latest_build_downloads: 8640, latest_build_at: '2026-10-07T12:00:00Z' }, '2026-10-08T12:00:00Z');
  assert.equal(shown('latest_build_rate', built), '6.0/m');
  assert.equal(shown('latest_build_rate', bare), '—', 'no build');
  const backlog = entry('app', { open_prs: 5, since_build: { commits: 2, basis: 'exact', from_sha: 'x' } });
  assert.equal(shown('pr_backlog', backlog), '2.5', 'the ratio shows two significant decimals');
  assert.equal(shown('pr_backlog', bare), '—', 'no release comparison');
});

test('changedCells lists the columns whose shown text changed', () => {
  const now = Date.parse('2026-10-08T12:00:00Z');
  const act = (commits: number): Activity => ({ commits, prs_opened: 0, prs_merged: 0, issues_opened: 0, people: 1 });
  const base: Partial<RepoStats> = { urgency: 100.4, open_prs: 1, last_commit_at: '2026-10-08T09:00:00Z', recent: { '4h': act(1), '1d': act(1) } };
  const prev = entry('app', base);
  const next = (s: Partial<RepoStats>) => entry('app', { ...base, ...s });
  assert.deepEqual(changedCells(prev, prev, '4h', now + 60 * 60_000), [], 'an hour later, with the same data');
  assert.deepEqual(changedCells(prev, next({ open_prs: 2 }), '4h', now), ['open_prs']);
  assert.deepEqual(changedCells(prev, next({ last_commit_at: '2026-10-08T11:59:00Z' }), '4h', now), ['last_commit_at']);
  assert.deepEqual(changedCells(prev, next({ urgency: 100.2 }), '4h', now), [], 'urgency rounds to the same 100');
  assert.deepEqual(changedCells(prev, entry('app', base, '2026-10-08T11:00:00Z'), '4h', now), [], 'a new fetch time alone');
  assert.deepEqual(changedCells(undefined, next({ open_prs: 2 }), '4h', now), [], 'a repo new to the table');
  assert.deepEqual(changedCells(entry('app', null, null), next({ open_prs: 2 }), '4h', now), [], 'the first data for a repo');
  const other = next({ recent: { '4h': act(1), '1d': act(5) } });
  assert.deepEqual(changedCells(prev, other, '4h', now), [], 'a change in another window');
  assert.deepEqual(changedCells(prev, other, '1d', now), ['recent_commits'], 'the selected window');
  const filled = next({ open_prs: 2, recent: { '4h': act(1), '1d': act(1), '7d': act(9) } });
  assert.deepEqual(changedCells(prev, filled, '7d', now), ['open_prs'], 'a window read for the first time');
});

const mrun = (id: number, conclusion: string, r: Partial<MainRun> = {}): MainRun => ({
  run_id: 100 + id, conclusion, event: 'push', head_sha: `abcdef${id}0`, title: `Commit ${id}`, at: '2026-10-08T10:00:00Z',
  url: `https://github.com/o/a/actions/runs/${100 + id}`, ...r,
});
const wf = (id: number, ...runs: MainRun[]): MainWorkflow => ({ workflow_id: id, name: `W${id}`, path: `.github/workflows/w${id}.yml`, runs });
const ci = (workflows: MainWorkflow[]): MainCi => ({ branch: 'main', workflows, checked_at: '2026-10-08T12:00:00Z' });

test('the Main CI column counts the workflows whose latest result failed, sorts them first and adds them up', () => {
  assert.equal(mainCiFailing(null), null);
  assert.equal(mainCiFailing(ci([])), null, 'no result is not a pass');
  assert.equal(mainCiText(undefined), '—');
  assert.equal(mainCiText(ci([wf(1, mrun(1, 'success')), wf(2, mrun(2, 'neutral'))])), '✓ 2');
  const red = ci([wf(1, mrun(1, 'success')), wf(2, mrun(2, 'timed_out')), wf(3, mrun(3, 'startup_failure', { event: 'schedule' }))]);
  assert.equal(mainCiText(red), '✗ 2 of 3');
  assert.equal(mainCiText(ci([wf(1, mrun(1, 'action_required')), wf(2, mrun(2, 'stale'))])), '✗ 2 of 2', 'runs that did not pass');
  assert.equal(mainCiUrl('o/a', red), 'https://github.com/o/a/actions/runs/102');
  assert.equal(mainCiUrl('o/a', { ...ci([wf(1, mrun(1, 'success'))]), branch: 'trunk' }), 'https://github.com/o/a/actions?query=branch%3Atrunk');
  const withCi = (name: string, c: MainCi | null): RepoEntry => ({ ...entry(name, { urgency: 1 }), main_ci: c });
  const list = [withCi('green', ci([wf(1, mrun(1, 'success'))])), withCi('none', null), withCi('red', red), withCi('empty', ci([])), entry('old', { urgency: 1 })];
  assert.equal(defaultDir('main_ci'), 'desc');
  assert.deepEqual(sortEntries(list, 'main_ci', 'desc').map((e) => e.repo), ['o/red', 'o/green', 'o/empty', 'o/none', 'o/old'],
    'most failures first; no result, or a snapshot from before the column, last');
  assert.equal(value(list[2]!, 'main_ci'), 2);
  assert.equal(displayValue(list[2]!, 'main_ci', 'all', 0), '✗ 2 of 3', 'the shown text the highlight compares');
  assert.equal(displayValue(list[1]!, 'main_ci', 'all', 0), '—');
  assert.equal(totals(list).main_ci, 2);
  assert.equal(COLUMNS.at(-1)!.key, 'main_ci', 'at the right end of the table');
});

test('the Main CI hover lists each workflow, failures first, and each run of one that ran twice on a commit', () => {
  const at = (iso: string) => `at ${iso.slice(11, 16)}`;
  const dependabot: MainWorkflow = {
    workflow_id: 9, name: 'Dependabot Updates', path: 'dynamic/dependabot/dependabot-updates', runs: [
      mrun(9, 'success', { event: 'dynamic', head_sha: '0d34a58bee', title: 'github_actions in /. - Update #2', at: '2026-10-08T10:32:00Z' }),
      mrun(8, 'failure', { event: 'dynamic', head_sha: '0d34a58bee', title: 'cargo in /. - Update #1', at: '2026-10-08T10:39:00Z' }),
    ],
  };
  const both = ci([wf(1, mrun(1, 'success')), dependabot]);
  assert.equal(mainCiText(both), '✗ 1 of 2', 'one failed run fails its workflow');
  assert.deepEqual(mainCiTip(both, at).split('\n'), [
    'Latest result of each workflow on main; canceled and skipped runs are left out.',
    '✗ Dependabot Updates: 1 of 2 runs failed (dynamic; 0d34a58)',
    '    ✓ success: github_actions in /. - Update #2 (at 10:32)',
    '    ✗ failure: cargo in /. - Update #1 (at 10:39)',
    '✓ W1: success (push; at 10:00; abcdef1)',
    'Checked at 12:00.',
  ]);
  assert.equal(mainCiUrl('o/a', both), 'https://github.com/o/a/actions/runs/108', 'the failed run');
  assert.equal(mainCiTip(ci([wf(2, mrun(2, 'timed_out', { at: null }))]), at).split('\n')[1], '✗ W2: timed out (push; time unknown; abcdef2)');
  assert.match(mainCiTip(ci([]), at), /No completed workflow run on main in the last 30 days/);
  assert.equal(mainCiTip(ci([]), at).split('\n')[1], 'Checked at 12:00.', 'an empty result shows when it was read');
  assert.match(mainCiTip(null, at), /not been read yet/);
  const error = 'GitHub HTTP 403: forbidden';
  assert.equal(mainCiTip(null, at, error), `The last read of the workflow runs failed: ${error}`);
  assert.deepEqual(mainCiTip(ci([]), at, error).split('\n').slice(1), ['Checked at 12:00.', `The last read of the workflow runs failed: ${error}`]);
  assert.equal(mainCiTip(both, at, error).split('\n').at(-1), `The last read of the workflow runs failed: ${error}`, 'after the held result');
});

test('a row is refreshing while its repo is being fetched or queued', () => {
  assert.equal(isRefreshing({ fetching: 'o/a', requested: ['o/b'] }, 'o/a'), true);
  assert.equal(isRefreshing({ fetching: 'o/a', requested: ['o/b'] }, 'o/b'), true);
  assert.equal(isRefreshing({ fetching: 'o/a', requested: ['o/b'] }, 'o/c'), false);
  assert.equal(isRefreshing({}, 'o/a'), false, 'a snapshot from an older build');
  assert.equal(isRefreshing({ fetching: 'o/b', requested: ['o/a'] }, 'O/A'), true, 'queued before a save respelled it');
  assert.equal(isRefreshing({ fetching: 'o/b', requested: [] }, 'O/B'), true, 'fetched before a save respelled it');
});

test('token status', () => {
  assert.deepEqual(tokenStatus(null), { text: '', title: '', bad: false });
  assert.deepEqual(tokenStatus(undefined), { text: '', title: '', bad: false });
  assert.equal(tokenStatus({ source: '$GITHUB_TOKEN', rejected: false }).text, 'Token: $GITHUB_TOKEN');
  assert.equal(tokenStatus({ source: '$GITHUB_TOKEN', rejected: false }).bad, false);
  assert.deepEqual(
    { ...tokenStatus({ source: 'config', rejected: true }), title: '' },
    { text: 'Token rejected (config)', title: '', bad: true },
  );
  assert.equal(tokenStatus({ source: null, rejected: false }).text, 'No GitHub token');
  assert.equal(tokenStatus({ source: null, rejected: false }).bad, true);
});

// ───────────────────────────── parity ─────────────────────────────

const figure = (pct: number, extra: Partial<Extract<Figure, { state: 'ok' }>> = {}): Figure => ({
  state: 'ok', pct, low: null, high: null, label: 'Feature breadth', text: `~${pct}%`, kind: 'estimated', basis: 'estimated',
  path: 'ROADMAP.md', line: 7, from: null, ...extra,
});

const unread = { state: 'absent', why: 'Not read yet' } as const;

const parity = (p: Partial<Parity> = {}): Parity => ({
  version: 1, commit: 'c0ffee', roadmap_oid: 'r1', parity_doc: true, na: null, breadth: figure(80), ready: figure(50),
  last_reviewed: '2026-10-10', breadth_alts: [], menu_breadth: unread, menu_hint: null, mainstream: unread, essentials: unread,
  to_alpha: unread, to_beta: unread, to_full: unread, stage: unread, files: [], notes: [],
  breadth_links: [], reviewed: null, dims: [], heat: [], dims_total: unread, top_drag: unread, areas: [], areas_total: unread,
  area_alts: [], area_weight_sum: null, area_weights_why: null, gaps: [], checklists: [], docs: [],
  gap_totals: { beta: null, partial: null, alpha: 0, alpha_none: false, stated: unread, ids_stable: false, form: '', beta_unknown: true },
  ...p,
});

test('parity columns sort by percentage with missing numbers last, and have no total', () => {
  const absent: Figure = { state: 'absent', why: 'No ROADMAP.md at HEAD' };
  const list: RepoEntry[] = [
    { ...entry('a', {}), parity: parity({ ready: figure(61) }) },
    { ...entry('b', {}), parity: parity({ breadth: figure(81.1), ready: absent }) },
    { ...entry('c', {}), parity: null },
    { ...entry('d', {}), parity: parity({ ready: figure(70) }) },
  ];
  assert.equal(defaultDir('parity_ready'), 'desc');
  assert.equal(names(sortEntries(list, 'parity_ready', 'desc')), 'dabc');
  assert.equal(names(sortEntries(list, 'parity_ready', 'asc')), 'adbc');
  assert.equal(names(sortEntries(list, 'parity_breadth', 'desc')), 'badc');
  assert.equal(value(list[1]!, 'parity_breadth'), 81.1);
  assert.equal(value(list[1]!, 'parity_ready'), null);
  assert.equal(value(list[2]!, 'parity_ready'), null, 'not read yet');
  assert.equal(figurePct({ state: 'unreadable', why: 'x', raw: 'most', path: 'ROADMAP.md', line: 3 }), null);
  const t = totals(list);
  assert.equal(t.parity_ready, undefined, 'percentages are not summed');
  assert.equal(t.parity_breadth, undefined);
  assert.equal(formatPct(76.96), '77%');
  assert.equal(formatPct(81.1), '81.1%');
});

test('a parity tooltip gives the row, its basis and the review date, or why there is no number', () => {
  const ok = parity({
    ready: figure(75, { label: 'Feature depth (weighted by use)', text: '~75%', kind: 'estimated', from: 'Feature depth row (no Ready for real work row)' }),
    breadth: figure(88, { text: '~88%', kind: 'measured in part: menus 348/375', basis: 'partly' }),
  });
  assert.equal(parityTip(ok, 'breadth'), [
    'Feature breadth: ~88%', 'Partly measured · measured in part: menus 348/375',
    'ROADMAP.md last reviewed 2026-10-10', 'Click to open docs/target-app-parity.md on GitHub',
  ].join('\n'));
  assert.match(parityTip(ok, 'ready'), /^Feature depth \(weighted by use\): ~75%\nEstimated · estimated\nSource: Feature depth row \(no Ready for real work row\)\n/);
  const bad = parity({
    parity_doc: false, last_reviewed: null,
    breadth: { state: 'unreadable', why: 'No percentage in the Value cell of Feature breadth', raw: 'most of it', path: 'ROADMAP.md', line: 9 },
  });
  assert.equal(parityTip(bad, 'breadth'), [
    'No percentage in the Value cell of Feature breadth', 'ROADMAP.md line 9: most of it',
    'ROADMAP.md has no Last reviewed date', 'Click to open ROADMAP.md on GitHub',
  ].join('\n'));
  const why = 'No ROADMAP.md or docs/target-app-parity.md at HEAD';
  const none = parity({ roadmap_oid: null, parity_doc: false, na: why, breadth: { state: 'absent', why } });
  assert.equal(parityTip(none, 'breadth'), why);
  assert.equal(parityTip(null, 'breadth'), 'Not read yet');
  const tap = 'docs/target-app-parity.md';
  const fromTap = parity({
    roadmap_oid: null, last_reviewed: null, breadth: figure(88, { path: tap, line: 5 }), ready: figure(60, { path: tap, line: 6 }),
    files: [{ path: tap, oid: 't1', reviewed: '2026-10-12', updated: null, generated: null, target: null, date_lines: 1, line: 3, why: null, commit_date: null, commit: null }],
  });
  assert.equal(parityTip(fromTap, 'breadth'), [
    'Feature breadth: ~88%', 'Estimated · estimated', `${tap} last reviewed 2026-10-12`, `Click to open ${tap} on GitHub`,
  ].join('\n'), 'a figure from the parity document gives that document\'s review date');
  assert.match(parityTip({ ...fromTap, files: [] }, 'ready'), new RegExp(`\n${tap} has no Last reviewed date\n`));
  const tapAbsent = { ...fromTap, ready: { state: 'absent', why: 'No Ready for real work row' } as const };
  assert.equal(parityTip(tapAbsent, 'ready'), [
    'No Ready for real work row', `${tap} last reviewed 2026-10-12`, `Click to open ${tap} on GitHub`,
  ].join('\n'), 'an absent figure without a ROADMAP.md gives the parity document\'s review date');
});

test('a parity cell links to the parity document at the commit read, else to its ROADMAP.md row', () => {
  const p = parity();
  assert.equal(parityUrl('o/app', p, p.breadth), 'https://github.com/o/app/blob/c0ffee/docs/target-app-parity.md');
  const roadmapOnly = parity({ parity_doc: false });
  assert.equal(parityUrl('o/app', roadmapOnly, roadmapOnly.breadth), 'https://github.com/o/app/blob/c0ffee/ROADMAP.md?plain=1#L7');
  const absent: Figure = { state: 'absent', why: 'x' };
  assert.equal(parityUrl('o/app', roadmapOnly, absent), 'https://github.com/o/app/blob/c0ffee/ROADMAP.md');
  assert.equal(parityUrl('o/app', parity({ parity_doc: false, roadmap_oid: null }), absent), null);
  assert.equal(parityUrl('o/app', parity({ commit: null }), absent), 'https://github.com/o/app/blob/HEAD/docs/target-app-parity.md');
});

// ───────────────────────────── parity tab ─────────────────────────────

const hours = (lo: number, hi: number): Hours => ({ lo, hi, approx: false, basis: null, note: null, raw: `${lo}–${hi} h`, counted_in: null });
const at = (line: number) => ({ path: 'docs/gaps.md', line });

const gap = (id: string, g: Partial<Gap> = {}): Gap => ({
  key: id, id, rank: 0, group: null, title: `Gap ${id}`, alpha: 'no', beta: 'no', blocks_src: null, scope_note: null, priority: null,
  kinds: [], hours: unread, counted_in: null, doc: null, workstream: null, src: at(3), detail_src: null, detail: null, closed: false,
  paired_with: [], issues: [], ...g,
});

const doc = (path: string, d: Partial<DocFile> = {}): DocFile => ({
  path, oid: `${path}-oid`, reviewed: null, updated: null, generated: null, target: null, date_lines: 1, line: 1, why: null,
  commit_date: null, commit: null, ...d,
});

const app = (name: string, p: Partial<Parity> | null, extra: Partial<RepoEntry> = {}): RepoEntry =>
  ({ repo: `o/${name}`, stats: null, fetched_at: null, parity: p && parity(p), ...extra });

test('the Apps rows put repos without parity documents last, then sort with missing values last', () => {
  const rows = [
    app('none', { na: 'No ROADMAP.md', ready: { state: 'absent', why: 'No ROADMAP.md' } }),
    app('low', { ready: figure(30) }),
    app('unread', null),
    app('blank', { ready: unread }),
    app('high', { ready: figure(70), mainstream: figure(90) }),
    app('gone', { ready: figure(99) }, { inaccessible: true }),
  ];
  const order = (key: string, dir: 'asc' | 'desc', audience: 'full' | 'mainstream' = 'full') =>
    parityOrder(rows, { key, dir }, audience).map((e) => e.repo.slice(2));
  assert.deepEqual(order('ready', 'desc'), ['high', 'low', 'blank', 'gone', 'none', 'unread']);
  assert.deepEqual(order('ready', 'asc'), ['low', 'high', 'blank', 'gone', 'none', 'unread'], 'missing values stay last');
  assert.deepEqual(order('ready', 'desc', 'mainstream').slice(0, 3), ['high', 'blank', 'low'], 'only high has a Mainstream figure');
  assert.deepEqual(order('app', 'asc'), ['blank', 'high', 'low', 'gone', 'none', 'unread']);
  assert.deepEqual(parityNextSort({ key: 'ready', dir: 'desc' }, 'ready'), { key: 'ready', dir: 'asc' });
  assert.deepEqual(parityNextSort({ key: 'ready', dir: 'desc' }, 'to_beta'), { key: 'to_beta', dir: 'asc' }, 'fewest hours first');
  assert.deepEqual(parityNextSort({ key: 'ready', dir: 'desc' }, 'breadth'), { key: 'breadth', dir: 'desc' });
});

test('All gaps orders by blocking band, then rank across apps, and filters', () => {
  const rows = [
    app('a', { gaps: [
      gap('A1', { rank: 1, beta: 'yes', hours: { state: 'ok', v: hours(10, 20), src: at(5) }, kinds: ['feature'] }),
      gap('A2', { rank: 2, alpha: 'yes' }),
      gap('A3', { rank: 3, closed: true }),
      gap('A4', { group: 'Later', kinds: ['codec', 'performance'] }),
    ] }),
    app('b', { gaps: [
      gap('B1', { rank: 1, beta: 'yes', hours: { state: 'ok', v: hours(40, 80), src: at(5) }, title: 'Color management' }),
      gap('B2', { rank: 2, beta: { partial: 'the CMYK half' } }),
    ] }),
    app('c', { na: 'No ROADMAP.md or docs/target-app-parity.md at HEAD', gaps: [gap('C1', { alpha: 'yes' })] }),
  ];
  const ids = (list: Gap[]) => list.map((g) => g.id);
  assert.deepEqual(ids(allGaps(rows)), ['A2', 'B1', 'A1', 'B2', 'A4'], 'alpha, beta by rank then hours, part, the rest; closed hidden');
  assert.deepEqual(ids(allGaps(rows, { ...NO_GAP_FILTER, hideClosed: false })), ['A2', 'B1', 'A1', 'B2', 'A3', 'A4']);
  assert.deepEqual(ids(allGaps(rows, { ...NO_GAP_FILTER, betaOnly: true })), ['B1', 'A1']);
  assert.deepEqual(ids(allGaps(rows, { ...NO_GAP_FILTER, repo: 'o/b' })), ['B1', 'B2']);
  assert.deepEqual(ids(allGaps(rows, { ...NO_GAP_FILTER, kind: 'other' })), ['A2', 'B1', 'B2']);
  assert.deepEqual(ids(allGaps(rows, { ...NO_GAP_FILTER, minHours: 30 })), ['B1']);
  assert.deepEqual(ids(allGaps(rows, { ...NO_GAP_FILTER, text: 'color' })), ['B1']);
  assert.deepEqual(ids(allGaps(rows, NO_GAP_FILTER, { key: 'hours', dir: 'desc' })).slice(0, 2), ['B1', 'A1']);
  assert.deepEqual(ids(allGaps(rows, NO_GAP_FILTER, { key: 'hours', dir: 'desc' })), ['B1', 'A1', 'A2', 'A4', 'B2'], 'gaps without hours last');
  assert.deepEqual(ids(allGaps(rows, NO_GAP_FILTER, { key: 'hours', dir: 'asc' })), ['A1', 'B1', 'A2', 'A4', 'B2'], 'gaps without hours last');
  assert.deepEqual(ids(allGaps(rows, NO_GAP_FILTER, { key: 'rank', dir: 'desc' })), ['A2', 'B2', 'A1', 'B1', 'A4'], 'unranked last');
  assert.deepEqual(nextGapSort(null, 'hours'), { key: 'hours', dir: 'desc' });
  assert.deepEqual(nextGapSort({ key: 'hours', dir: 'desc' }, 'hours'), { key: 'hours', dir: 'asc' });
  assert.equal(nextGapSort({ key: 'hours', dir: 'asc' }, 'hours'), null, 'the third click restores the default order');
  assert.deepEqual(nextGapSort(null, 'app'), { key: 'app', dir: 'asc' });
  assert.equal(parityBadge(rows), 3, 'A1, A2 and B1 block; closed, partial and n/a gaps do not count');
});

test('gap sums leave out closed gaps and add no hours twice for a gap counted inside another', () => {
  const ok = (lo: number, hi: number) => ({ state: 'ok' as const, v: hours(lo, hi), src: at(4) });
  const gaps = allGaps([
    app('a', { gaps: [
      gap('G1', { hours: ok(10, 20), kinds: ['feature'] }),
      gap('G2', { hours: ok(5, 5), kinds: ['feature'], counted_in: 'G1' }),
      gap('G3', { kinds: ['feature', 'codec'] }),
      gap('G4', { hours: ok(100, 100), closed: true }),
    ] }),
    app('b', { gaps: [gap('G5', { hours: ok(1, 2), kinds: ['codec'] })] }),
  ]);
  assert.deepEqual(gapTotal(gaps), { count: 3, lo: 11, hi: 22, unknown: 1 });
  assert.deepEqual(kindSums(gaps), [
    { kind: 'feature', count: 3, lo: 10, hi: 20, unknown: 1, apps: 1 },
    { kind: 'codec', count: 2, lo: 1, hi: 2, unknown: 1, apps: 2 },
  ]);
  assert.equal(hoursText(hours(1200, 1500)), '1,200–1,500 h');
  assert.equal(hoursText(hours(3, 3)), '3 h');
  assert.equal(hoursText(null), '—');
  assert.equal(sumText({ count: 3, lo: 10, hi: 20, unknown: 1 }), '10–20 h + 1 unestimated');
  assert.equal(sumText({ count: 2, lo: 0, hi: 0, unknown: 2 }), 'hours unknown');
  assert.equal(sumText({ count: 0, lo: 0, hi: 0, unknown: 0 }), '0 h', 'no gaps add no hours');
  assert.equal(partText({ count: 3, lo: 10, hi: 1200, unknown: 1 }), 'part of 3 gaps (up to 1,200 h, 1 unestimated)');
  assert.equal(partText({ count: 2, lo: 4, hi: 8, unknown: 0 }), 'part of 2 gaps (up to 8 h)');
  assert.equal(partText({ count: 2, lo: 0, hi: 0, unknown: 2 }), 'part of 2 gaps (hours unknown)');
});

test('the audience picker reads the readiness figure of its audience', () => {
  const p = parity({ ready: figure(50), mainstream: figure(70), essentials: figure(90) });
  assert.equal(figurePct(audienceFigure(p, 'full')), 50);
  assert.equal(figurePct(audienceFigure(p, 'mainstream')), 70);
  assert.equal(figurePct(audienceFigure(p, 'essentials')), 90);
});

test('a gap flag says what it blocks', () => {
  assert.deepEqual(blocksLabel(gap('x', { alpha: 'yes' })), { text: 'A', title: 'Blocks alpha' });
  assert.deepEqual(blocksLabel(gap('x', { alpha: { partial: 'import' } })), { text: 'A part', title: 'Blocks alpha in part: import' });
  assert.deepEqual(blocksLabel(gap('x', { beta: 'yes', scope_note: 'Windows only' })), { text: 'B', title: 'Blocks beta (Windows only)' });
  assert.equal(blocksLabel(gap('x', { beta: { partial: 'export' } })).text, 'B part');
  assert.deepEqual(blocksLabel(gap('x', { beta: 'unknown' })), { text: '', title: 'The document does not say whether this blocks beta' });
  assert.deepEqual(blocksLabel(gap('x')), { text: '', title: 'Does not block beta' });
});

test('the checklist cell sums each kind of machine checklist', () => {
  const counts = (name: string, pct: number | null) =>
    ({ name, done: 0, partial: 0, missing: 0, excluded: 0, ahead: 0, not_measured: 0, unrecognized: 0, pct });
  const tiered: Checklist = { kind: 'tiered', path: 'parity/features.toml', tiers: [counts('P0', 98.4), counts('P1', 95), counts('untiered', 10)], overall: 96, rows: [], more: 0 };
  const presence: Checklist = { kind: 'presence', path: 'docs/menus.md', total: { state: 'ok', v: { done: 97, total: 100 }, src: { path: 'docs/menus.md', line: 2 } }, groups: [], missing: [], more: 0 };
  const status: Checklist = { kind: 'status', path: 'docs/scorecard.md', groups: [], overall: 75, rows: [], more: 0 };
  assert.deepEqual(checklistSummary(parity({ checklists: [tiered] })), { text: 'P0 98 · P1 95', title: 'parity/features.toml: 96% overall' });
  assert.equal(checklistSummary(parity({ checklists: [presence] })).text, '97% menus');
  assert.equal(checklistSummary(parity({ checklists: [presence, status] })).text, 'menus 97% · scorecard 75%');
  assert.deepEqual(checklistSummary(parity()), { text: '—', title: 'No machine checklist in this repo' });
});

test('the area strip widens each area by its weight and fills it to its ready', () => {
  const score = (value: number) => ({ state: 'ok' as const, v: { kind: 'pct' as const, value, approx: false, low: null, high: null, basis: 'estimated' as const, raw: `${value}%`, note: null, computed: false }, src: { path: 'ROADMAP.md', line: 9 } });
  const area = (name: string, weight: number | null, ready: number, a: Partial<Area> = {}): Area => ({
    name, full_name: name, key: name.toLowerCase(), weight, weight_src: null, breadth: unread, ready: score(ready), ready_from: null,
    hours: unread, missing: [], more: 0, chips_from: 'none', raw_gaps: '', gaps_header: null, unweighted: false, dup_lines: [],
    conflict: null, kind: '', doc: null, counts: null, src: { path: 'ROADMAP.md', line: 9 }, shortfall: null, ...a,
  });
  const strip = areaStrip(parity({ areas: [area('Text', 1, 40), area('Paths', 3, 80), area('Plugins', 5, 10, { unweighted: true })] }));
  assert.deepEqual(strip.map((s) => [s.name, s.width, s.fill]), [['Paths', 75, 80], ['Text', 25, 40]], 'heaviest first; unweighted left out');
  assert.match(strip[0]!.tip, /Weight 3 of 4/);
  const equal = areaStrip(parity({ areas: [area('Text', null, 40), area('Paths', null, 80)] }));
  assert.deepEqual(equal.map((s) => s.width), [50, 50]);
  assert.match(equal[0]!.tip, /equal widths/);
  const breadthOnly = areaStrip(parity({ areas: [area('Text', 1, 0, { ready: unread, breadth: score(90) })] }));
  assert.equal(breadthOnly[0]!.fill, null, 'breadth does not stand in for ready');
  assert.deepEqual(areaStrip(parity()), []);
});

test('unknown beta blockers say why', () => {
  const gapsDoc = [doc('docs/gaps.md')];
  assert.equal(betaUnknownWhy(parity()), 'No docs/gaps.md at HEAD');
  assert.equal(betaUnknownWhy(parity({ files: gapsDoc })), 'No gaps read from docs/gaps.md');
  assert.equal(betaUnknownWhy(parity({ files: gapsDoc, gaps: [gap('G1', { beta: 'unknown' })] })), 'docs/gaps.md does not say which gaps block beta');
});

test('review age, last change, dimension means and source links', () => {
  const now = Date.parse('2026-10-18T12:00:00Z');
  assert.equal(reviewAgeDays(parity({ reviewed: '2026-10-01' }), now), 17);
  assert.equal(reviewAgeDays(parity(), now), null);
  const files = [doc('ROADMAP.md', { commit_date: '2026-10-17T09:00:00Z' }), doc('docs/gaps.md', { commit_date: '2026-10-18T08:00:00Z' }), doc('docs/ui-parity.md')];
  assert.equal(changedAt(parity({ files })), '2026-10-18T08:00:00Z');
  assert.equal(changedAt(parity({ files: [doc('ROADMAP.md')] })), null, 'last commits not read');
  assert.equal(changedAt(parity({ files: [] })), null, 'no parity documents');
  assert.equal(changedAt(null), null, 'no parity');
  assert.equal(changedAt(parity({ files: [doc('ROADMAP.md', { commit_date: '2026-10-18T08:00:00Z' }), doc('docs/gaps.md', { commit_date: '2026-10-18T08:00:00Z' })] })), '2026-10-18T08:00:00Z', 'equal times');
  const heat = (column: Heat['column'], value: number | null): Heat => ({ column, value, text: value === null ? 'ahead' : `${value}%`, rows: [], src: null });
  const means = heatMeans([
    app('a', { heat: [heat('features', 80), heat('ai', null)] }),
    app('b', { heat: [heat('features', 61)] }),
    app('c', { na: 'none', heat: [heat('features', 0)] }),
  ]);
  assert.deepEqual(means.features, { mean: 70.5, n: 2 }, 'apps without parity documents are left out');
  assert.deepEqual(means.ai, { mean: null, n: 0 }, '"ahead" has no percentage');
  assert.equal(sourceUrl('o/app', 'c1', { path: 'docs/gaps.md', line: 12 }), 'https://github.com/o/app/blob/c1/docs/gaps.md?plain=1#L12');
  assert.equal(sourceUrl('o/app', null, { path: 'docs/a b.md', line: 0 }), 'https://github.com/o/app/blob/HEAD/docs/a%20b.md');
  assert.equal(whyMissing({ state: 'unreadable', why: 'No hours', raw: 'soon', src: at(8) }), 'No hours\ndocs/gaps.md:8: soon');
  assert.equal(whyMissing(null), 'Not read yet');
});

test('the detail pane lists dimensions by points lost, each ↳ row under its own', () => {
  const dim = (name: string, shortfall: number | null, child = false): Dim => ({
    name, group: 'features', weight: null, weight_src: null, ready: unread, breadth: unread, hours: unread, kind: '', doc: null,
    counted: null, child, fills: 'ready', only_in: null, src: { path: 'ROADMAP.md', line: 20 }, shortfall,
  });
  const { dims, byHours } = dimsByDrag([dim('Text', 2), dim('Raw', 6), dim('Cameras', null, true), dim('Lenses', null, true), dim('UI', 4)]);
  assert.deepEqual(dims.map((d) => d.name), ['Raw', 'Cameras', 'Lenses', 'UI', 'Text']);
  assert.equal(byHours, false);
});

test('a document link opens the section it names', () => {
  const link = (url: string, path: string | null) => ({ text: 'doc', url, path });
  assert.equal(docUrl('o/app', 'c1', link('raw-parity.md#colour', 'docs/raw-parity.md')), 'https://github.com/o/app/blob/c1/docs/raw-parity.md#colour');
  assert.equal(docUrl('o/app', 'c1', link('../ROADMAP.md', 'ROADMAP.md')), 'https://github.com/o/app/blob/c1/ROADMAP.md');
  assert.equal(docUrl('o/app', 'c1', link('https://example.com/spec', null)), null);
});

test('columns: unique keys, every recent column titled with its span', () => {
  assert.equal(Object.keys(COLUMN).length, COLUMNS.length);
  for (const c of COLUMNS.filter((c) => c.recent)) assert.match(c.title ?? '', /\{span\}/, c.key);
  assert.equal(COLUMNS[0]!.key, 'name', 'the sticky first column is the repo');
});

// ───────────────────────────── people tab ─────────────────────────────

const PNOW = Date.parse('2026-10-17T12:00:00Z');
const hoursAgo = (h: number): string => new Date(PNOW - h * 3600e3).toISOString();

const work = (w: Partial<WorkState>): WorkState => ({
  state: 'awaiting_first_maintainer_response', subtype: null, waits_on: ['maintainer'], waits_for: [], since: null, guess: false,
  low: false, rule: '63: no maintainer comment, review, push or close yet', why: '', evidence: null, also: [], flags: [], hold: null,
  blocked_by: [], competing: [], ...w,
});
const pitem = (repo: string, number: number, author: string, w: Partial<WorkState>): Item => ({
  repo, number, title: `Change ${number}`, url: `https://github.com/${repo}/pull/${number}`, author, created_at: hoursAgo(200), work: work(w),
});
const flow = (f: Partial<Flow>): Flow => ({
  merged: 0, merged_by: {}, landed_elsewhere: 0, closed: {}, closed_total: 0, median_merge_secs: null, median_ready_secs: null, ...f,
});
const given = (g: Partial<Given>): Given => ({
  comments: 0, reviews: 0, approved: 0, changes_requested: 0, prs: 0, requests: 0, holds: 0, merges: 0, closes: 0, ...g,
});
const presp = (r: Partial<PersonResponse>): PersonResponse => ({
  their_median_secs: null, their_answered: 0, unanswered: 0, oldest_unanswered: null, m_median_secs: null, m_answered: 0,
  awaiting_first: 0, oldest_awaiting: null, ...r,
});
const person = (key: string, p: Partial<PersonRow> = {}): PersonRow => ({
  key, login: key, name: null, on_roster: false, maintainer_of: [], owner_of: [], flow: {}, given: {}, response: {}, ...p,
});

const HOLD_WORK: Partial<WorkState> = {
  state: 'held_for_owner', waits_on: ['owner'], waits_for: ['boss-one'], since: hoursAgo(96), guess: true,
  rule: '10: a maintainer’s hold phrase, not lifted since', why: "matched the phrase 'owner's call' in maint-one's comment of 10-13; no later release phrase found",
  evidence: { quote: 'It is the owner’s call.', author: 'maint-one', at: hoursAgo(96), url: 'https://github.com/o/alpha/pull/1#issuecomment-11', phrase: "owner's call" },
  hold: { since: hoursAgo(96), by: 'maint-one', category: 'brand', reaffirmed: hoursAgo(24), owners: ['boss-one'] },
  also: ['awaiting_maintainer'], flags: ['aging'],
};

/** Found by the sweep, with two comments on GitHub, not read yet. */
const UNREAD_WORK: Partial<WorkState> = { state: NOT_READ_YET, waits_on: [], waits_for: [], since: hoursAgo(6), rule: 'the timeline has not been read yet' };

const peopleView = (): PeopleView => ({
  generated_at: hoursAgo(0),
  records: 12,
  fetched: 10,
  rankings: [],
  co_unlinked: {},
  unlinked: [],
  discord: {},
  load: { merged: 0, total: null, closed: 0, closed_total: null, done: true },
  checked: {},
  repos: {},
  main: {},
  items: [
    pitem('o/alpha', 1, 'ann-example', HOLD_WORK),
    pitem('o/alpha', 2, 'ann-example', { state: 'changes_requested_by_maintainer', subtype: 'rebase', waits_on: ['author'], waits_for: ['ann-example'], since: hoursAgo(48), guess: true }),
    pitem('o/beta', 3, 'ann-example', { state: 'draft', waits_on: ['author'], waits_for: ['ann-example'], since: hoursAgo(24), rule: '20: isDraft' }),
    pitem('o/beta', 4, 'bo-example', { state: 'author_responded_awaiting_maintainer', waits_for: ['maint-one'], since: hoursAgo(3) }),
    pitem('o/beta', 5, 'bo-example', { state: 'author_stepped_back', waits_for: ['maint-one'], since: hoursAgo(5), guess: true, low: true }),
  ],
  people: [
    person('ann-example', {
      login: 'Ann-Example', name: 'Ann',
      flow: {
        '7d': {
          '*': flow({ merged: 2, merged_by: { direct: 2 }, closed: { closed_duplicate: 1 }, closed_total: 3, median_merge_secs: 7200, median_ready_secs: 3600 }),
          'o/alpha': flow({ merged: 2, merged_by: { direct: 2 }, closed_total: 2, median_merge_secs: 7200 }),
        },
        '1d': { '*': flow({ merged: 1, merged_by: { direct: 1 }, closed_total: 1 }) },
      },
      response: {
        '*': presp({ their_median_secs: 3600, their_answered: 2, unanswered: 1, oldest_unanswered: hoursAgo(48), m_median_secs: 1800, m_answered: 3 }),
        'o/alpha': presp({ unanswered: 1, oldest_unanswered: hoursAgo(48) }),
      },
    }),
    person('maint-one', {
      maintainer_of: ['o/alpha', 'o/beta'],
      given: { '7d': { '*': given({ comments: 5, reviews: 2, prs: 4, requests: 2, holds: 1, merges: 3 }), 'o/beta': given({ comments: 1 }) } },
    }),
    person('bo-example'),
    person('boss-one', { owner_of: ['o/alpha', 'o/beta'] }),
  ],
});

test('counts show their part read from comments, and durations read in minutes, hours or days', () => {
  assert.equal(countText(38, 6), '38 (6 from comments)');
  assert.equal(countText(5, 0), '5');
  assert.equal(fromTextTip(1, 1), '1 of 1 state was read from a comment’s text, not from a GitHub field');
  assert.equal(fromTextTip(3, 2), '2 of 3 states were read from a comment’s text, not from a GitHub field');
  assert.equal(durationText(null), '');
  assert.equal(durationText(20), '1m');
  assert.equal(durationText(7200), '2h');
  assert.equal(durationText(2.5 * 86400), '2.5d');
  assert.equal(durationText(12.4 * 86400), '12d');
  assert.equal(stateLabel('held_for_owner'), 'Held for owner');
  assert.equal(stateLabel(NOT_READ_YET), 'Not read yet');
  assert.equal(stateLabel('some_new_state'), 'some new state', 'an unknown id still reads');
});

test('a state’s hover text gives the rule, the quoted sentence, whether it came from comment text and what else matched', () => {
  const tip = stateTip(work(HOLD_WORK));
  for (const want of [
    'Held for owner', 'Rule 10: a maintainer’s hold phrase', '“It is the owner’s call.” (maint-one, 2026-10-13)',
    "Read from a comment’s text, not from a GitHub field: matched the phrase 'owner's call'",
    'Held since 2026-10-13 by maint-one, reason: brand, held again 2026-10-16.',
    'Also matched: Awaiting maintainer.', 'Flags: aging.', 'Click to open the comment.',
  ]) assert.ok(tip.includes(want), `${want}\n---\n${tip}`);
  assert.ok(!tip.includes('Low confidence'));
  const low = stateTip(work({ state: 'author_stepped_back', guess: true, low: true, why: 'matched x' }));
  assert.ok(low.includes('Low confidence.') && !low.includes('Click'), low);
  const field = stateTip(work({ state: 'draft', rule: '20: isDraft' }));
  assert.ok(!field.includes('comment’s text'), field);
  const unread = stateTip(work(UNREAD_WORK));
  assert.match(unread, /^Not read yet: the app has found this pull request but has not read its comments/);
  assert.ok(!unread.includes('Rule'), unread);
});

test('a person’s figures count their work, what waits on them and their flow in the window', () => {
  const v = peopleView();
  const ann = personFigures(v, v.people[0]!, '7d', '');
  assert.deepEqual(
    [ann.open, ann.openGuessed, ann.onThem, ann.onThemGuessed, ann.onOthersTotal, ann.held, ann.heldGuessed],
    [3, 2, 2, 1, 1, 1, 1],
  );
  assert.deepEqual(ann.onOthers, { owner: 1 });
  assert.deepEqual([ann.merged, ann.landed, ann.closed, ann.mergeMedian, ann.theirResponse, ann.unanswered], [2, 0, 1, 7200, 3600, 1]);
  assert.equal(ann.landedRate, 2 / 3);
  const beta = personFigures(v, v.people[0]!, '7d', 'O/Beta');
  assert.deepEqual([beta.open, beta.onThem, beta.merged, beta.held, beta.landedRate], [1, 1, 0, 0, null], 'one repo, in any letter case');
  assert.equal(personFigures(v, v.people[0]!, '1d', '').merged, 1);
  const m = personFigures(v, v.people[1]!, '7d', '');
  assert.deepEqual([m.onThem, m.reviews, m.open], [2, 7, 0]);
  assert.equal(personFigures(v, v.people[3]!, '7d', '').onThem, 1, 'the owner owns the hold');
  assert.ok(waitsOn(v.items[0]!, 'boss-one') && !waitsOn(v.items[0]!, 'ann-example'));
  // A request after a hold waits on them and on the owner.
  const both = pitem('o/alpha', 7, 'ann-example', {
    state: 'changes_requested_by_maintainer', waits_on: ['author', 'owner'], waits_for: ['ann-example', 'boss-one'], guess: true,
    flags: ['also_held_for_owner'],
  });
  const fb = personFigures({ ...v, items: [...v.items, both] }, v.people[0]!, '7d', '');
  assert.deepEqual([fb.onThem, fb.onOthersTotal, fb.held], [3, 2, 2]);
  assert.deepEqual(fb.onOthers, { owner: 2 });
  // A maintainer's own draft waits only on them.
  const own = pitem('o/alpha', 8, 'maint-one', { state: 'draft', waits_on: ['maintainer'], waits_for: ['maint-one'] });
  const fm = personFigures({ ...v, items: [own] }, v.people[1]!, '7d', '');
  assert.deepEqual([fm.open, fm.onThem, fm.onOthersTotal], [1, 1, 0]);
  // Each part finds its repo in any letter case, whatever the others hold.
  const cased = person('cy-test', { given: { '7d': { 'O/Beta': given({ comments: 2 }) } }, response: { 'O/BETA': presp({ unanswered: 1 }) } });
  const c = personFigures(v, cased, '7d', 'o/beta');
  assert.deepEqual([c.reviews, c.unanswered, c.flow], [2, 1, null]);
});

test('a pull request not read yet counts as its author’s open work and waits on nobody', () => {
  const v = peopleView();
  v.items.push(pitem('o/alpha', 9, 'bo-example', UNREAD_WORK));
  const bo = personFigures(v, v.people[2]!, '7d', '');
  assert.deepEqual([bo.open, bo.onThem, bo.onOthersTotal, bo.openGuessed], [3, 0, 2, 1]);
  assert.equal(personFigures(v, v.people[1]!, '7d', '').onThem, 2, 'no maintainer is named for it');
  assert.equal(firstRole(work(UNREAD_WORK)), 'unread');
  assert.equal(firstRole(work({ waits_on: [] })), 'nobody');
  assert.equal(roleHeading('unread'), 'Not read yet');
  assert.equal(roleHeading('author'), 'Waiting on the author');
  const groups = stateBreakdown(v.items.filter((i) => i.author === 'bo-example'), PNOW);
  assert.deepEqual(groups.map((g) => g.role), ['maintainer', 'unread'], 'listed after every role');
  assert.deepEqual(groups[1]!.states.map((s) => [s.state, s.items.length]), [[NOT_READ_YET, 1]]);
  const f = repoFigures(v, 'o/alpha', '7d', PNOW);
  assert.deepEqual(f.byRole.map((g) => [g.role, g.count]), [['author', 1], ['owner', 1], ['unread', 1]]);
  assert.equal(f.firstQueue, 0, 'not counted as awaiting a first response');
});

test('people rows keep everyone with something to show, sorted with ties by login', () => {
  const v = peopleView();
  const keys = (rows: { key: string }[]) => rows.map((r) => r.key);
  assert.deepEqual(keys(peopleRows(v, '7d', '', { key: 'on_them', dir: 'desc' })), ['ann-example', 'maint-one', 'boss-one', 'bo-example']);
  assert.deepEqual(keys(peopleRows(v, '7d', '', { key: 'person', dir: 'asc' })), ['ann-example', 'bo-example', 'boss-one', 'maint-one']);
  assert.deepEqual(keys(peopleRows(v, '7d', '', { key: 'merge_median', dir: 'asc' })).slice(0, 1), ['ann-example'], 'missing values sort last');
  assert.deepEqual(keys(peopleRows(v, '7d', 'o/alpha', { key: 'on_them', dir: 'desc' })), ['ann-example', 'boss-one']);
  assert.deepEqual(nextPeopleSort({ key: 'open', dir: 'desc' }, 'person'), { key: 'person', dir: 'asc' });
  assert.deepEqual(nextPeopleSort({ key: 'open', dir: 'desc' }, 'open'), { key: 'open', dir: 'asc' });
  assert.deepEqual(nextPeopleSort({ key: 'person', dir: 'asc' }, 'held'), { key: 'held', dir: 'desc' });
  assert.deepEqual(personRepos(v, v.people[0]!, '7d', ['o/alpha', 'o/beta', 'o/gamma']), ['o/alpha', 'o/beta']);
  assert.deepEqual(personRepos(v, v.people[1]!, '7d', ['o/alpha', 'o/beta']), ['o/beta'], 'work waiting on them and reviews given');
  // Someone whose only activity is closing others' pull requests is listed too.
  v.people.push(person('closer-x', { given: { '7d': { '*': given({ closes: 1 }), 'o/alpha': given({ closes: 1 }) } } }));
  assert.ok(keys(peopleRows(v, '7d', '', { key: 'person', dir: 'asc' })).includes('closer-x'));
  assert.deepEqual(personRepos(v, v.people.at(-1)!, '7d', ['o/alpha', 'o/beta']), ['o/alpha']);
});

test('the state breakdown groups items by who they wait on, with time in state and the five oldest', () => {
  const v = peopleView();
  const ann = v.items.filter((i) => i.author === 'ann-example');
  const groups = stateBreakdown(ann, PNOW);
  assert.deepEqual(groups.map((g) => [g.role, g.states.map((s) => s.state)]), [
    ['author', ['draft', 'changes_requested_by_maintainer']],
    ['owner', ['held_for_owner']],
  ], 'ties follow rule order');
  const many = [1, 2, 3, 4, 5, 6, 7].map((h) => pitem('o/x', h, 'ann-example', { state: 'draft', waits_on: ['author'], since: hoursAgo(h), guess: h % 2 === 0 }));
  const [g] = stateBreakdown(many, PNOW);
  const s = g!.states[0]!;
  assert.deepEqual([s.items.length, s.guessed, s.medianSecs, s.maxSecs], [7, 3, 4 * 3600, 7 * 3600]);
  assert.deepEqual(s.oldest.map((i) => i.number), [7, 6, 5, 4, 3]);
  const even = stateBreakdown(many.slice(0, 4), PNOW)[0]!.states[0]!;
  assert.equal(even.medianSecs, 2.5 * 3600);
  // A state with no known start counts, but not in the ages, and lists last.
  const unknown = pitem('o/x', 9, 'ann-example', { state: 'draft', waits_on: ['author'], since: null });
  const mixed = stateBreakdown([unknown, ...many.slice(0, 2)], PNOW)[0]!.states[0]!;
  assert.deepEqual([mixed.items.length, mixed.medianSecs, mixed.maxSecs], [3, 1.5 * 3600, 2 * 3600]);
  assert.deepEqual(mixed.oldest.map((i) => i.number), [2, 1, 9]);
  const alone = stateBreakdown([unknown], PNOW)[0]!.states[0]!;
  assert.deepEqual([alone.medianSecs, alone.maxSecs], [null, null]);
});

test('the badge counts held pull requests, and the tab says how much of the records it has read', () => {
  const v = peopleView();
  assert.equal(heldCount(v), 1);
  assert.equal(heldCount({ ...v, items: [pitem('o/x', 1, 'ann-example', { state: 'author_stepped_back', also: ['held_for_owner'] })] }), 1);
  assert.equal(heldCount({ ...v, items: [pitem('o/x', 1, 'ann-example', { state: 'changes_requested_by_maintainer', flags: ['also_held_for_owner'] })] }), 1);
  assert.equal(heldCount(null), 0);
  assert.equal(cachedText(v), '10 of 12 timelines read');
  assert.equal(cachedText({ ...v, fetched: 12, load: { merged: 30, total: 120, closed: 0, closed_total: null, done: false } }),
    '30 of 120 merged and 0 closed pull requests loaded');
  assert.equal(cachedText({ ...v, fetched: 12 }), '');
  assert.equal(cachedText(null), '');
});

test('the People tab’s record age is its oldest check, stale past the limit or with a repo never checked', () => {
  const now = Date.parse('2026-10-17T12:00:00Z');
  assert.equal(recordsAge(null, 900, now), null);
  assert.equal(recordsAge({ checked: {} }, 900, now), null);
  const fresh = recordsAge({ checked: { 'o/a': '2026-10-17T11:55:00Z', 'o/b': '2026-10-17T11:50:00Z' } }, 900, now);
  assert.deepEqual(fresh, { oldest: Date.parse('2026-10-17T11:50:00Z'), unchecked: [], stale: false });
  const old = recordsAge({ checked: { 'o/a': '2026-10-17T11:55:00Z', 'o/b': '2026-10-14T09:00:00Z' } }, 900, now);
  assert.equal(old?.stale, true, 'one repo’s records are three days old');
  const never = recordsAge({ checked: { 'o/a': '2026-10-17T11:55:00Z', 'o/b': null } }, 900, now);
  assert.deepEqual(never, { oldest: Date.parse('2026-10-17T11:55:00Z'), unchecked: ['o/b'], stale: true });
});

const rk = (r: Partial<Rank>): Rank => ({
  merged: 0, landed: 0, added: 0, removed: 0, gen_added: 0, gen_removed: 0, files: 0, commits: 0, co_authored: 0, direct: null,
  active_days: 0, merges: 0, batch_merges: 0, reviews: 0, approved: 0, changes_requested: 0, commented: 0, reviewed_prs: 0,
  review_commits: 0, review_added: 0, review_removed: 0, types: {}, guessed: {}, stacked: 0, truncated: 0, unverified: false, ...r,
});
const rrow = (key: string, windows: Record<string, Rank>): RankRow => ({ key, login: key, name: null, on_roster: false, maintainer: false, windows });

test('rankings keep the people each ranking has figures for, sorted with missing values last', () => {
  const v = peopleView();
  v.rankings = [
    rrow('ann', { '7d': rk({ merged: 2, added: 10, removed: 5, direct: 0, types: { feature: 1, fix: 1 } }) }),
    rrow('bo', { '7d': rk({ merged: 1, added: 40, direct: 3, types: { docs: 1 } }) }),
    rrow('cy', { '7d': rk({ merges: 4, reviews: 2 }), '1d': rk({ reviews: 1 }) }),
    rrow('dee', { '7d': rk({ direct: null, active_days: 1 }) }),
  ];
  const keys = (rows: { row: RankRow }[]) => rows.map((r) => r.row.key);
  assert.deepEqual(keys(rankRows(v, '7d', 'merged', { key: 'merged', dir: 'desc' })), ['ann', 'bo', 'dee']);
  assert.deepEqual(keys(rankRows(v, '7d', 'merged', { key: 'lines', dir: 'desc' })), ['bo', 'ann', 'dee']);
  assert.deepEqual(keys(rankRows(v, '7d', 'merged', { key: 'direct', dir: 'asc' })), ['ann', 'bo', 'dee'], 'not counted sorts last');
  assert.deepEqual(keys(rankRows(v, '7d', 'maintainer', { key: 'merges', dir: 'desc' })), ['cy']);
  assert.deepEqual(keys(rankRows(v, '7d', 'type', { key: PRODUCT, dir: 'desc' })), ['ann', 'bo']);
  assert.deepEqual(keys(rankRows(v, '7d', 'type', { key: 'type:docs', dir: 'desc' })), ['bo', 'ann']);
  assert.deepEqual(keys(rankRows(v, '1d', 'maintainer', { key: 'person', dir: 'asc' })), ['cy']);
  assert.equal(rankValue(v.rankings[0]!, v.rankings[0]!.windows['7d']!, PRODUCT), 2);
  assert.deepEqual(nextRankSort({ key: 'merged', dir: 'desc' }, 'merged'), { key: 'merged', dir: 'asc' });
  assert.deepEqual(nextRankSort({ key: 'merged', dir: 'desc' }, 'person'), { key: 'person', dir: 'asc' });
  assert.deepEqual(rankSortFor({ key: 'lines', dir: 'asc' }, 'maintainer'), { key: 'merges', dir: 'desc' });
  assert.deepEqual(rankSortFor({ key: 'lines', dir: 'asc' }, 'merged'), { key: 'lines', dir: 'asc' });
  assert.deepEqual(rankSortFor({ key: 'merges', dir: 'desc' }, 'type'), { key: PRODUCT, dir: 'desc' });
});

test('the load header, line counts, badges and type hover text', () => {
  assert.equal(loadText({ merged: 1240, total: 9747, closed: 30, closed_total: 120, done: false }),
    '1,240 of 9,747 merged and 30 of 120 closed pull requests loaded');
  assert.equal(loadText({ merged: 300, total: null, closed: 0, closed_total: null, done: false }), '300 merged and 0 closed pull requests loaded');
  assert.equal(loadText({ merged: 9747, total: 9747, closed: 4, closed_total: 120, done: false }),
    '9,747 of 9,747 merged and 4 of 120 closed pull requests loaded', 'the merged walk is done, the closed walk is not');
  assert.equal(loadText({ merged: 9747, total: 9747, closed: 120, closed_total: 120, done: true }), '');
  assert.equal(loadText(undefined), '');
  assert.equal(linesText(1805, 4), '+1,805 −4');
  assert.equal(batchText(rk({ batch_merges: 14 })), '14 in batch pushes');
  assert.equal(batchText(rk({})), '');
  assert.match(guessTip('docs', 3, 1), /^1 of 3 docs pull requests got their type from a fallback rule/);
  assert.equal(workLead(1, 31, 2, 'last week'), '1 merged pull request and +31 −2 product lines, last week.');
  assert.equal(workLead(1200, 0, 0, 'last day'), '1,200 merged pull requests and +0 −0 product lines, last day.');
});

test('a repo’s figures group its open work, queues, holds, health and flow', () => {
  const v = peopleView();
  v.items.push(
    pitem('o/alpha', 6, 'cy-example', { state: 'awaiting_first_maintainer_response', waits_on: ['maintainer'], since: hoursAgo(10), flags: ['stale'] }),
    pitem('o/alpha', 7, 'cy-example', { state: 'awaiting_first_maintainer_response', waits_on: ['maintainer'], since: hoursAgo(2), competing: [6] }),
    pitem('o/alpha', 8, 'dee-example', { state: 'merge_conflict', waits_on: ['author'], since: hoursAgo(1), blocked_by: [6] }),
    pitem('O/Alpha', 9, 'dee-example', { state: 'ci_failing_inherited_from_main', waits_on: ['ci'], since: hoursAgo(1), competing: [7] }),
  );
  v.repos = { 'o/alpha': { '7d': { merged: 3, merged_by: { batch: 3 }, landed_elsewhere: 0, closed: {}, median_merge_secs: 60, median_response_secs: null, methods: {}, mergers: {} } } };
  v.main = { 'O/Alpha': { oid: 'h', rollup: 'FAILURE', failing: ['test'], passing: [] } };
  const f = repoFigures(v, 'o/ALPHA', '7d', PNOW);
  assert.equal(f.open, 6);
  assert.deepEqual(f.byRole.map((g) => [g.role, g.count]), [['author', 2], ['maintainer', 2], ['owner', 1], ['ci', 1]]);
  assert.equal(f.byRole[0]!.share, 2 / 6);
  assert.equal(f.oldestOnMaintainer?.number, 6);
  assert.deepEqual([f.firstQueue, f.firstQueueMedianSecs], [2, 6 * 3600]);
  assert.deepEqual(f.holds.map((i) => i.number), [1]);
  assert.deepEqual(f.requests, { rebase: 1 });
  assert.deepEqual([f.conflicts, f.inherited], [1, 1]);
  assert.deepEqual(f.staleness, [{ role: 'maintainer', aging: 0, stale: 1 }, { role: 'owner', aging: 1, stale: 0 }]);
  assert.deepEqual(f.blocked.map((i) => i.number), [8]);
  assert.deepEqual(f.competing, [[6, 7], [7, 9]]);
  assert.equal(f.flow?.merged, 3);
  assert.deepEqual(f.main?.failing, ['test']);
  assert.equal(repoFigures(v, 'o/beta', '7d', PNOW).flow, null);
});

// ───────────────────────────── my prs ─────────────────────────────

test('My PRs lists the login’s items in the configured repos, from the config’s login or else the token’s', () => {
  assert.equal(myLogin({ my_login: 'Bo-Example', viewer: 'Ann-Example' }), 'Bo-Example');
  assert.equal(myLogin({ my_login: null, viewer: 'Ann-Example' }), 'Ann-Example');
  assert.equal(myLogin({}), null);
  assert.equal(myLogin(null), null);
  const v = peopleView();
  v.items.push(
    pitem('o/gone', 9, 'ann-example', { state: 'merge_conflict', waits_on: ['author'], waits_for: ['ann-example'] }),
    pitem('O/Beta', 10, 'ann-example', { state: 'maintainer_engaged_ready_to_merge', waits_for: ['maint-one'], since: hoursAgo(1) }),
    pitem('o/beta', 11, 'ann-example', { state: 'ci_running', waits_on: ['ci'], since: hoursAgo(1) }),
    pitem('o/alpha', 12, 'ann-example', UNREAD_WORK),
  );
  v.items[1]!.reply = { at: hoursAgo(48), by: 'maint-one', subtype: 'rebase', url: 'https://github.com/o/alpha/pull/2#issuecomment-21' };
  const repos = ['o/alpha', 'o/beta'];
  const rows = mineRows(v, repos, 'Ann-Example', { key: 'blocker', dir: 'asc' }, PNOW);
  assert.deepEqual(rows.map((r) => r.item.number), [3, 2, 11, 1, 10, 12],
    'on you (in rule order), then CI, then others, then ready, then not read yet; o/gone is not configured and bo’s items are not theirs');
  assert.deepEqual(rows.map((r) => [r.blocker.label, r.blocker.tone]), [
    ['Draft', 'me'], ['Changes requested', 'me'], ['Checks running', 'ci'], ['Held', 'them'], ['Ready', 'ready'], ['Not read yet', 'unread'],
  ]);
  assert.deepEqual(rows.map((r) => r.needsMe), [true, true, false, false, false, false]);
  assert.deepEqual(rows.map((r) => r.held), [false, false, false, true, false, false]);
  assert.equal(rows[1]!.reply?.by, 'maint-one');
  const needs = mineRows(v, repos, 'ann-example', { key: 'blocker', dir: 'asc' }, PNOW, true);
  assert.deepEqual(needs.map((r) => r.item.number), [3, 2]);
  // Other columns sort, with missing values last.
  const by = (key: string, dir: 'asc' | 'desc') => mineRows(v, repos, 'ann-example', { key, dir }, PNOW).map((r) => r.item.number);
  assert.deepEqual(by('reply', 'desc'), [2, 1, 12, 3, 10, 11], 'the request first, the rest by repo and number');
  assert.deepEqual(by('held', 'desc'), [1, 2, 12, 3, 10, 11]);
  assert.deepEqual(by('in_state', 'desc'), [1, 2, 3, 12, 10, 11]);
  assert.deepEqual(by('number', 'desc'), [12, 11, 10, 3, 2, 1]);
  assert.deepEqual(by('repo', 'asc'), [1, 2, 12, 3, 10, 11]);
  assert.equal(mineValue(rows[1]!, 'reply', 'ann-example', PNOW), 48 * 3600);
  assert.equal(mineValue(rows[0]!, 'reply', 'ann-example', PNOW), null);
  assert.deepEqual(nextMineSort({ key: 'blocker', dir: 'asc' }, 'blocker'), { key: 'blocker', dir: 'desc' });
  assert.deepEqual(nextMineSort({ key: 'blocker', dir: 'asc' }, 'age'), { key: 'age', dir: 'desc' });
  assert.deepEqual(nextMineSort({ key: 'age', dir: 'desc' }, 'blocker'), { key: 'blocker', dir: 'asc' });
  assert.deepEqual(nextMineSort({ key: 'age', dir: 'desc' }, 'title'), { key: 'title', dir: 'asc' });
});

test('a blocker names the state in short words and says who it waits on; Held also counts a hold behind an earlier rule', () => {
  const i = (w: Partial<WorkState>) => pitem('o/alpha', 1, 'ann-example', w);
  const b = (w: Partial<WorkState>) => { const x = blockerOf(i(w), 'ann-example'); return [x.label, x.tone]; };
  assert.deepEqual(b({ state: 'merge_conflict', waits_on: ['author'], waits_for: ['ann-example'] }), ['Conflicting', 'me']);
  assert.deepEqual(b({ state: 'ci_failing_from_pr', waits_on: ['author'], waits_for: ['ann-example'] }), ['Failing checks', 'me']);
  assert.deepEqual(b({ state: 'ci_failing_inherited_from_main', waits_on: ['maintainer'] }), ['Failing on main', 'them']);
  assert.deepEqual(b({ state: 'ci_awaiting_workflow_approval', waits_on: ['maintainer'] }), ['Waiting for approval', 'them']);
  assert.deepEqual(b({ state: 'community_approved_awaiting_maintainer' }), ['Approved', 'ready']);
  assert.deepEqual(b({ state: 'depends_on_other_pr', waits_on: ['other_pr'], blocked_by: [7, 8] }), ['Depends on #7, #8', 'them']);
  assert.deepEqual(b({ state: 'superseded_still_open' }), ['Superseded, still open', 'them'], 'the People tab’s label');
  assert.deepEqual(b(UNREAD_WORK), ['Not read yet', 'unread'], 'a record the app has not read has no blocker yet');
  assert.equal(isHeld(i({ state: 'author_stepped_back', also: ['held_for_owner'] })), true);
  assert.equal(isHeld(i({ state: 'changes_requested_by_maintainer', flags: ['also_held_for_owner'] })), true);
  assert.equal(isHeld(i({ state: 'draft' })), false);
  assert.equal(waitsText(i({ waits_on: ['author', 'owner'], waits_for: ['ann-example', 'boss-one'] }), 'Ann-Example'), 'you, the owner');
  assert.equal(waitsText(i({ waits_on: ['maintainer'], waits_for: ['maint-one'] }), 'ann-example'), 'a maintainer');
  assert.equal(waitsText(i({ waits_on: [] }), 'ann-example'), 'nobody');
  assert.equal(waitsText(i(UNREAD_WORK), 'ann-example'), 'nobody yet');
  assert.match(replyTip({ at: hoursAgo(5), by: 'maint-one', subtype: 'split_request', url: '' }, PNOW), /^maint-one asked 5h ago \(split request\)/);
  assert.match(heldTip(i(HOLD_WORK), PNOW), /^Held for 4d, by maint-one, reason: brand, held again 1d ago, waits on boss-one\.$/);
  assert.match(heldTip(i({ state: 'author_stepped_back', also: ['held_for_owner'] }), PNOW), /An earlier rule decided the state/);
});

// ───────────────────────────── search and groups ─────────────────────────────

test('the People search matches every word against the login, the roster and Discord names, and repos', () => {
  const v = { ...peopleView(), discord: { 'ann-example': 'ann_d' } };
  const ann = v.people[0]!;
  const fields = personSearchFields(v, ann, ['o/alpha']);
  const hit = (q: string) => matchesSearch(searchWords(q), fields);
  assert.deepEqual(searchWords('  Ann   ALPHA '), ['ann', 'alpha']);
  assert.ok(hit(''), 'no words match everyone');
  assert.ok(hit('ann-ex'), 'the login, in any case');
  assert.ok(hit('ANN'), 'the roster name');
  assert.ok(hit('ann_d'), 'the Discord name');
  assert.ok(hit('alpha'), 'a repo by short name');
  assert.ok(hit('o/alpha'), 'and by full name');
  assert.ok(hit('ann alpha'), 'every word in some field');
  assert.ok(!hit('ann beta'), 'beta is not one of their repos');
  assert.ok(!hit('bo-ex'));
  assert.ok(!matchesSearch(['ann_d'], personSearchFields(peopleView(), ann, [])), 'a view without Discord names matches none');
  const asked = { n: 0 };
  const repos = () => { asked.n += 1; return ['o/alpha']; };
  assert.ok(personMatches(v, ann, ['ann'], repos));
  assert.equal(asked.n, 0, 'a name match does not list their repos');
  assert.ok(personMatches(v, ann, ['ann', 'alpha'], repos));
  assert.equal(asked.n, 1, 'a word only a repo matches does');
  assert.ok(!personMatches(v, ann, ['beta'], repos));
  assert.equal(matchText(2, 12, ['x']), '2 of 12 people');
  assert.equal(matchText(1, 1, ['x']), '1 of 1 person');
  assert.equal(matchText(1200, 1500, ['x']), '1,200 of 1,500 people');
  assert.equal(matchText(12, 12, []), '', 'no search, no count');
});

test('the grouped Work view lists each repo’s people with that repo’s figures, sorted, searched and totaled', () => {
  const v = peopleView();
  const sort = { key: 'open', dir: 'desc' } as const;
  const groups = peopleGroups(v, '7d', ['o/alpha', 'o/beta', 'o/gamma'], sort);
  assert.deepEqual(groups.map((g) => g.repo), ['o/alpha', 'o/beta'], 'a repo with nobody is left out');
  assert.deepEqual(groups[0]!.rows.map((f) => [f.key, f.open]), [['ann-example', 2], ['boss-one', 0]]);
  assert.deepEqual(groups[1]!.rows.map((f) => [f.key, f.open]), [['bo-example', 2], ['ann-example', 1], ['maint-one', 0]]);
  const byName = peopleGroups(v, '7d', ['o/beta'], { key: 'person', dir: 'asc' });
  assert.deepEqual(byName[0]!.rows.map((f) => f.key), ['ann-example', 'bo-example', 'maint-one']);
  const searched = peopleGroups(v, '7d', ['o/alpha', 'o/beta'], sort, (p) => matchesSearch(['bo-ex'], personSearchFields(v, p, [])));
  assert.deepEqual(searched.map((g) => [g.repo, g.rows.map((f) => f.key)]), [['o/beta', ['bo-example']]]);
  assert.deepEqual(groupTotals(groups[1]!.rows), { open: 3, on_others: 2, held: 0, merged: 0, landed: 0, closed: 0, reviews: 1 });
});

test('grouped rankings sort any list of rows and total the columns that add up', () => {
  const list = [
    rrow('ann', { '7d': rk({ merged: 2, added: 10, removed: 5, types: { feature: 1, fix: 1 } }) }),
    rrow('bo', { '7d': rk({ merged: 1, added: 40, direct: 3, types: { docs: 1 } }) }),
    rrow('cy', { '7d': rk({ merges: 4 }) }),
  ];
  const rows = rankRowsOf(list, '7d', 'merged', { key: 'lines', dir: 'desc' });
  assert.deepEqual(rows.map((r) => r.row.key), ['bo', 'ann']);
  assert.equal(rankTotal(rows, 'merged'), '3');
  assert.equal(rankTotal(rows, 'lines'), '+50 −5');
  assert.equal(rankTotal(rows, 'direct'), '3');
  assert.equal(rankTotal(rows.slice(1), 'direct'), '', 'nobody counted');
  assert.equal(rankTotal(rows, PRODUCT), '2');
  assert.equal(rankTotal(rows, 'type:docs'), '1');
  assert.equal(rankTotal(rows, 'person'), '');
  // Both review pull request #5 on the same day, and one commit names both as co-authors.
  const shared = rk({ reviews: 1, reviewed_prs: 1, active_days: 1, co_authored: 1 });
  const pair = [rrow('ann', { '7d': shared }), rrow('bo', { '7d': shared })];
  const merged = rankRowsOf(pair, '7d', 'merged', { key: 'person', dir: 'asc' });
  const maint = rankRowsOf(pair, '7d', 'maintainer', { key: 'person', dir: 'asc' });
  assert.deepEqual([merged.length, maint.length], [2, 2]);
  assert.equal(rankTotal(merged, 'co_authored'), '');
  assert.equal(rankTotal(merged, 'active_days'), '');
  assert.equal(rankTotal(maint, 'reviewed_prs'), '');
  assert.equal(rankTotal(maint, 'reviews'), '2', 'each review has one author and adds up');
  assert.match(RANK_TOTALS_TIP, /Co-authored, Active days and PRs reviewed do not add up/);
});

// ───────────────────────────── track record ─────────────────────────────

const tevent = (number: number, kind: string, fault: boolean, over: Partial<TrackEvent> = {}): TrackEvent => ({
  kind, fault, number, url: `https://github.com/o/a/pull/${number}`, title: `Change ${number}`, at: '2026-10-01T10:00:00Z',
  rule: `rule for #${number}`, other: null, involves_you: false, ci_did_not_run: false, ...over,
});

const trow = (key: string, repo: string, over: Partial<TrackRow> = {}): TrackRow => ({
  key, login: key, name: null, repo, you: false, new_to_repo: false, level: 'not_enough', rule: `${key} rule`,
  prs: 6, mature: 6, decided: 6, counted: 5, faults: 0, low: 0, high: 0.351, baseline: null, waiting: 1, pending: 0,
  clean: 5, landed: 5, maintainer_commits: 0, ci_ran: 0, ci_own: 0, first_activity: null, last_fault: null, recent_fault: null,
  events: [], ...over,
});

test('the Track record labels its levels Trusted, Review, Untrusted and Not enough record', () => {
  assert.deepEqual(LEVEL_LABELS, { untrusted: 'Untrusted', review: 'Review', trusted: 'Trusted', not_enough: 'Not enough record' });
  assert.equal(levelLabel('review'), 'Review');
  assert.equal(eventLabel('follow_up'), 'Fixed by someone else');
  assert.equal(eventLabel('something_new'), 'something new');
});

test('the Track record view is drawn only while the People view carries one', () => {
  const track: TrackRecord = { window_days: 60, rows: [] };
  assert.equal(peopleModeOf('track', { track }), 'track');
  assert.equal(peopleModeOf('track', { track: null }), 'work', 'the config turned it off');
  assert.equal(peopleModeOf('track', {}), 'work');
  assert.equal(peopleModeOf('track', null), 'work');
  assert.equal(peopleModeOf('rankings', null), 'rankings');
  assert.equal(peopleModeOf('anything', { track }), 'work');
  assert.deepEqual(['track', 'rankings', 'work', 'nonsense', undefined].map(peopleModeIn), ['track', 'rankings', 'work', 'work', 'work']);
});

test('track rows keep the host’s order, filter by repo and set the viewing user apart', () => {
  const t: TrackRecord = {
    window_days: 60,
    rows: [
      trow('ux-one', 'o/b', { level: 'untrusted' }),
      trow('rv-one', 'o/a', { level: 'review' }),
      trow('ok-one', 'o/a', { level: 'trusted' }),
      trow('new-one', 'o/b'),
      trow('me-example', 'o/a', { you: true, level: 'trusted' }),
    ],
  };
  const all = trackRows(t, '');
  assert.deepEqual(all.rows.map((r) => r.key), ['ux-one', 'rv-one', 'ok-one', 'new-one'], 'no reordering');
  assert.deepEqual(all.you.map((r) => r.key), ['me-example']);
  assert.deepEqual(trackRows(t, 'O/A').rows.map((r) => r.key), ['rv-one', 'ok-one'], 'a repo in any letter case');
  assert.deepEqual(trackRows(t, 'o/c'), { rows: [], you: [] });
});

test('a level’s hover gives its rule, the baseline’s authors and every counted fault with the rule that matched', () => {
  const r = trow('ux-one', 'o/a', {
    level: 'untrusted', rule: 'Untrusted: 2 of 5 counted pull requests had a confirmed fault.', faults: 2, waiting: 3, pending: 1, prs: 9,
    baseline: { rate: 0.05, faults: 1, counted: 20, scope: 'repo', authors: ['peer-a', 'peer-b'] },
    events: [
      tevent(4, 'revert', true, { other: { number: 9, url: 'u', title: 'Revert', author: 'me-example' }, involves_you: true }),
      tevent(5, 'checklist', true, { ci_did_not_run: true }),
      tevent(6, 'possible_follow_up', false),
    ],
  });
  const tip = levelTip(r, 60).split('\n');
  assert.deepEqual(tip, [
    'Untrusted: 2 of 5 counted pull requests had a confirmed fault.',
    'Baseline authors: peer-a, peer-b.',
    '5 counted of 9 opened in the last 60 days; 3 waiting for review, 1 merged in the last 72 hours.',
    'Confirmed faults:',
    '#4 Reverted (#9 by me-example), 2026-10-01: rule for #4 [involves you]',
    '#5 Gate box ticked over a failing check, 2026-10-01: rule for #5 [CI did not run]',
  ], 'listed events stay out of the hover');
  assert.equal(eventText(tevent(7, 'close', false, { at: null })), '#7 Closed, undated: rule for #7');
  assert.match(levelTip(trow('ok', 'o/a'), 30), /No confirmed fault\./);
});

test('the rate bar puts the interval and the baseline on one scale, and rates read as percentages', () => {
  const r = trow('a', 'o/a', { level: 'review', low: 0.143, high: 0.728, baseline: { rate: 0.05, faults: 1, counted: 20, scope: 'all', authors: [] } });
  const b = trackBar(r)!;
  const near = (a: number, want: number) => assert.ok(Math.abs(a - want) < 1e-9, `${a} is not ${want}`);
  near(b.scale, 0.91);
  near(b.high, 0.8);
  near(b.base!, 0.05 / 0.91);
  const small = trackBar(trow('b', 'o/a', { level: 'trusted', low: 0, high: 0.02, baseline: null }))!;
  assert.equal(small.scale, 0.125, 'at least a tenth, plus room');
  assert.equal(small.base, null);
  assert.equal(trackBar(trow('c', 'o/a', { level: 'review', low: null, high: null })), null, 'nothing counted');
  assert.equal(trackBar(trow('d', 'o/a', { level: 'untrusted', low: 0.5, high: 0.95 }))!.scale, 1, 'never past 100%');
  assert.equal(trackBar(trow('e', 'o/a', { counted: 3, faults: 1, low: 0.078, high: 0.746 })), null, 'Not enough record shows no rate');
  assert.deepEqual([pctText(0.05), pctText(0.004), pctText(0), pctText(0.3512)], ['5%', '0.4%', '0%', '35%']);
});

test('the Type column sorts by its words, repos without a type last', () => {
  const e = [
    { ...entry('a', {}), category: 'tooling' as const },
    { ...entry('b', {}), category: 'other' as const },
    { ...entry('c', {}), category: 'app' as const },
    entry('d', {}),
  ];
  assert.deepEqual(sortEntries(e, 'category', 'asc').map((x) => x.repo), ['o/c', 'o/a', 'o/b', 'o/d']);
  assert.equal(value(e[2]!, 'category'), 'App');
});

test('repos outside our org are third party', () => {
  assert.equal(isThirdParty('storytold/photocraft'), false);
  assert.equal(isThirdParty('Storytold/photocraft'), false, 'owners ignore case');
  assert.equal(isThirdParty('tangency-labs/solidcraft'), true);
});

// ───────────────────────────── settings ─────────────────────────────

const config = (): Config => ({
  repos: ['o/a', 'o/b'], poll_minutes: 30, stale_minutes: 60, github_token: '',
  window: { width: 1340, height: 560, always_on_top: false, start_hidden: false, opacity: 0.96 },
  tray: { hide_dock_icon: true, visible_on_all_workspaces: true, close_to_tray: true },
  shortcuts: { toggle_window: 'CmdOrCtrl+Shift+G' },
});

test('repos normalize as config.rs does', () => {
  // The cases of config.rs's repos_are_normalized_and_deduped.
  assert.equal(normalizeRepo('https://github.com/storytold/photocraft'), 'storytold/photocraft');
  assert.equal(normalizeRepo('storytold/photocraft.git'), 'storytold/photocraft');
  assert.equal(normalizeRepo('github.com/a/b/pulls'), 'a/b');
  assert.equal(normalizeRepo(' http://github.com/a/b '), 'a/b');
  for (const bad of ['nonsense', 'x/y z', 'a/.git', '', 'a/b?c']) assert.equal(normalizeRepo(bad), null, bad);
  assert.equal(normalizeRepo('http://github.com/o/r'), 'o/r');
  assert.equal(normalizeRepo('http://github.com/o/r.git/issues'), 'o/r');
  assert.equal(normalizeRepo('https://github.com/github.com/o/r'), 'github.com/o', 'one prefix is removed');
  for (const bad of ['HTTP://github.com/o/r', 'ftp://github.com/o/r', 'http://github.com']) assert.equal(normalizeRepo(bad), null, bad);
  assert.equal(repoProblem('o/c', ['o/a']), null);
  assert.match(repoProblem('O/A', ['https://github.com/o/a']) ?? '', /already listed/);
  assert.match(repoProblem('o', []) ?? '', /owner\/name/);
});

test('settings fields read and write dotted keys without touching the original', () => {
  const c = config();
  const d = withSetting(c, 'window.opacity', 0.5);
  assert.equal(getSetting(d, 'window.opacity'), 0.5);
  assert.equal(c.window.opacity, 0.96);
  assert.ok(d.tray === c.tray, 'untouched parts are shared');
  assert.equal(getSetting(withSetting(c, 'poll_minutes', 4), 'poll_minutes'), 4);
  assert.equal(getSetting(c, 'window.missing.deeper'), undefined);
  for (const f of SETTING_FIELDS) assert.notEqual(getSetting(c, f.key), undefined, `${f.key} is a Config field`);
});

test('settingsProblems checks every field as Config::problems does', () => {
  assert.deepEqual(settingsProblems(config()), {});
  const bad = (key: string, v: unknown) => Object.keys(settingsProblems(withSetting(config(), key, v)));
  assert.deepEqual(bad('poll_minutes', 0.5), ['poll_minutes']);
  assert.deepEqual(bad('poll_minutes', 1441), ['poll_minutes']);
  assert.deepEqual(bad('poll_minutes', 90), ['stale_minutes'], 'stale must be at least the fetch interval');
  assert.deepEqual(bad('stale_minutes', 10081), ['stale_minutes']);
  assert.deepEqual(bad('window.width', 519), ['window.width']);
  assert.deepEqual(bad('window.height', NaN), ['window.height']);
  assert.deepEqual(bad('window.opacity', 0.1), ['window.opacity']);
  assert.deepEqual(bad('repos', ['o/a', 'x y']), ['repos']);
  assert.deepEqual(bad('repos', ['o/a', 'https://github.com/O/A']), ['repos']);
  assert.deepEqual(bad('shortcuts.toggle_window', 'Ctrl+'), ['shortcuts.toggle_window']);
  assert.deepEqual(bad('shortcuts.toggle_window', ''), [], 'empty turns the shortcut off');
  assert.deepEqual(bad('repos', []), [], 'an empty list is allowed');
});

test('relaunchChanges names the changed fields that need a relaunch', () => {
  const c = config();
  assert.deepEqual(relaunchChanges(c, c), []);
  assert.deepEqual(relaunchChanges(c, withSetting(withSetting(c, 'tray.hide_dock_icon', false), 'poll_minutes', 9)), ['No Dock icon (macOS)']);
});

test('tokenSourceNote names the token the last fetch used', () => {
  assert.equal(tokenSourceNote(null), '', 'nothing to say before the first fetch');
  assert.equal(tokenSourceNote({ source: null, rejected: false }), 'The last fetch found no token.');
  assert.equal(tokenSourceNote({ source: 'config', rejected: false }), 'The last fetch used the token saved here.');
  assert.equal(tokenSourceNote({ source: 'gh CLI', rejected: false }), 'The last fetch used `gh auth token`.');
  assert.equal(tokenSourceNote({ source: '$GH_TOKEN', rejected: true }),
    'The last fetch used $GH_TOKEN, and GitHub rejected it. A token saved here is not used while $GH_TOKEN is set.');
});

test('the toggles hide a repo by any kind it is', () => {
  assert.equal(isRepoHidden('storytold/fonts', 'assets', []), false);
  assert.equal(isRepoHidden('storytold/fonts', 'assets', ['assets']), true);
  assert.equal(isRepoHidden('storytold/fonts', 'assets', ['ci']), false);
  assert.equal(isRepoHidden('tangency-labs/solidcraft', 'app', ['third_party']), true, 'third party');
  assert.equal(isRepoHidden('tangency-labs/solidcraft', 'app', ['app']), true, 'and an app');
  assert.equal(isRepoHidden('someone/mine', 'other', ['third_party']), true, 'not ours, so third party');
  assert.equal(isRepoHidden('someone/mine', 'other', ['app', 'library', 'assets', 'ci', 'tooling']), false);
  assert.equal(isRepoHidden('storytold/mine', 'other', ['app', 'library', 'assets', 'ci', 'tooling', 'third_party']), false, 'no toggle covers it');
});

test('toggling a kind flips it', () => {
  assert.deepEqual(toggleKind([], 'ci'), ['ci']);
  assert.deepEqual(toggleKind(['ci', 'app'], 'ci'), ['app']);
});

test('dragging among visible rows leaves hidden repos in their places', () => {
  assert.deepEqual(reorderVisible(['a', 'H1', 'b', 'c', 'H2'], ['c', 'a', 'b']), ['c', 'H1', 'a', 'b', 'H2']);
  assert.deepEqual(reorderVisible(['a', 'b'], ['b', 'a']), ['b', 'a']);
});
