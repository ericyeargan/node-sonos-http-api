'use strict';
const logger = require('sonos-discovery/lib/helpers/logger');

// Song -> artist station follow-on.
//
// After a single song is played from the queue, keep the room playing by
// starting the song's artist radio station when the song ends NATURALLY. A
// station is a radio stream (set on the AVTransport), not a queue item, so it
// cannot be appended after the song in one queue; it has to be a second action
// taken when the song finishes. We model this on the TTS announcement helper
// (single-player-announcement.js): listen for `transport-state`, act on STOPPED,
// and bound the wait so no listener leaks.
//
// Best-effort by construction: the song play has already been reported a success
// to the caller; anything here only logs on failure.

// Pending follow-ons keyed by coordinator uuid, so a later play on the same
// coordinator supersedes an earlier still-armed follow-on.
const pending = {};

// Wait at most this long for a song to end before giving up the listener, in
// case STOPPED never cleanly arrives (network blip, grouping change). Tracks are
// minutes long; this is a generous backstop, not the expected lifetime.
const MAX_WAIT_MS = 20 * 60 * 1000;

// How close elapsed must get to the track duration (seconds) for a STOPPED to
// count as a natural end rather than a deliberate user stop. Heuristic — tune
// against observed transport-state payloads on the live system.
const NATURAL_END_SLACK_S = 12;

// Extract the stable Apple Music track id from a track uri, e.g.
// "x-sonos-http:song%3a1440650711.mp4?sid=204&flags=8232&sn=5" -> "1440650711".
// Returns null when the uri is absent or not an Apple song uri (e.g. a radio
// stream), which the interruption guard treats as "no longer our song".
function songTrackId(uri) {
  if (typeof uri !== 'string') return null;
  const m = uri.match(/song(?::|%3a)(\d+)/i);
  return m ? m[1] : null;
}

function clearPending(key, entry) {
  if (pending[key] === entry) {
    delete pending[key];
  }
}

// Schedule the follow-on. Fire-and-forget: returns nothing and never rejects.
//   player    - the Player the song was played on (coordinator re-resolved at trigger time)
//   songUris  - the track URI we queued (string), or the array of URIs we queued.
//               Used to detect interruption: a STOPPED counts as "ours" only if
//               the current track is one of these (or, when the current uri is
//               absent, we're still playing from our queue). A single song and a
//               multi-track artist queue both work — the array form lets the last
//               track of a queue still be recognised as ours.
//   stationUaM- { uri, metadata } of the artist station to start on natural end
function scheduleArtistStationFollowon(player, songUris, stationUaM) {
  const uriList = Array.isArray(songUris) ? songUris : [songUris];
  const ourIds = new Set(uriList.map(songTrackId).filter(Boolean));
  if (!player || !player.coordinator || ourIds.size === 0 || !stationUaM || !stationUaM.uri) {
    return;
  }

  const armedCoordinator = player.coordinator;
  const key = armedCoordinator.uuid;

  // Supersede any prior pending follow-on for this coordinator.
  if (pending[key]) {
    armedCoordinator.removeListener('transport-state', pending[key].listener);
    clearTimeout(pending[key].timer);
    delete pending[key];
  }

  // Track the last progress seen while playing: transport-state fires on
  // transitions, not on a ticker, so the elapsed reported at STOPPED can be
  // unreliable. Remember the furthest progress so we can tell a natural end
  // (played through) from a deliberate stop (cut short).
  let lastElapsed = 0;
  let lastDuration = 0;
  // The track id currently playing from our queue. Reset the progress tracking
  // when it advances, so the natural-end check applies to the track that is
  // actually ending — i.e. the LAST track of a multi-track queue — rather than a
  // stale max carried over from an earlier, possibly longer, track. For a single
  // song this never changes, so behaviour is identical to before.
  let curTrackId = null;

  const entry = {};

  const launchStation = () => {
    // Resolve the coordinator at trigger time, not arm time (grouping may have
    // changed). If the room is no longer where we expect, abort.
    const coordinator = player.coordinator;
    if (!coordinator || coordinator.uuid !== key) {
      logger.debug('artist-station-followon: coordinator changed, skipping');
      return Promise.resolve();
    }
    return coordinator.clearQueue()
      .then(() => coordinator.setAVTransport(stationUaM.uri, stationUaM.metadata))
      .then(() => coordinator.play())
      .then(() => logger.info(`artist-station-followon: started artist station on ${coordinator.roomName}`))
      .catch((err) => logger.warn(`artist-station-followon: failed to start artist station: ${err}`));
  };

  const listener = (state) => {
    if (!state) return;

    if (state.playbackState !== 'STOPPED') {
      // Still playing/paused — remember progress for the natural-end check.
      if (state.currentTrack) {
        const playingId = songTrackId(state.currentTrack.uri);
        if (playingId && playingId !== curTrackId) {
          // Advanced to a new track in our queue — reset progress so the
          // natural-end check measures the track that actually ends.
          curTrackId = playingId;
          lastElapsed = 0;
        }
        if (typeof state.elapsedTime === 'number' && state.elapsedTime > lastElapsed) {
          lastElapsed = state.elapsedTime;
        }
        if (state.currentTrack.duration) {
          lastDuration = state.currentTrack.duration;
        }
      }
      return;
    }

    // STOPPED: this is our one shot — tear down regardless of what we decide.
    armedCoordinator.removeListener('transport-state', listener);
    clearTimeout(entry.timer);
    clearPending(key, entry);

    const currentTrack = state.currentTrack || {};
    const elapsed = Math.max(lastElapsed, (typeof state.elapsedTime === 'number') ? state.elapsedTime : 0);
    const duration = currentTrack.duration || lastDuration;

    // Interruption guard: if the active source is no longer our song, the user
    // (or another command) changed playback during the track — leave it alone.
    // Compare on the stable Apple track id, NOT the full URI: Sonos rewrites the
    // uri's `flags` between what we enqueue (8224) and what it plays back (8232),
    // so exact-string equality gives a false "source changed". If the current
    // uri is empty (some firmwares report none at STOPPED), fall back to "are we
    // still playing from our queue" via the coordinator's avTransportUri.
    const curId = songTrackId(currentTrack.uri);
    const avTransportUri = player.coordinator && player.coordinator.avTransportUri;
    const stillOurs = curId
      ? ourIds.has(curId)
      : (typeof avTransportUri === 'string' && avTransportUri.indexOf('x-rincon-queue') === 0);
    if (!stillOurs) {
      logger.debug('artist-station-followon: source changed during song, skipping artist station');
      return;
    }

    // Natural-end guard: only continue into the station if the song played
    // through. A deliberate stop short of the end must not trigger it.
    const naturalEnd = duration > 0 && elapsed >= (duration - NATURAL_END_SLACK_S);
    if (!naturalEnd) {
      logger.debug(`artist-station-followon: stop at ${elapsed}s of ${duration}s is not a natural end, skipping`);
      return;
    }

    launchStation();
  };

  entry.listener = listener;
  entry.timer = setTimeout(() => {
    armedCoordinator.removeListener('transport-state', listener);
    clearPending(key, entry);
    logger.debug('artist-station-followon: timed out waiting for song end, listener removed');
  }, MAX_WAIT_MS);

  armedCoordinator.on('transport-state', listener);
  pending[key] = entry;
  logger.debug(`artist-station-followon: armed for ${armedCoordinator.roomName}`);
}

module.exports = scheduleArtistStationFollowon;
