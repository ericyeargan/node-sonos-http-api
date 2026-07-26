'use strict';
const request = require('request-promise');
const fs = require("fs");
const logger = require('sonos-discovery/lib/helpers/logger');
const isRadioOrLineIn = require('../helpers/is-radio-or-line-in');
const scheduleArtistStationFollowon = require('../helpers/artist-station-followon');

// How many of an artist's own tracks to queue for an `artisttopsongs` play
// before the artist-station follow-on takes over on a natural queue end.
const ARTIST_TOP_SONGS_LIMIT = 10;

// Distinct rejection used when explicit-exclusion (noExplicit) is active and,
// after filtering, no non-explicit result survives. Kept SEPARATE from the
// generic 'No matches were found' so a client can tell "everything matched was
// explicit" apart from "nothing matched at all". The home-agent adapter matches
// on this exact string; treat it as a wire contract (see fork README).
const NO_CLEAN_MATCH = 'No non-explicit match was found';

// A request carries the noExplicit policy when the query param is present and
// truthy (?noExplicit=1). Parsed out-of-band from the path in sonos-http-api.js.
function isNoExplicit(query) {
  if (!query) return false;
  const v = query.noExplicit;
  return v === '1' || v === 'true' || v === '' || v === true;
}

const appleDef = require('../music_services/appleDef');
const spotifyDef = require('../music_services/spotifyDef');
const deezerDef = require('../music_services/deezerDef');
const eliteDef = deezerDef.init(true);
const libraryDef = require('../music_services/libraryDef');

const musicServices = ['apple','spotify','deezer','elite','library'];
const serviceNames = {apple:'Apple Music',spotify:'Spotify',deezer:'Deezer',elite:'Deezer',library:'Library'};
const musicTypes = ['album','song','station','load','playlist'];

var country = '';
var accountId = '';
var accountSN = '';
var searchType = 0;
var settings = {};

function getService(service) {
  if (service == 'apple') {
    return appleDef;
  } else
  if (service == 'spotify') {
    return spotifyDef;
  } else
  if (service == 'deezer') {
    return deezerDef;
  } else
  if (service == 'elite') {
    return eliteDef;
  } else
  if (service == 'library') {
    return libraryDef;
  }
}

function applyAccountOverride(service) {
  // Modern Sonos firmware returns an empty <ZPSupportInfo/> from /status/accounts,
  // so the scrape above finds nothing and the account serial (sn) is left empty.
  // Radio/station URIs (x-sonosapi-radio) require a valid sn, so allow an override
  // via settings.json: { "accounts": { "apple": "5" } }. Keyed by service name so
  // the same fallback works for every streaming service broken by the empty endpoint.
  if (settings.accounts && settings.accounts[service] != null) {
    var override = settings.accounts[service];
    if (typeof override === 'object') {
      if (!accountSN && override.sn != null) accountSN = String(override.sn);
      if (!accountId && override.id != null) accountId = String(override.id);
    } else if (!accountSN) {
      accountSN = String(override);
    }
  }
}

function getAccountId(player, service)
{
  accountId = '';
  accountSN = '';

  if (service != 'library') {
    return request({url: player.baseUrl + '/status/accounts',json: false})
      .then((res) => {
        var actLoc = res.indexOf(player.system.getServiceType(serviceNames[service]));

        if (actLoc != -1) {
          var idLoc = res.indexOf('<UN>', actLoc)+4;
          var snLoc = res.indexOf('SerialNum="', actLoc)+11;

          accountId = res.substring(idLoc,res.indexOf('</UN>',idLoc));
          accountSN = res.substring(snLoc,res.indexOf('"',snLoc));
        }

        applyAccountOverride(service);

        return Promise.resolve();
      });
  } else {
    return Promise.resolve();
  }
}

function getRequestOptions(serviceDef, url) {
  const headers = serviceDef.headers();
  return {
    url: url,
    json: true,
    headers: headers,
  }
};

