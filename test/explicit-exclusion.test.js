'use strict';

// Fork-level tests for the explicit-content exclusion (noExplicit) contract.
//
// Runs with the built-in node:test runner and NO installed dependencies: the
// external modules musicSearch.js pulls (request-promise, the sonos-discovery
// logger, fuse.js, settings) are stubbed through a Module._load shim below, so
// `node --test test/` works on a bare checkout. appleDef.js is dependency-free
// and is exercised directly.
//
//   node --test test/explicit-exclusion.test.js

const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

// --- Dependency shim (must be installed before requiring musicSearch) --------

// A per-test-configurable request-promise mock. Each test sets `mockRequest.fn`.
const mockRequest = { fn: () => Promise.resolve({}) };

const loggerStub = {
  info() {}, warn() {}, error() {}, debug() {}, trace() {}
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'request-promise') {
    return function (opts) { return mockRequest.fn(opts); };
  }
  if (request === 'sonos-discovery/lib/helpers/logger') {
    return loggerStub;
  }
  if (request === 'fuse.js') {
    return function Fuse() { this.search = () => []; };
  }
  // settings.js at the repo root, pulled by spotifyDef/libraryDef. libraryDef
  // path.join()s settings.cacheDir at load, so supply a benign directory.
  if (request.endsWith('/settings') || request === '../../settings') {
    return { cacheDir: require('os').tmpdir() };
  }
  return origLoad.apply(this, arguments);
};

// appleDef is pure; require directly. musicSearch needs the shim above.
const appleDef = require('../lib/music_services/appleDef');
const registerMusicSearch = require('../lib/actions/musicSearch');

// --- Helpers -----------------------------------------------------------------

function songResult(trackId, trackName, artistName, explicitness) {
  return {
    wrapperType: 'track',
    isStreamable: true,
    trackId: trackId,
    trackName: trackName,
    artistName: artistName,
    artistId: 999,
    trackExplicitness: explicitness
  };
}

function albumResult(collectionId, collectionName, explicitness) {
  return {
    collectionId: collectionId,
    collectionName: collectionName,
    collectionExplicitness: explicitness
  };
}

// Register the actions against a capturing fake api and return them by name.
function loadActions() {
  const actions = {};
  registerMusicSearch({
    settings: {},
    registerAction: (name, fn) => { actions[name] = fn; }
  });
  return actions;
}

// A fake player whose coordinator records the queue/transport calls it receives.
function makePlayer() {
  const calls = [];
  const coordinator = {
    uuid: 'RINCON_TEST',
    roomName: 'Test',
    state: { playMode: { shuffle: false } },
    clearQueue: () => { calls.push(['clearQueue']); return Promise.resolve(); },
    setAVTransport: (uri) => { calls.push(['setAVTransport', uri]); return Promise.resolve(); },
    addURIToQueue: (uri, md, replace, n) => { calls.push(['addURIToQueue', uri, n]); return Promise.resolve(); },
    play: () => { calls.push(['play']); return Promise.resolve(); },
    on: () => {},
    removeListener: () => {}
  };
  return {
    baseUrl: 'http://player',
    coordinator,
    system: {
      getServiceId: () => '204',
      getServiceType: () => '52231'
    },
    calls
  };
}

// Route the mock request by URL: account scrape -> empty, geo -> US, and the
// iTunes search/lookup responses come from the supplied scenario map keyed by a
// substring of the URL ('search' or 'lookup').
function routeRequest(scenario) {
  return (opts) => {
    const url = (typeof opts === 'string') ? opts : opts.url;
    if (url.indexOf('/status/accounts') !== -1) return Promise.resolve('');
    if (url.indexOf('ipinfo.io') !== -1) return Promise.resolve({ country: 'US' });
    if (url.indexOf('/lookup') !== -1) return Promise.resolve(scenario.lookup);
    if (url.indexOf('/search') !== -1) return Promise.resolve(scenario.search);
    return Promise.resolve({});
  };
}

// --- appleDef.loadTracks: per-track explicit filtering (1.1) ------------------

test('loadTracks skips explicit tracks when noExplicit is set', () => {
  const json = { resultCount: 3, results: [
    songResult(1, 'Clean One', 'A', 'notExplicit'),
    songResult(2, 'Dirty One', 'A', 'explicit'),
    songResult(3, 'Cleaned One', 'A', 'cleaned')
  ] };
  const tracks = appleDef.tracks('song', json, { noExplicit: true });
  assert.strictEqual(tracks.count, 2, 'the explicit track is dropped');
  const names = tracks.queueTracks.map(t => t.trackName);
  assert.deepStrictEqual(names, ['Clean One', 'Cleaned One']);
});

test('loadTracks keeps every streamable track when noExplicit is off (unchanged)', () => {
  const json = { resultCount: 2, results: [
    songResult(1, 'Clean One', 'A', 'notExplicit'),
    songResult(2, 'Dirty One', 'A', 'explicit')
  ] };
  const tracks = appleDef.tracks('song', json);
  assert.strictEqual(tracks.count, 2, 'explicit track is retained with the flag off');
});

test('loadTracks with only explicit matches yields an empty (no-clean) result', () => {
  const json = { resultCount: 1, results: [songResult(2, 'Dirty One', 'A', 'explicit')] };
  const tracks = appleDef.tracks('song', json, { noExplicit: true });
  assert.strictEqual(tracks.count, 0);
});