function doSearch(service, type, term)
{
  var serviceDef = getService(service);
  var url = serviceDef.search[type];
  var authenticate = serviceDef.authenticate;

  term = decodeURIComponent(term);

  // Check for search type specifiers 
  if (term.indexOf(':') > -1) {
    var newTerm = '';
    var artistPos = term.indexOf('artist:');
    var albumPos  = term.indexOf('album:');
    var trackPos  = term.indexOf('track:');
    var nextPos = -1;
    var artist = '';
    var album = '';
    var track  = '';
    
    if (artistPos > -1) {
      nextPos = (albumPos < trackPos)?albumPos:trackPos; 
      artist = term.substring(artistPos+7,(artistPos < nextPos)?nextPos:term.length);
    }
    if (albumPos > -1) {
      nextPos = (trackPos < artistPos)?trackPos:artistPos; 
      album = term.substring(albumPos+6,(albumPos < nextPos)?nextPos:term.length);
    }
    if (trackPos > -1) {
      nextPos = (albumPos < artistPos)?albumPos:artistPos; 
      track = term.substring(trackPos+6,(trackPos < nextPos)?nextPos:term.length);
    }
      
    newTerm = serviceDef.term(type, term, artist, album, track);
      
  } else {
    newTerm = (service == 'library')?term:encodeURIComponent(term);
  }
    
  if (type == 'song') {
    searchType = (trackPos > -1)?1:((artistPos > -1)?2:0);
  }  
  url += newTerm;
  
  if (service == 'library') {
    return Promise.resolve(libraryDef.searchlib(type, newTerm));
  } else
  if ((serviceDef.country != '') && (country == '')) {
    return request({url: 'http://ipinfo.io',
                   json: true})
           .then((res) => {
             country = res.country;
             url += serviceDef.country + country;
             return authenticate().then(() => request(getRequestOptions(serviceDef, url)));
           });
  } else {
    if (serviceDef.country != '') {
      url += serviceDef.country + country;
    }
      
    return authenticate().then(() => request(getRequestOptions(serviceDef, url)));
  }
}

Array.prototype.shuffle=function(){
  var len = this.length,temp,i
  while(len){
    i=Math.random()*len-- >>> 0;
    temp=this[len],this[len]=this[i],this[i]=temp;
  }
  return this;
}

function loadTracks(player, service, type, tracksJson, opts)
{
  var tracks = getService(service).tracks(type, tracksJson, opts);
  
  if ((service == 'library') && (type == 'album')) {
    tracks.isArtist = true;
  } else 
  if (type != 'album') {
    if (searchType == 0) {
      // Determine if the request was for a specific song or for many songs by a specific artist
      if (tracks.count > 1) {
        var artistCount = 1;
        var trackCount = 1;
        var artists = tracks.queueTracks.map(function(track) {
              return track.artistName.toLowerCase();
            }).sort();
        var songs = tracks.queueTracks.map(function(track) {
              return track.trackName.toLowerCase();
            }).sort();

        var prevArtist=artists[0];
        var prevTrack=songs[0];

        for (var i=1; i < tracks.count;i++) {
          if (artists[i] != prevArtist) {
            artistCount++;
            prevArtist = artists[i];
          }
          if (songs[i] != prevTrack) {
            trackCount++;
            prevTrack = songs[i];
          }  
        }
        tracks.isArtist = (trackCount/artistCount > 2);
      }
    } else {
      tracks.isArtist = (searchType == 2);
    }
  }
 
  //To avoid playing the same song first in a list of artist tracks when shuffle is on
  if (tracks.isArtist && player.coordinator.state.playMode.shuffle) {
    tracks.queueTracks.shuffle();  
  }
 
  return tracks;
}


function musicSearch(player, values, opts) {
  const service = values[0];
  const type = values[1];
  const term = values[2];
  const followOnArtistStation = !!(opts && opts.followOnArtistStation);
  const noExplicit = !!(opts && opts.noExplicit);
  const queueURI = 'x-rincon-queue:' + player.coordinator.uuid + '#0';
 
  if (musicServices.indexOf(service) == -1) {
    return Promise.reject('Invalid music service');
  } 

  if (musicTypes.indexOf(type) == -1) {
    return Promise.reject('Invalid type ' + type);
  }
  
  if ((service == 'library') && ((type == 'load') || libraryDef.nolib())) {
    return libraryDef.load(player, (type == 'load'));
  }

  return getAccountId(player, service)
    .then(() => {
      return doSearch(service, type, term);
    })
    .then((resList) => {
      const serviceDef = getService(service);
      serviceDef.service(player, accountId, accountSN, country);
      if (serviceDef.empty(type, resList)) {
        return Promise.reject('No matches were found');
      } else {
        var UaM = null; 
      
        if (type == 'station') {
          UaM = serviceDef.urimeta(type, resList);

          // Fresh-playback: clear any residual queue so it can't resume under the
          // station. Radio plays from the AVTransport source, not the queue, so
          // clearing first does not interrupt it. Placed after the empty() match
          // check above, so a no-match leaves the queue untouched.
          return player.coordinator.clearQueue()
            .then(() => player.coordinator.setAVTransport(UaM.uri, UaM.metadata))
            .then(() => player.coordinator.play());
        } else
        if ((type == 'album' || type =='playlist') && (service != 'library')) {
          UaM = serviceDef.urimeta(type, resList, { noExplicit: noExplicit });

          // Under exclusion the album path returns no UaM when the wider search
          // held no non-explicit edition — a no-clean-match, not a hard no-match.
          if (!UaM) {
            return Promise.reject(NO_CLEAN_MATCH);
          }

          return player.coordinator.clearQueue()
            .then(() => player.coordinator.setAVTransport(queueURI, ''))
            .then(() => player.coordinator.addURIToQueue(UaM.uri, UaM.metadata, true, 1))
            .then(() => player.coordinator.play());
        } else { // Play songs
          var tracks = loadTracks(player, service, type, resList, { noExplicit: noExplicit });

          if (tracks.count == 0) {
            // resList was non-empty (empty() passed above), so under exclusion a
            // zero count means every match was explicit — a distinct no-clean-match.
            return Promise.reject(noExplicit ? NO_CLEAN_MATCH : 'No matches were found');
          } else {
            // A song search can trip the isArtist heuristic when a title has many
            // distinctly-named versions (Live, Remastered, ...) by one artist. The
            // songstation follow-on wants exactly ONE requested song, then the
            // artist station — so force the single-song path when it is requested,
            // regardless of the heuristic.
            if (tracks.isArtist && !followOnArtistStation) {  // Play numerous songs by the specified artist
              return player.coordinator.clearQueue()
                .then(() => player.coordinator.setAVTransport(queueURI, ''))
                .then(() => player.coordinator.addURIToQueue(tracks.queueTracks[0].uri, tracks.queueTracks[0].metadata, true, 1))
                .then(() => player.coordinator.play())
                .then(() => {
                // Do not return promise since we want to be considered done from the calling context
                  tracks.queueTracks.slice(1).reduce((promise, track, index) => {
                    return promise.then(() => player.coordinator.addURIToQueue(track.uri, track.metadata, true, index + 2));
                  }, Promise.resolve());
                });
            } else { // Play the one specified song
              // Fresh-playback: replace the queue with just this song rather than
              // inserting it next, so prior queue entries don't resume after it.
              // Mirrors the album/artist branches above. Reached only after the
              // tracks.count == 0 reject, so a no-match leaves the queue untouched.
              const song = tracks.queueTracks[0];

              // Song -> artist station follow-on: build the artist station from
              // the matched song's own artistId now, while setService() state is
              // fresh, and close over it. When the song ends naturally the helper
              // starts it so the room keeps playing. Apple Music only, and only
              // when this play was routed through the follow-on action.
              // Suppress the follow-on under exclusion: an artist radio station is
              // an unfilterable stream, so continuing into it would breach the policy.
              let stationUaM = null;
              if (followOnArtistStation && !noExplicit && service === 'apple' && song.artistId) {
                try {
                  stationUaM = serviceDef.artiststation(song.artistId, song.artistName);
                } catch (err) {
                  stationUaM = null;
                }
              }

              return player.coordinator.clearQueue()
                .then(() => player.coordinator.setAVTransport(queueURI, ''))
                .then(() => player.coordinator.addURIToQueue(song.uri, song.metadata, true, 1))
                .then(() => player.coordinator.play())
                .then(() => {
                  // Detached, fire-and-forget (like the isArtist append above):
                  // the play is already considered done from the calling context.
                  if (stationUaM) {
                    scheduleArtistStationFollowon(player, song.uri, stationUaM);
                  }
                });
            }
          }
        }
      }
    });
}