// --- appleDef.urimeta: clean-edition album selection (1.2) --------------------

test('urimeta album picks the first non-explicit edition under exclusion', () => {
  const resList = { resultCount: 2, results: [
    albumResult(10, 'The Album', 'explicit'),
    albumResult(11, 'The Album (Clean)', 'notExplicit')
  ] };
  const uam = appleDef.urimeta('album', resList, { noExplicit: true });
  assert.ok(uam, 'a UaM is returned when a clean edition exists');
  assert.ok(uam.uri.indexOf('11') !== -1, `clean collectionId 11 selected, got ${uam.uri}`);
});

test('urimeta album returns null when no clean edition exists under exclusion', () => {
  const resList = { resultCount: 1, results: [albumResult(10, 'The Album', 'explicit')] };
  const uam = appleDef.urimeta('album', resList, { noExplicit: true });
  assert.strictEqual(uam, null);
});

test('urimeta album keeps the top match with the flag off (unchanged)', () => {
  const resList = { resultCount: 2, results: [
    albumResult(10, 'The Album', 'explicit'),
    albumResult(11, 'The Album (Clean)', 'notExplicit')
  ] };
  const uam = appleDef.urimeta('album', resList);
  assert.ok(uam.uri.indexOf('10') !== -1, 'top (explicit) edition still chosen when flag is off');
});

// --- Distinct no-clean-match reject token (1.5) ------------------------------

test('the NO_CLEAN_MATCH token is exported and distinct from the generic reject', () => {
  assert.strictEqual(registerMusicSearch.NO_CLEAN_MATCH, 'No non-explicit match was found');
  assert.notStrictEqual(registerMusicSearch.NO_CLEAN_MATCH, 'No matches were found');
});

// --- musicsearch song: distinct reject vs. play (1.1 + 1.5 end-to-end) --------

test('musicsearch song rejects with NO_CLEAN_MATCH when every match is explicit', async () => {
  const actions = loadActions();
  mockRequest.fn = routeRequest({
    search: { resultCount: 1, results: [songResult(2, 'Dirty One', 'A', 'explicit')] }
  });
  const player = makePlayer();
  await assert.rejects(
    actions.musicsearch(player, ['apple', 'song', 'dirty one'], { noExplicit: '1' }),
    (err) => err === registerMusicSearch.NO_CLEAN_MATCH,
    'expected the distinct no-clean-match reject'
  );
  assert.strictEqual(player.calls.length, 0, 'nothing was queued on a no-clean-match');
});

test('musicsearch song plays the clean track under exclusion', async () => {
  const actions = loadActions();
  mockRequest.fn = routeRequest({
    search: { resultCount: 2, results: [
      songResult(2, 'Dirty One', 'A', 'explicit'),
      songResult(1, 'Clean One', 'A', 'notExplicit')
    ] }
  });
  const player = makePlayer();
  await actions.musicsearch(player, ['apple', 'song', 'one'], { noExplicit: '1' });
  const queued = player.calls.filter(c => c[0] === 'addURIToQueue');
  assert.strictEqual(queued.length, 1, 'exactly one clean track queued');
  assert.ok(queued[0][1].indexOf('1') !== -1, 'the clean track (id 1) was queued');
});

test('musicsearch song plays the explicit match unchanged when the flag is off', async () => {
  const actions = loadActions();
  mockRequest.fn = routeRequest({
    search: { resultCount: 1, results: [songResult(2, 'Dirty One', 'A', 'explicit')] }
  });
  const player = makePlayer();
  await actions.musicsearch(player, ['apple', 'song', 'dirty one'], {});
  const queued = player.calls.filter(c => c[0] === 'addURIToQueue');
  assert.strictEqual(queued.length, 1, 'the explicit track still plays with the flag off');
});

// --- artisttopsongs: follow-on / thin-catalog suppression (1.3 + 1.4) ---------

test('artisttopsongs rejects with NO_CLEAN_MATCH when the catalog is all explicit', async () => {
  const actions = loadActions();
  mockRequest.fn = routeRequest({
    // entity=musicArtist resolution succeeds...
    search: { resultCount: 1, results: [{ artistId: 555, artistName: 'A' }] },
    // ...but the artist's own tracks are all explicit -> filtered to nothing.
    lookup: { resultCount: 2, results: [
      { artistId: 555, artistName: 'A' }, // artist wrapper (no isStreamable)
      songResult(2, 'Dirty One', 'A', 'explicit')
    ] }
  });
  const player = makePlayer();
  await assert.rejects(
    actions.artisttopsongs(player, ['apple', 'A'], { noExplicit: '1' }),
    (err) => err === registerMusicSearch.NO_CLEAN_MATCH,
    'thin clean catalog becomes a no-clean-match, not a station fallback'
  );
  const stationStarts = player.calls.filter(c => c[0] === 'setAVTransport' && String(c[1]).indexOf('radio') !== -1);
  assert.strictEqual(stationStarts.length, 0, 'no artist radio station was started under exclusion');
});

test('artisttopsongs on a non-apple service rejects rather than playing a station under exclusion', async () => {
  const actions = loadActions();
  const player = makePlayer();
  await assert.rejects(
    actions.artisttopsongs(player, ['spotify', 'A'], { noExplicit: '1' }),
    (err) => err === registerMusicSearch.NO_CLEAN_MATCH
  );
});

// Restore the loader once the suite has been defined/registered.
test.after(() => { Module._load = origLoad; });