// Artist -> the artist's own top songs, then the artist station.
//
// "Play <artist>" used to render as an Apple Music artist STATION (radio), whose
// first track is not guaranteed to be by the requested artist. Instead, resolve
// the artist to a single Apple Music identity (entity=musicArtist), queue up to
// ARTIST_TOP_SONGS_LIMIT of that artist's OWN tracks (itunes lookup by artistId,
// so every track is genuinely theirs), play them, and — when the queue ends
// naturally — continue with that same artist's radio station so the room keeps
// playing. Apple Music only; other services keep the artist-as-station behavior.
function artistTopSongs(player, service, term, opts) {
  const noExplicit = !!(opts && opts.noExplicit);
  if (service !== 'apple') {
    // Only Apple Music exposes the artistId lookup this needs. The fallback is a
    // bare artist radio station — unfilterable — so under exclusion refuse it as
    // a no-clean-match rather than play an unfiltered stream.
    if (noExplicit) {
      return Promise.reject(NO_CLEAN_MATCH);
    }
    return musicSearch(player, [service, 'station', term]);
  }

  const queueURI = 'x-rincon-queue:' + player.coordinator.uuid + '#0';

  return getAccountId(player, service)
    .then(() => doSearch(service, 'station', term)) // entity=musicArtist match
    .then((resList) => {
      const serviceDef = getService(service);
      serviceDef.service(player, accountId, accountSN, country);
      if (serviceDef.empty('station', resList)) {
        return Promise.reject('No matches were found');
      }

      const artistId = resList.results[0].artistId;
      const artistName = resList.results[0].artistName;

      // Build the follow-on station now, from the resolved artistId, while
      // setService() state (sid/accountSN) is fresh. Same artist as the tracks.
      // Skipped entirely under exclusion: the follow-on is an unfilterable radio
      // stream, so leaving stationUaM null both suppresses the natural-end
      // follow-on and forces the thin-catalog case below into a no-clean-match.
      let stationUaM = null;
      if (!noExplicit) {
        try {
          stationUaM = serviceDef.artiststation(artistId, artistName);
        } catch (err) {
          stationUaM = null;
        }
      }

      // Fetch the artist's own tracks from that resolved artistId (not a fuzzy
      // song term-search). Over-fetch; loadTracks dedups and we slice to the cap.
      var url = serviceDef.artistsongs(artistId, 25);
      if (country != '') {
        url += serviceDef.country + country;
      }

      return request(getRequestOptions(serviceDef, url)).then((lookupJson) => {
        var tracks = serviceDef.tracks('song', lookupJson, { noExplicit: noExplicit });

        // No streamable tracks resolved (thin/blocked catalog): fall back to the
        // artist station so the request still plays something for the artist.
        // Under exclusion stationUaM is null, so this becomes the distinct
        // no-clean-match reject rather than an unfilterable station fallback.
        if (tracks.count == 0) {
          if (!stationUaM) {
            return Promise.reject(noExplicit ? NO_CLEAN_MATCH : 'No matches were found');
          }
          return player.coordinator.clearQueue()
            .then(() => player.coordinator.setAVTransport(stationUaM.uri, stationUaM.metadata))
            .then(() => player.coordinator.play());
        }

        var queueTracks = tracks.queueTracks.slice(0, ARTIST_TOP_SONGS_LIMIT);

        // Fresh-playback: replace the queue with the artist's tracks and play.
        return player.coordinator.clearQueue()
          .then(() => player.coordinator.setAVTransport(queueURI, ''))
          .then(() => player.coordinator.addURIToQueue(queueTracks[0].uri, queueTracks[0].metadata, true, 1))
          .then(() => player.coordinator.play())
          .then(() => {
            // Detached (like the isArtist append): the play is already done from
            // the caller's perspective. Append the rest, then arm the follow-on
            // for a natural end of the WHOLE queue, passing every queued track uri
            // so the interruption guard recognises any of our tracks as "ours".
            queueTracks.slice(1).reduce((promise, track, index) => {
              return promise.then(() => player.coordinator.addURIToQueue(track.uri, track.metadata, true, index + 2));
            }, Promise.resolve())
              .then(() => {
                if (stationUaM) {
                  scheduleArtistStationFollowon(player, queueTracks.map((t) => t.uri), stationUaM);
                }
              })
              .catch((err) => logger.warn(`artisttopsongs: failed to queue/arm follow-on: ${err}`));
          });
      });
    });
}

module.exports = function (api) {
  settings = api.settings || {};
  // noExplicit rides as an out-of-band query param (?noExplicit=1), parsed from
  // the URL in sonos-http-api.js and handed to actions as the third arg. It is
  // never part of the path/term, so the plain (flag-off) contract is unchanged.
  api.registerAction('musicsearch', (player, values, query) => {
    return musicSearch(player, values, { noExplicit: isNoExplicit(query) });
  });
  // Play an artist's own top songs, then continue with that artist's radio
  // station on a natural queue end. Path: /{room}/artisttopsongs/{service}/{term}.
  // Distinct action so the plain musicsearch contract is unchanged.
  api.registerAction('artisttopsongs', (player, values, query) => {
    return artistTopSongs(player, values[0], values[1], { noExplicit: isNoExplicit(query) });
  });
  // Like musicsearch song, but on a natural song end continue with the matched
  // song's artist radio station. Path: /{room}/songstation/{service}/{term}.
  // Kept a distinct action so the plain musicsearch contract is unchanged.
  api.registerAction('songstation', (player, values, query) => {
    return musicSearch(player, [values[0], 'song', values[1]], { followOnArtistStation: true, noExplicit: isNoExplicit(query) });
  });
  libraryDef.read();
};

// Distinct no-clean-match reject token, exported as the wire contract the
// home-agent adapter matches on to render its "couldn't find a non-explicit
// version" reply (kept separate from the generic 'No matches were found').
module.exports.NO_CLEAN_MATCH = NO_CLEAN_MATCH;
