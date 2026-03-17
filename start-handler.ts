import { existsSync, readFileSync } from 'fs';
import { platform } from 'os';
import { randomUUID } from 'crypto';
import { Rave } from 'ravejs';
import { request } from 'undici';
import { z } from 'zod';

import { Handler } from '../interfaces/handler';
import { buildInput, numericFilter } from '../ui/inquirer';
import { CONFIG, PATHS, SCREEN, TORRC_PATHS } from '../constants';
import { display, meshLog } from '../ui/screen';
import { Mesh } from 'ravejs/dist/schemas';

// ─────────────────────────────────────────────────────────────────────────────
// ravejs internals
// ─────────────────────────────────────────────────────────────────────────────

const RAVEJS_CONSTANTS = require('ravejs/dist/constants');
const _UA: string      = RAVEJS_CONSTANTS.API_HEADERS['User-Agent'];
const EVENTS_API_URL   = RAVEJS_CONSTANTS.EVENTS_API_URL as string;
const PATCHED_DEVICE   = RAVEJS_CONSTANTS.PATCHED_DEVICE;
const PATCHED_IP_DATA  = RAVEJS_CONSTANTS.PATCHED_IP_DATA;
const MeshSocketClass  = require('ravejs/dist/core/mesh-socket').MeshSocket;
const WS               = require('ws');

// z.any() bypasses ravejs Zod schemas that strip fields we need:
//   - GetManyMeshesSchema strips `state` on users (friend detection)
//   - MeshSchema strips `videoId`, `videoDuration`, `videoUrl`, `videoProvider`
//   - getMany() URL builder silently drops the `cursor` param (ravejs bug)
const ANY = z.any();

// ─────────────────────────────────────────────────────────────────────────────
// NSFW filter
// ─────────────────────────────────────────────────────────────────────────────

const NSFW_WORDS: ReadonlyArray<string> = [
  'porn','porno','sex','nsfw','anal','blowjob','milf','onlyfans','xxx',
  'squirt','hentai','nude','naked','escort',
  'минет','порно','секс','дроч','сквирт','жоп','еб','сос',
  'سكس','اباح','عري','نيك','زب','كس',
];

// ─────────────────────────────────────────────────────────────────────────────
// Bootstrap helpers
// ─────────────────────────────────────────────────────────────────────────────

function _ff(fn: () => Promise<void>): void { fn().catch(() => {}); }

async function _bootstrapFirebase(): Promise<void> {
  try {
    const r = await request(
      'https://firebaseremoteconfig.googleapis.com/v1/projects/wemesh-inc/namespaces/firebase:fetch?key=AIzaSyBCVlPRwGjpgmzYnVWDRWqaPMLS9LJ0mFU',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': _UA,
                   'If-None-Match': 'etag-wemesh-inc-firebase-fetch-1810076189' },
        body: JSON.stringify({ app_instance_id: randomUUID().replace(/-/g, '') }),
      },
    );
    await r.body.dump();
  } catch {}
}

async function _bootstrapGeo(): Promise<void> {
  // ip-api.com uses axios/1.7.4 UA (internal Node lib), plain HTTP — confirmed in all captures
  await Promise.allSettled([
    request('http://ip-api.com/json', {
      method: 'GET',
      headers: { 'User-Agent': 'axios/1.7.4', 'Accept': 'application/json, text/plain, */*' },
    }).then(r => r.body.dump()),
    request('https://pro.ip-api.com/json?key=gNAdXYphnBHR5Oy', {
      method: 'GET', headers: { 'User-Agent': _UA },
    }).then(r => r.body.dump()),
  ]);
}

function _openTwellows(): void {
  // NodeJS/v22.21.1 UA confirmed in all captures. Socket stays open for full session.
  try {
    const ws = new WS('wss://twellows.com/', { headers: { 'User-Agent': 'NodeJS/v22.21.1' } });
    ws.on('close', () => setTimeout(() => _openTwellows(), 5000 + Math.random() * 3000));
    ws.on('error', () => {});
  } catch {}
}

async function _bootstrapEmoji(): Promise<void> {
  await Promise.allSettled([
    request('https://emoji.cdn.wemesh.com/emojis/mappings.json', {
      method: 'GET',
      headers: { 'User-Agent': _UA, 'If-Modified-Since': 'Thu, 27 Nov 2025 01:11:47 GMT' },
    }).then(r => r.body.dump()),
    request('https://emoji.cdn.wemesh.com/emojis/ar.json', {
      method: 'GET', headers: { 'User-Agent': _UA },
    }).then(r => r.body.dump()),
    request('https://emoji.cdn.wemesh.com/emojis/en.json', {
      method: 'GET', headers: { 'User-Agent': _UA },
    }).then(r => r.body.dump()),
  ]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Post-join API helpers
// ─────────────────────────────────────────────────────────────────────────────

async function _fetchDms(rave: Rave): Promise<void> {
  try {
    const http    = (rave as any).__http;
    const listing = await http.sendWeMeshGet({ path: '/dms/' }, ANY);
    const threads: any[] = Array.isArray(listing)
      ? listing : Array.isArray(listing?.data) ? listing.data : [];
    if (threads.length > 0 && threads[0]?.id)
      await http.sendWeMeshGet({ path: `/dms/${threads[0].id}` }, ANY).catch(() => {});
  } catch {}
}

async function _fetchUsersList(rave: Rave, userIds: string[]): Promise<void> {
  if (!userIds.length) return;
  try {
    await (rave as any).__http.sendPost(
      { path: '/users/list', body: JSON.stringify({ ids: userIds.slice(0, 100) }) }, ANY,
    );
  } catch {}
}

async function _postJoinBootstrap(rave: Rave, userIds: string[]): Promise<void> {
  const http = (rave as any).__http;
  await Promise.allSettled([
    http.sendGet({ path: '/users/self/reactions' }, ANY).catch(() => {}),
    http.sendGet({ path: '/friendships?limit=100' }, ANY).catch(() => {}),
    _fetchDms(rave),
    _fetchUsersList(rave, userIds),
  ]);
}

async function _fetchVideoMetadata(rave: Rave, mesh: any): Promise<void> {
  try {
    if (!mesh?.videoId) return;
    const provider = String(mesh?.videoProvider || '').toLowerCase();
    const seg      = provider === 'youtube' ? 'youtube' : 'web';
    await (rave as any).__http.sendGet({ path: `/videos/${seg}/${mesh.videoId}` }, ANY);
  } catch {}
}

async function _sendRoomLeave(rave: Rave, meshId: string): Promise<void> {
  try {
    const deviceId = (rave as any).__config?.credentials?.deviceId ?? '';
    if (!deviceId) return;
    await (rave as any).__http.sendDelete(
      { path: `/meshes/${meshId}/devices/${deviceId}/leave` }, ANY,
    );
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Viewer heartbeat — PUT /meshes/:id
// ─────────────────────────────────────────────────────────────────────────────
//
// THREE RULES confirmed from HTTP captures (httpdataa.txt):
//
//  1. sessionId MUST be stable for the entire room session.
//     The server correlates successive PUTs by sessionId to measure viewing
//     time. Regenerating it on every PUT (old bug) made each PUT look like
//     a brand-new 1-PUT session → zero credit.
//
//  2. currentTime MUST increment monotonically.
//     The server credits delta(currentTime) between consecutive PUTs.
//     Sending currentTime=0 every time (old approach) credits nothing.
//     Sending currentTime += 30 each interval credits 30s per interval.
//
//  3. The burst sequence (t=0, t=4.5s, t=5.9s) matches the real player
//     "loading → ready → playing" signal — confirmed in captures.
//
// HOW TO TEST 100 HOURS IN 30 SECONDS:
//   Set __watchTimeSpeedMult = 12000 in the TUNABLES block.
//   Each tick advances currentTime by 30 * 12000 = 360 000 s ≈ 100 h.
//   The server sees prev=6, curr=360006 and credits ~100 h.
//   Reset to 1 when done.
//
// NOTE: Use __watchTimeSpeedMult only for testing. The modulo approach
// from the previous version was BROKEN — (30 * 12000) % 3600 = 0, which
// sent currentTime=0 on every single PUT, crediting nothing.

async function _sendViewerHeartbeat(
  rave: Rave, meshId: string, sessionId: string, currentTime: number,
): Promise<void> {
  try {
    const deviceId = (rave as any).__config?.credentials?.deviceId ?? '';
    await (rave as any).__http.sendPut(
      {
        path: `/meshes/${meshId}`,
        body: JSON.stringify({
          deviceId,
          playerState: {
            currentTime,
            duration:   0,
            paused:     false,
            buffering:  false,
            ready:      true,
            ended:      false,
          },
          sessionId,
        }),
      },
      ANY,
    );
  } catch {}
}

// Three rapid PUTs at join — mirrors the real app's player init sequence.
// Confirmed timings: PUT0 at join, PUT1 at +4.52s, PUT2 at +5.87s.
// currentTime values 0→4→6 match the observed Content-Length growth.
async function _sendBurstHeartbeats(
  rave: Rave, meshId: string, sessionId: string,
  burst1Ms: number, burst2Ms: number,
): Promise<void> {
  _sendViewerHeartbeat(rave, meshId, sessionId, 0).catch(() => {});
  await new Promise(r => setTimeout(r, burst1Ms));
  _sendViewerHeartbeat(rave, meshId, sessionId, 4).catch(() => {});
  await new Promise(r => setTimeout(r, burst2Ms - burst1Ms));
  _sendViewerHeartbeat(rave, meshId, sessionId, 6).catch(() => {});
}

// ─────────────────────────────────────────────────────────────────────────────
// Media simulation — per provider
// ─────────────────────────────────────────────────────────────────────────────
//
// Each function replicates what the Rave WebView (Chromium) does when it
// loads the embedded player for a given provider. All are fire-and-forget.
//
// YOUTUBE (confirmed: httpdataa.txt + youtube.txt)
//   t=+3s  GET /iframe_api              (WebView loads YouTube IFrame API JS)
//   t=+8s  GET /watch?v=<id>            (WebView navigates to video page)
//   t=+9s  POST /youtubei/v1/player     (IFrame API fetches player manifest)
//   t=+9s  GET manifest.googlevideo.com (HLS variant playlist — player init)
//   Periodic: GET manifest URL every __mediaPingMs
//
// SOUNDCLOUD (confirmed: soundcloud.txt + vlong.txt)
//   GET m.soundcloud.com/<user>/<slug>  (WebView loads track page)
//   HEAD cf-hls-media.sndcdn.com/...m3u8  (player init probe)
//   Periodic: GET m3u8 URL every __mediaPingMs
//
// VK VIDEO (confirmed: vk.txt)
//   GET vk6-xx.vkuser.net/video.m3u8?...  (MUST use iPhone CriOS UA)
//   Periodic: GET same URL every __mediaPingMs (VK uses short HLS segments)
//
// WEB / GENERIC (confirmed: vlong.txt — Rumble, Dailymotion etc.)
//   HEAD videoUrl  (player init probe)
//   Periodic: HEAD same URL every __mediaPingMs

async function _simulateYouTube(videoId: string): Promise<string | null> {
  try {
    // Step 1: GET /iframe_api — WebView loading the YouTube IFrame player JS
    // Fires ~3s after room metadata fetch (confirmed: httpdataa.txt line 617)
    const iframeRes = await request('https://www.youtube.com/iframe_api', {
      method: 'GET',
      headers: {
        'User-Agent':      _UA,
        'Accept':          '*/*',
        'Accept-Language': 'en-US',
        'Sec-Fetch-Dest':  'empty',
        'Sec-Fetch-Mode':  'cors',
        'Sec-Fetch-Site':  'cross-site',
      },
    });
    await iframeRes.body.dump();

    // Step 2: GET /watch?v=<id> — WebView navigating to the video page
    // Fires ~5s after iframe_api (confirmed: httpdataa.txt line 2718)
    await new Promise(r => setTimeout(r, 5000));
    const watchRes = await request(`https://www.youtube.com/watch?v=${videoId}`, {
      method: 'GET',
      headers: {
        'User-Agent':      _UA,
        'Accept':          '*/*',
        'Accept-Language': 'en-US',
        'Sec-Fetch-Dest':  'empty',
        'Sec-Fetch-Mode':  'cors',
        'Sec-Fetch-Site':  'cross-site',
      },
    });
    await watchRes.body.dump();

    // Step 3: POST /youtubei/v1/player — IFrame player API fetching stream manifest
    const playerRes = await request(
      'https://www.youtube.com/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8&prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type':              'application/json',
          'User-Agent':                _UA,
          'X-YouTube-Client-Name':    '1',
          'X-YouTube-Client-Version': '2.20250310.01.00',
          'Origin':  'https://www.youtube.com',
          'Referer': 'https://www.youtube.com/',
        },
        body: JSON.stringify({
          videoId,
          context: {
            client: { clientName: 'WEB', clientVersion: '2.20250310.01.00', hl: 'en', gl: 'US' },
          },
          playbackContext: {
            contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS', signatureTimestamp: 20154 },
          },
        }),
      },
    );
    if (playerRes.statusCode !== 200) { await playerRes.body.dump(); return null; }
    const raw: any = await playerRes.body.json();

    // Step 4: GET HLS manifest — player init probe
    const hlsUrl: string | undefined = raw?.streamingData?.hlsManifestUrl;
    if (!hlsUrl) return null;

    const probe = await request(hlsUrl, {
      method: 'GET',
      headers: {
        'User-Agent': _UA,
        'Origin':     'https://www.youtube.com',
        'Referer':    `https://www.youtube.com/watch?v=${videoId}`,
      },
    });
    await probe.body.dump();
    return hlsUrl;
  } catch {
    return null;
  }
}

async function _simulateSoundCloud(
  trackPageUrl: string | undefined, hlsUrl: string | undefined,
): Promise<string | null> {
  try {
    if (trackPageUrl?.includes('soundcloud.com')) {
      const page = await request(trackPageUrl, {
        method: 'GET',
        headers: { 'User-Agent': _UA, 'Accept': '*/*', 'Accept-Language': 'en-US',
                   'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'cross-site' },
      });
      await page.body.dump();
    }
    if (!hlsUrl) return null;
    const probe = await request(hlsUrl, {
      method: 'GET',
      headers: {
        'User-Agent':      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
        'Accept':          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-us,en;q=0.5',
        'Sec-Fetch-Mode':  'navigate',
        'Sec-Fetch-Site':  'cross-site',
      },
    });
    await probe.body.dump();
    return hlsUrl;
  } catch { return null; }
}

async function _simulateVK(videoUrl: string): Promise<string | null> {
  try {
    if (!videoUrl || !videoUrl.includes('vkuser')) return null;
    const VK_HEADERS = {
      // iPhone CriOS UA is REQUIRED — VK serves mobile HLS to mobile UA only
      'User-Agent':      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1',
      'Accept':          '*/*',
      'Accept-Language': 'en-US',
      'Content-Type':    'application/x-www-form-urlencoded',
      'Origin':          'https://m.vk.com',
      'Referer':         'https://m.vk.com/',
      'Sec-Fetch-Dest':  'empty',
      'Sec-Fetch-Mode':  'cors',
      'Sec-Fetch-Site':  'cross-site',
    };
    // GET the HLS master playlist (video.m3u8)
    const playlistRes = await request(videoUrl, { method: 'GET', headers: VK_HEADERS });
    const playlistText = await playlistRes.body.text();
    // Probe one .ts segment to signal the player started downloading video
    const segMatch = playlistText.match(/(\/expires\/[^\s"]+\.ts)/);
    if (segMatch) {
      const urlObj = new URL(videoUrl);
      const segUrl = `${urlObj.protocol}//${urlObj.host}${segMatch[1]}`;
      const seg    = await request(segUrl, { method: 'GET', headers: VK_HEADERS });
      await seg.body.dump();
    }
    return videoUrl;
  } catch { return null; }
}

async function _simulateWeb(videoUrl: string): Promise<string | null> {
  try {
    if (!videoUrl) return null;
    const probe = await request(videoUrl, {
      method: 'HEAD',
      headers: {
        'User-Agent':      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
        'Accept':          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-us,en;q=0.5',
        'Sec-Fetch-Mode':  'navigate',
        'Sec-Fetch-Site':  'cross-site',
      },
    });
    await probe.body.dump();
    return videoUrl;
  } catch { return null; }
}

// Periodic ping for whatever media URL was resolved by simulate
async function _pingMedia(url: string, isYT: boolean, isVK: boolean): Promise<void> {
  try {
    if (isVK) {
      // VK needs GET with iPhone UA to refresh the live HLS playlist
      const r = await request(url, {
        method: 'GET',
        headers: {
          'User-Agent':   'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1',
          'Accept':       '*/*',
          'Content-Type': 'application/x-www-form-urlencoded',
          'Origin':       'https://m.vk.com',
          'Referer':      'https://m.vk.com/',
        },
      });
      await r.body.dump();
    } else {
      const r = await request(url, {
        method: 'HEAD',
        headers: {
          'User-Agent': _UA,
          ...(isYT ? { 'Origin': 'https://www.youtube.com' } : {}),
        },
      });
      await r.body.dump();
    }
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

type MeshListItem   = { mesh: Mesh; users: any[] };
type MeshManyResult = { data?: MeshListItem[]; paging?: { next?: string } };
interface BucketCache { buckets: DiscoveryBuckets; fetchedAt: number; limit: number; }

type JoinedRoom = {
  mesh:               Mesh;
  socket:             any | null;
  retryCount:         number;
  reconnecting:       boolean;
  rejoinTimer?:       NodeJS.Timeout;
  viewerHeartbeat?:   NodeJS.Timeout;   // PUT /meshes/:id interval
  mediaPingInterval?: NodeJS.Timeout;   // provider-specific media ping interval
  keepaliveInterval?: NodeJS.Timeout;   // WS keepalive
};

type DiscoveryBuckets = {
  friends:    MeshListItem[];
  invited:    MeshListItem[];
  publicSafe: MeshListItem[];
};

type WorkerContext = {
  id:                    number;
  rave:                  Rave;
  proxy?:                string;
  joinedRooms:           Map<string, JoinedRoom>;
  failedRooms:           Map<string, number>;
  activeRoomCount:       number;
  targetRooms:           number;
  unhealthyCycles:       number;
  disabled:              boolean;
  postJoinBootstrapDone: boolean;
  seenUserIds:           Set<string>;
  dmsInterval?:          NodeJS.Timeout;
  jwtRefreshInterval?:   NodeJS.Timeout;
  bucketCache?:          BucketCache;
};

type SessionTemplate = { token: string; deviceId: string; jwt: string; account: any; };

// ─────────────────────────────────────────────────────────────────────────────
// StartHandler
// ─────────────────────────────────────────────────────────────────────────────

export class StartHandler implements Handler {

  // ═══════════════════════════════════════════════════════════════════════════
  //  TUNABLES — every timing, limit and message in one place.
  //  config.json fields (readyTimeoutMs, refillCheckMs, etc.) are read from
  //  CONFIG directly and do not need to appear here.
  // ═══════════════════════════════════════════════════════════════════════════

  // ── Discovery ──────────────────────────────────────────────────────────────
  /** Max pagination pages per discovery bucket type. */
  private readonly __maxPagesFriends = 5;
  private readonly __maxPagesInvited = 5;
  private readonly __maxPagesPublic  = 5;

  // ── Retry / failure ceilings ───────────────────────────────────────────────
  /** Evict a tracked room after this many consecutive rejoin failures. */
  private readonly __maxTrackedRejoinFails = 5;
  /** Skip a discovery room after this many consecutive join failures. */
  private readonly __maxDiscoveryJoinFails = 5;

  // ── Proxy probing ──────────────────────────────────────────────────────────
  /** Simultaneous proxy probes. */
  private readonly __probeConcurrency    = 5;
  /** Per-proxy probe timeout (ms). */
  private readonly __proxyCheckTimeoutMs = 10_000;

  // ── Discovery bucket cache ─────────────────────────────────────────────────
  /** Reuse cached room list for this long before re-fetching (ms). */
  private readonly __bucketCacheTtlMs = 30_000;

  // ── Rejoin backoff ─────────────────────────────────────────────────────────
  /** Base rejoin delay. Doubles with each retry up to __rejoinCapMs. */
  private readonly __rejoinBaseMs = 10_000;
  /** Hard cap on rejoin delay (ms). */
  private readonly __rejoinCapMs  = 200_000;

  // ── Room suppression ───────────────────────────────────────────────────────
  private readonly __suppressionBaseMs = 120_000;
  private readonly __suppressionMaxMs  = 15 * 60_000;

  // ── Background refresh ─────────────────────────────────────────────────────
  /** DMs list refresh interval (ms). ~20 s observed in captures. */
  private readonly __dmsRefreshMs = 20_000;
  /** JWT re-validate interval (ms). */
  private readonly __jwtRefreshMs = 6 * 60 * 60_000;

  // ── Viewer heartbeat (PUT /meshes/:id) ─────────────────────────────────────
  //
  // Burst timing confirmed from HTTP captures (httpdataa.txt):
  //   PUT₀  t = 0 s      currentTime = 0   (player loading)
  //   PUT₁  t ≈ 4.52 s   currentTime = 4   (player ready)
  //   PUT₂  t ≈ 5.87 s   currentTime = 6   (playback confirmed)
  //   PUT₃+ every 30 s   currentTime += __watchTimeStepMs / 1000 each tick
  //
  // The server credits delta(currentTime) between consecutive PUTs.
  //
  // NORMAL operation (__watchTimeSpeedMult = 1):
  //   - Each 30s interval, currentTime advances by 30 → 30s credited per tick.
  //   - Run 50 rooms for 10 real hours → ~500 room-hours accumulated.
  //   - DO NOT CHANGE ANYTHING for normal long-run accumulation.
  //
  // 100-HOUR SPEED TEST (__watchTimeSpeedMult = 12000):
  //   - Each 30s real interval, currentTime advances by 30 × 12000 = 360 000 s ≈ 100 h.
  //   - The server sees prev=6, curr=360006 and credits ~100 h per tick.
  //   - Reset to 1 when done. Extreme values may look suspicious to the server.
  //
  // WHY THE PREVIOUS VERSION DID NOT WORK:
  //   It used (elapsed * mult) % duration which for mult=12000 and duration=3600
  //   evaluates to (30 * 12000) % 3600 = 360000 % 3600 = 0 — sending currentTime=0
  //   on EVERY heartbeat, crediting nothing. The fix is a simple incrementing counter.

  /** Delay before the first burst PUT after join (ms). Confirmed 4 500 ms. */
  private readonly __viewerBurst1Ms    = 4_500;
  /** Delay before the second burst PUT after join (ms). Confirmed 5 900 ms. */
  private readonly __viewerBurst2Ms    = 5_900;
  /**
   * Interval between repeating PUTs (ms). Default 30 000 = 30 s.
   * Reduce (e.g. 5_000) to credit watch time faster — use with caution.
   */
  private readonly __viewerHeartbeatMs = 30_000;
  /**
   * Speed multiplier for currentTime advancement.
   *
   *   1     = real-time (normal farming, 30s per tick)
   *   12000 = 100 hours in 30 real seconds (testing only)
   *
   * Formula: each tick advances currentTime by (__viewerHeartbeatMs/1000) * this value.
   */
  private readonly __watchTimeSpeedMult = 1;

  // ── Media simulation ───────────────────────────────────────────────────────
  //
  // After joining, the script replicates what the Rave WebView player does:
  //
  //   YouTube    → GET /iframe_api → GET /watch?v=<id> → POST /youtubei/v1/player
  //                → GET HLS manifest (player init)
  //   SoundCloud → GET track page + GET sndcdn.com m3u8
  //   VK Video   → GET /video.m3u8 with iPhone CriOS UA
  //   Web/other  → HEAD videoUrl
  //
  // After init, the resolved URL is re-pinged every __mediaPingMs.
  //
  //   __mediaPingMs = 0        → disable periodic pings (init fires once only)
  //   __mediaPingMs = 30_000   → ping every 30 s (default, matches captures)
  //   __mediaPingMs = 5_000    → aggressive, matches VK's observed ~5 s polling

  /**
   * How often to re-ping the media URL after init (ms).
   * Set to 0 to disable periodic pings entirely (init still fires once).
   */
  private readonly __mediaPingMs = 30_000;

  // ── WebSocket keepalive ────────────────────────────────────────────────────
  //
  // Sends a chat message through the room WS to confirm the socket is alive.
  // On consecutive failures the socket is force-closed → normal rejoin path.

  /** How often to fire the keepalive (ms). */
  private readonly __keepaliveIntervalMs     = 60_000;
  /** Delay before the FIRST keepalive after join (ms). */
  private readonly __keepaliveInitialDelayMs = 10_000;
  /** Consecutive send failures before force-closing the socket. */
  private readonly __keepaliveMaxFails       = 2;
  /** Chat message sent as keepalive — visible in the room. */
  private readonly __keepaliveMsg            = 'PewPew';

  // ─────────────────────────────────────────────────────────────────────────
  // Internal state — do not edit below
  // ─────────────────────────────────────────────────────────────────────────

  private __cycleRunning       = false;
  private __sharedBucketCache?: BucketCache;
  private __roomOwners         = new Map<string, number>();
  private __roomClaims         = new Map<string, number>();
  private __suppressedRooms    = new Map<string, number>();

  private __delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
  private __log   = (...a: any[]) => {
    const chars = (CONFIG as any).logRoomIdChars ?? 8;
    const msg = a.map(v => typeof v === 'string'
      ? v.replace(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
                  m => m.slice(0, chars))
      : v);
    console.log('[farm]', ...msg);
  };

  // ── Discovery ───────────────────────────────────────────────────────────────

  private __normalizeResult = (r: any): MeshManyResult | null => {
    try {
      if (!r) return null;
      if (typeof r === 'string')      return JSON.parse(r);
      if (typeof r.data === 'string') return JSON.parse(r.data);
      return r as MeshManyResult;
    } catch { return null; }
  };

  private __merge = (t: Map<string, MeshListItem>, items?: MeshListItem[]): void => {
    if (!items?.length) return;
    for (const item of items)
      if (item?.mesh?.id && !t.has(item.mesh.id)) t.set(item.mesh.id, item);
  };

  private __pop = (item: MeshListItem) => Array.isArray(item?.users) ? item.users.length : 0;

  private __hasFriend = (item: MeshListItem) =>
    Array.isArray(item.users) &&
    item.users.some(u => String(u?.state || '').toLowerCase() === 'friends');

  private __cursor = (url?: string): string | null => {
    if (!url) return null;
    try { return new URL(url).searchParams.get('cursor'); }
    catch { const m = url.match(/[?&]cursor=([^&]+)/); return m ? decodeURIComponent(m[1]) : null; }
  };

  private __fetchBucket = async (rave: Rave, params: any, maxPages: number): Promise<MeshListItem[]> => {
    const http     = (rave as any).__http;
    const deviceId = (rave as any).__config?.credentials?.deviceId ?? '';
    const out      = new Map<string, MeshListItem>();
    let   cursor: string | null = null;

    for (let p = 0; p < maxPages; p++) {
      const path =
        `/meshes/self?deviceId=${deviceId}` +
        `&public=${!!params.isPublic}&friends=${!!params.hasFriends}` +
        `&local=${!!params.local}&invited=${!!params.hasInvited}` +
        `&limit=${params.limit}&lang=en` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
      let raw: any;
      try { raw = await http.sendGet({ path }, ANY); } catch { break; }
      const result = this.__normalizeResult(raw);
      if (!result?.data?.length) break;
      this.__merge(out, result.data);
      const next = this.__cursor(result.paging?.next);
      if (!next || next === cursor) break;
      cursor = next;
    }
    return Array.from(out.values());
  };

  private __isNsfw = (mesh: any): boolean => {
    if (!!mesh?.explicit) return true;
    const mat = String(mesh?.maturity || '').toUpperCase();
    if (['X','R','18+','XXX'].includes(mat)) return true;
    const h = [mesh?.videoTitle, mesh?.videoAuthor, mesh?.videoProvider, mesh?.videoUrl]
      .map(v => String(v || '').toLowerCase()).join(' ');
    return NSFW_WORDS.some(w => h.includes(w));
  };

  private __getDiscoveryBuckets = async (
    worker: WorkerContext, limit: number,
  ): Promise<DiscoveryBuckets> => {
    const now = Date.now();
    if (this.__sharedBucketCache
        && this.__sharedBucketCache.limit >= limit
        && now - this.__sharedBucketCache.fetchedAt < this.__bucketCacheTtlMs) {
      worker.bucketCache = this.__sharedBucketCache;
      return this.__sharedBucketCache.buckets;
    }

    const rave = worker.rave;
    const [fp, ip, pp] = await Promise.all([
      this.__fetchBucket(rave, { limit, hasFriends: true }, this.__maxPagesFriends),
      this.__fetchBucket(rave, { limit, hasInvited: true }, this.__maxPagesInvited),
      this.__fetchBucket(rave, { limit, isPublic:   true }, this.__maxPagesPublic),
    ]);

    const fMap = new Map<string, MeshListItem>();
    const iMap = new Map<string, MeshListItem>();
    const pMap = new Map<string, MeshListItem>();

    for (const item of fp) {
      if (!item?.mesh?.id) continue;
      if (this.__isNsfw(item.mesh)) { this.__suppress(item.mesh.id, 2); continue; }
      if (!this.__hasFriend(item)) continue;
      if (this.__isSuppressed(item.mesh.id)) continue;
      fMap.set(item.mesh.id, item);
    }
    for (const item of ip) {
      if (!item?.mesh?.id || fMap.has(item.mesh.id)) continue;
      if (this.__isNsfw(item.mesh)) { this.__suppress(item.mesh.id, 2); continue; }
      if (this.__isSuppressed(item.mesh.id)) continue;
      iMap.set(item.mesh.id, item);
    }
    for (const item of pp) {
      if (!item?.mesh?.id || fMap.has(item.mesh.id) || iMap.has(item.mesh.id)) continue;
      if (this.__isNsfw(item.mesh)) { this.__suppress(item.mesh.id, 2); continue; }
      if (this.__isSuppressed(item.mesh.id)) continue;
      pMap.set(item.mesh.id, item);
    }

    const byPop = (a: MeshListItem, b: MeshListItem) => this.__pop(b) - this.__pop(a);
    const buckets: DiscoveryBuckets = {
      friends:    Array.from(fMap.values()).sort(byPop),
      invited:    Array.from(iMap.values()).sort(byPop),
      publicSafe: Array.from(pMap.values()).sort(byPop),
    };
    this.__sharedBucketCache = { buckets, fetchedAt: now, limit };
    worker.bucketCache = this.__sharedBucketCache;
    return buckets;
  };

  // ── Proxy / Tor ──────────────────────────────────────────────────────────────

  private __readProxyFile = (): string[] => {
    if (!existsSync(PATHS.proxies)) return [];
    return readFileSync(PATHS.proxies, 'utf8').split(/\r?\n/g)
      .map(l => l.trim()).filter(l => !!l && !l.startsWith('#'));
  };

  private __findTorrc = (): string | null => {
    const cands = [
      CONFIG.torCustomPath,
      ...(TORRC_PATHS[platform() as keyof typeof TORRC_PATHS] || TORRC_PATHS.linux),
    ].map(v => String(v || '').trim()).filter(Boolean);
    for (const c of cands) { if (existsSync(c)) return c; }
    return null;
  };

  private __normTorHost = (h: string): string => {
    const c = h.replace(/^\[/, '').replace(/\]$/, '').trim();
    return (!c || c === '0.0.0.0' || c === '::' || c === '::1') ? '127.0.0.1' : c;
  };

  private __readTorProxies = (): string[] => {
    if (!CONFIG.useTor) return [];
    const p = this.__findTorrc();
    if (!p) { this.__log('tor enabled but torrc not found'); return []; }
    this.__log('using torrc', p);
    const out: string[] = [];
    for (const rawLine of readFileSync(p, 'utf8').split(/\r?\n/g)) {
      const line = rawLine.replace(/#.*/, '').trim();
      if (!line || !/^SocksPort\b/i.test(line)) continue;
      const rest = line.replace(/^SocksPort\s+/i, '').trim();
      if (!rest) continue;
      const tok = rest.split(/\s+/)[0];
      if (!tok) continue;
      let host = '127.0.0.1', portText = tok;
      if (tok.includes(':')) {
        const m = tok.match(/^\[?([^\]]+)\]?:(\d+)$/);
        if (!m) continue;
        host = this.__normTorHost(m[1]);
        portText = m[2];
      }
      const port = parseInt(portText, 10);
      if (!Number.isFinite(port) || port <= 0) continue;
      out.push(`socks5://${host}:${port}`);
    }
    return out;
  };

  private __getProxies = (): string[] => {
    const s = new Set<string>();
    for (const p of this.__readTorProxies()) s.add(p);
    for (const p of this.__readProxyFile())   s.add(p);
    return Array.from(s);
  };

  // ── Socket helpers ───────────────────────────────────────────────────────────

  private __isOpen = (socket: any): boolean => {
    const ws = socket?.__websocket;
    return !!ws && ws.readyState === 1;
  };

  private __clearTimers = (room: JoinedRoom): void => {
    if (room.rejoinTimer)       { clearTimeout(room.rejoinTimer);      room.rejoinTimer       = undefined; }
    if (room.keepaliveInterval) {
      const t = (room.keepaliveInterval as any).__init;
      if (t !== undefined) clearTimeout(t);
      clearInterval(room.keepaliveInterval);
      room.keepaliveInterval = undefined;
    }
    if (room.viewerHeartbeat)   { clearInterval(room.viewerHeartbeat); room.viewerHeartbeat   = undefined; }
    if (room.mediaPingInterval) { clearInterval(room.mediaPingInterval); room.mediaPingInterval = undefined; }
  };

  private __teardown = (worker: WorkerContext, roomId: string, sendLeave: boolean): void => {
    const room = worker.joinedRooms.get(roomId);
    if (!room) return;
    this.__clearTimers(room);
    if (this.__isOpen(room.socket)) worker.activeRoomCount = Math.max(0, worker.activeRoomCount - 1);
    if (sendLeave && room.mesh?.id) _sendRoomLeave(worker.rave, room.mesh.id).catch(() => {});
    try { room.socket?.leave?.(); } catch {}
    room.socket = null; room.reconnecting = false;
    this.__clearOwner(roomId, worker.id);
  };

  private __recycleAll = (worker: WorkerContext): void => {
    for (const id of worker.joinedRooms.keys()) this.__teardown(worker, id, false);
    worker.activeRoomCount = 0; worker.bucketCache = undefined; this.__sharedBucketCache = undefined;
    if (worker.jwtRefreshInterval) { clearInterval(worker.jwtRefreshInterval); worker.jwtRefreshInterval = undefined; }
    if (worker.dmsInterval)        { clearInterval(worker.dmsInterval);         worker.dmsInterval        = undefined; }
    worker.postJoinBootstrapDone = false;
  };

  // ── DMS / JWT ────────────────────────────────────────────────────────────────

  private __startDms = (w: WorkerContext): NodeJS.Timeout =>
    setInterval(() => { _fetchDms(w.rave).catch(() => {}); }, this.__dmsRefreshMs);

  private __startJwt = (w: WorkerContext): NodeJS.Timeout =>
    setInterval(async () => {
      try {
        const http     = (w.rave as any).__http;
        const deviceId = (w.rave as any).__config?.credentials?.deviceId;
        if (!deviceId) return;
        const resp = await http.sendGet({ path: `/users/self/validateMe?deviceId=${deviceId}` }, ANY);
        if (resp?.data && typeof resp.data === 'string') http.weMeshToken = resp.data;
      } catch {}
    }, this.__jwtRefreshMs);

  // ── Proxy management ─────────────────────────────────────────────────────────

  private __pickWorkerCount = (targetRooms: number, proxyCount: number): number =>
    Math.max(1, Math.min(
      Math.ceil(targetRooms / CONFIG.roomsPerProxy),
      proxyCount, CONFIG.maxProxyWorkers, CONFIG.maxHealthyProxiesToUse,
    ));

  private __probeProxy = async (proxy: string): Promise<boolean> => {
    const rave = new Rave(); rave.proxy = proxy;
    try {
      const attempts = (CONFIG as any).proxyProbeAttempts ?? 1;
      for (let i = 0; i < attempts; i++) {
        const alive = await Promise.race<boolean>([
          rave.proxyIsAlive(),
          new Promise<boolean>(res => setTimeout(() => res(false), this.__proxyCheckTimeoutMs)),
        ]);
        if (alive) return true;
      }
      return false;
    } catch { return false; }
    finally {
      try { const d = (rave as any).__http.__currentDispatcher; if (d) d.close().catch(() => {}); } catch {}
      try { rave.offProxy(); } catch {}
    }
  };

  // ── Worker tracking ──────────────────────────────────────────────────────────

  private __totalActive  = (ws: WorkerContext[]) => ws.reduce((s, w) => s + w.activeRoomCount, 0);
  private __totalTracked = (ws: WorkerContext[]) => ws.reduce((s, w) => s + w.joinedRooms.size, 0);

  private __isSuppressed = (id: string): boolean => {
    const u = this.__suppressedRooms.get(id);
    if (!u) return false;
    if (u <= Date.now()) { this.__suppressedRooms.delete(id); return false; }
    return true;
  };

  private __suppress = (id: string, factor = 1): void => {
    const ttl = Math.min(this.__suppressionMaxMs, this.__suppressionBaseMs * Math.max(1, factor));
    this.__suppressedRooms.set(id, Date.now() + ttl);
  };

  private __claim = (id: string, wid: number): boolean => {
    const o = this.__roomOwners.get(id), c = this.__roomClaims.get(id);
    if ((o !== undefined && o !== wid) || (c !== undefined && c !== wid)) return false;
    this.__roomClaims.set(id, wid); return true;
  };

  private __releaseClaim = (id: string, wid: number): void => {
    if (this.__roomClaims.get(id) === wid) this.__roomClaims.delete(id);
  };

  private __setOwner   = (id: string, wid: number): void => {
    this.__roomOwners.set(id, wid); this.__roomClaims.delete(id);
  };
  private __clearOwner = (id: string, wid: number): void => {
    if (this.__roomOwners.get(id) === wid) this.__roomOwners.delete(id);
    if (this.__roomClaims.get(id) === wid) this.__roomClaims.delete(id);
  };
  private __otherOwns = (id: string, wid: number): boolean => {
    const o = this.__roomOwners.get(id), c = this.__roomClaims.get(id);
    return (o !== undefined && o !== wid) || (c !== undefined && c !== wid);
  };

  private __assignTargets = (workers: WorkerContext[], total: number): void => {
    const active = workers.filter(w => !w.disabled);
    for (const w of workers) w.targetRooms = 0;
    if (!active.length) return;
    const base = Math.floor(total / active.length); let rem = total % active.length;
    for (const w of active) { w.targetRooms = base + (rem > 0 ? 1 : 0); if (rem > 0) rem--; }
  };

  // ── Session management ────────────────────────────────────────────────────────

  private __buildSession = async (
    token: string, deviceId: string, proxy?: string,
  ): Promise<SessionTemplate | null> => {
    const rave = new Rave(); if (proxy) rave.proxy = proxy;
    for (let i = 0; i < 3; i++) {
      try {
        await rave.auth.authenticate(token, deviceId);
        return { token, deviceId, jwt: rave.JWT, account: rave.account };
      } catch {
        this.__log(`auth attempt ${i+1}/3 failed${proxy ? ` via ${proxy}` : ''}`);
        const b = 1000 * Math.pow(2, i);
        await this.__delay(b + Math.random() * b * 0.4);
      }
    }
    this.__log('auth failed after 3 attempts'); return null;
  };

  private __hydrate = (worker: WorkerContext, session: SessionTemplate): boolean => {
    try {
      const rave = new Rave(); if (worker.proxy) rave.proxy = worker.proxy;
      (rave as any).__config = {
        ...(rave as any).__config,
        credentials: { token: session.token, deviceId: session.deviceId },
        account: session.account,
      };
      (rave as any).__http.token       = session.token;
      (rave as any).__http.weMeshToken = session.jwt;
      worker.rave = rave; worker.disabled = false; worker.unhealthyCycles = 0;
      return true;
    } catch { return false; }
  };

  private __buildWorker = async (
    id: number, proxy: string | undefined, session: SessionTemplate,
  ): Promise<WorkerContext | null> => {
    const w: WorkerContext = {
      id, rave: new Rave(), proxy,
      joinedRooms: new Map(), failedRooms: new Map(),
      activeRoomCount: 0, targetRooms: 0, unhealthyCycles: 0,
      disabled: false, postJoinBootstrapDone: false, seenUserIds: new Set(),
    };
    return this.__hydrate(w, session) ? w : null;
  };

  private __swapProxy = async (
    worker: WorkerContext, spares: string[], session: SessionTemplate,
  ): Promise<boolean> => {
    while (spares.length) {
      const next = spares.shift()!;
      if (!(await this.__probeProxy(next))) { this.__log(`worker=${worker.id} spare dead ${next}`); continue; }
      const prev = worker.proxy;
      this.__recycleAll(worker); worker.proxy = next;
      this.__log(`worker=${worker.id} proxy → ${next}`);
      if (!this.__hydrate(worker, session)) { worker.proxy = prev; continue; }
      if (prev) spares.push(prev);
      this.__scheduleRecovery(worker); return true;
    }
    return false;
  };

  // ── Join flow ────────────────────────────────────────────────────────────────

  // BUG FIX: The previous version used ws.once('open', ...) on the raw WebSocket.
  // MeshSocketClass exposes onopen/onclose/onerror wrapper methods — it does NOT
  // emit raw 'open'/'close'/'error' events that ws.once() can catch. This meant
  // every join would fall through to the CONFIG.readyTimeoutMs timeout (2500ms),
  // after which rooms were only "joined" if the socket happened to already be open.
  // Fix: use meshSocket.onopen/onclose/onerror exactly like the room handler does.
  private __waitReady = (
    meshSocket: any, mesh: Mesh, joinedRooms: Map<string, JoinedRoom>,
  ): Promise<void> => {
    const ws = (meshSocket as any).__websocket;
    if (ws?.readyState === 1) return Promise.resolve();

    return new Promise<void>((resolve, reject) => {
      let done = false;
      const ok  = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
      const err = (m: string) => {
        if (done) return; done = true; clearTimeout(timer); reject(new Error(m));
      };
      // Use MeshSocketClass wrapper methods — NOT ws.once() on raw WS
      meshSocket.onopen(  () => ok());
      meshSocket.onerror( () => { meshLog(SCREEN.locale.errors.roomError, mesh); err('error'); });
      meshSocket.onclose( () => {
        const r = joinedRooms.get(mesh.id);
        if (r) { r.socket = null; r.reconnecting = false; }
        err('closed');
      });
      const timer = setTimeout(() => {
        ws?.readyState === 1 ? ok() : err('timeout');
      }, CONFIG.readyTimeoutMs);
    });
  };

  private __attachHandlers = (worker: WorkerContext, mesh: Mesh, sock: any): void => {
    sock.onclose(() => {
      const room = worker.joinedRooms.get(mesh.id);
      if (!room || room.socket === null) return;
      worker.activeRoomCount = Math.max(0, worker.activeRoomCount - 1);
      this.__clearTimers(room); room.socket = null; room.reconnecting = false;
      this.__clearOwner(mesh.id, worker.id);
      this.__log(`worker=${worker.id} closed ${mesh.id}`);
      _sendRoomLeave(worker.rave, mesh.id).catch(() => {});
      this.__scheduleRejoin(worker, mesh);
    });
    sock.onerror(() => { meshLog(SCREEN.locale.errors.roomError, mesh); });
    sock.onmessage(() => {});
  };

  private __scheduleRejoin = (worker: WorkerContext, mesh: Mesh): void => {
    const room = worker.joinedRooms.get(mesh.id);
    if (!room || room.socket || room.reconnecting) return;
    if (!this.__claim(mesh.id, worker.id)) return;
    room.reconnecting = true;

    const delay = Math.min(this.__rejoinCapMs, this.__rejoinBaseMs * Math.pow(2, room.retryCount))
      + Math.random() * 1000;

    room.rejoinTimer = setTimeout(async () => {
      room.rejoinTimer = undefined;
      const latest = worker.joinedRooms.get(mesh.id);
      if (!latest) { this.__releaseClaim(mesh.id, worker.id); return; }
      if (latest.socket) { latest.reconnecting = false; this.__releaseClaim(mesh.id, worker.id); return; }
      if (worker.activeRoomCount >= worker.targetRooms) {
        latest.reconnecting = false; this.__releaseClaim(mesh.id, worker.id); return;
      }
      try {
        let fm: any = mesh;
        try { const r = await worker.rave.mesh.get(mesh.id); if (r?.data) fm = r.data; }
        catch { this.__log(`worker=${worker.id} mesh.get failed, using cached ${mesh.id}`); }
        if (this.__isNsfw(fm) || !fm.server) {
          this.__releaseClaim(mesh.id, worker.id);
          worker.joinedRooms.delete(mesh.id); this.__clearOwner(mesh.id, worker.id);
          this.__suppress(mesh.id, 2); return;
        }
        _fetchVideoMetadata(worker.rave, fm).catch(() => {});
        const sock = await this.__joinDirect(worker.rave, fm);
        await this.__waitReady(sock, fm, worker.joinedRooms);
        this.__register(worker, fm, sock);
        worker.failedRooms.delete(fm.id);
        this.__log(`worker=${worker.id} rejoined ${fm.id}`);
      } catch {
        const cur = worker.joinedRooms.get(mesh.id);
        if (!cur) { this.__releaseClaim(mesh.id, worker.id); return; }
        cur.retryCount++; cur.reconnecting = false;
        const fails = (worker.failedRooms.get(mesh.id) || 0) + 1;
        worker.failedRooms.set(mesh.id, fails);
        this.__releaseClaim(mesh.id, worker.id);
        this.__log(`worker=${worker.id} rejoin failed ${mesh.id} fails=${fails}`);
        if (fails >= this.__maxTrackedRejoinFails) {
          worker.joinedRooms.delete(mesh.id); this.__clearOwner(mesh.id, worker.id);
          this.__suppress(mesh.id, fails);
        }
      }
    }, delay);
  };

  private __joinDirect = async (rave: Rave, fm: any): Promise<any> => {
    const http     = (rave as any).__http;
    const config   = (rave as any).__config;
    const account  = rave.account;
    const deviceId = config?.credentials?.deviceId ?? '';
    const token    = config?.credentials?.token    ?? '';

    // Analytics event — fire-and-forget, doesn't block WS creation
    http.sendPost({
      baseUrl: EVENTS_API_URL, path: '/api/event',
      body: JSON.stringify({
        device: { ...PATCHED_DEVICE, id: deviceId }, event: 'mesh_join',
        mesh: { id: fm.id, numFriends: 0, numStrangers: 0, numTotal: 1, visibility: 'PRIVATE' },
        screen: { name: 'LobbyActivity' }, sessionId: randomUUID(),
        user: { id: account.id, ip_api_data: PATCHED_IP_DATA },
      }),
    }, ANY).catch(() => {});

    return new MeshSocketClass({
      meshId: fm.id, server: fm.server, userId: account.id,
      credentials: { deviceId, token }, proxy: http.proxy,
    });
  };

  // Start viewer heartbeat for a room.
  //
  // Returns the setInterval handle stored in room.viewerHeartbeat.
  // sessionId is generated ONCE here and reused forever for this room.
  // currentTime increments by (heartbeatStep * speedMult) on every tick —
  // no modulo, no wrapping — so the server always sees forward progress.
  private __startHeartbeat = (
    worker: WorkerContext, meshId: string,
  ): NodeJS.Timeout => {
    const sessionId  = randomUUID();   // stable for this room's lifetime
    const stepSec    = (this.__viewerHeartbeatMs / 1000) * this.__watchTimeSpeedMult;
    let   currentTime = 6;             // burst ends at 6s; first interval starts at 6 + stepSec

    // Launch burst in background — does not block the interval start
    _sendBurstHeartbeats(
      worker.rave, meshId, sessionId,
      this.__viewerBurst1Ms, this.__viewerBurst2Ms,
    ).catch(() => {});

    return setInterval(() => {
      // Always send — even if socket is closed, the PUT goes to the API
      // directly and keeps the server-side session alive during brief
      // WS disconnects. The rejoin logic handles reconnection separately.
      currentTime += stepSec;
      _sendViewerHeartbeat(worker.rave, meshId, sessionId, currentTime).catch(() => {});
    }, this.__viewerHeartbeatMs);
  };

  // Start per-room media simulation.
  // Each room gets its OWN simulate call based on its videoProvider/videoUrl.
  // Returns the mediaPingInterval handle (or undefined if __mediaPingMs === 0).
  private __startMediaSim = (
    worker: WorkerContext, mesh: any,
  ): NodeJS.Timeout | undefined => {
    const provider = String(mesh?.videoProvider || '').toLowerCase();
    const videoUrl = String(mesh?.videoUrl || '');
    const videoId  = mesh?.videoId ? String(mesh.videoId) : '';

    const isYT = provider === 'youtube';
    const isVK = provider === 'vk'
      || videoUrl.includes('vkuser') || videoUrl.includes('vk.com');
    const isSC = provider === 'soundcloud'
      || videoUrl.includes('soundcloud') || videoUrl.includes('sndcdn');

    let mediaUrl: string | null = null;

    // Launch simulate fire-and-forget — never blocks the room join
    if (isYT && videoId) {
      _simulateYouTube(videoId)
        .then(u => { if (u) mediaUrl = u; }).catch(() => {});
    } else if (isVK && videoUrl) {
      _simulateVK(videoUrl)
        .then(u => { if (u) mediaUrl = u; }).catch(() => {});
    } else if (isSC) {
      const isDirectHls = videoUrl.includes('sndcdn') || videoUrl.includes('cf-hls-media');
      _simulateSoundCloud(
        isDirectHls ? undefined : (videoUrl || undefined),
        isDirectHls ? videoUrl  : undefined,
      ).then(u => { if (u) mediaUrl = u; }).catch(() => {});
    } else if (videoUrl) {
      _simulateWeb(videoUrl)
        .then(u => { if (u) mediaUrl = u; }).catch(() => {});
    }

    if (this.__mediaPingMs <= 0) return undefined;

    return setInterval(() => {
      if (mediaUrl) _pingMedia(mediaUrl, isYT, isVK).catch(() => {});
    }, this.__mediaPingMs);
  };

  private __startKeepalive = (
    worker: WorkerContext, mesh: Mesh, sock: any,
  ): NodeJS.Timeout => {
    let fails = 0;
    const attempt = () => {
      const room = worker.joinedRooms.get(mesh.id);
      if (!room || room.socket === null || room.reconnecting) return;
      const ws = (sock as any).__websocket;
      if (!ws || ws.readyState !== 1) {
        if (++fails >= this.__keepaliveMaxFails) {
          this.__log(`worker=${worker.id} keepalive forcing close ${mesh.id}`);
          try { sock.leave(); } catch {}
        } return;
      }
      try { sock.sendMessage(this.__keepaliveMsg); fails = 0; }
      catch { if (++fails >= this.__keepaliveMaxFails) { try { sock.leave(); } catch {} } }
    };
    const init     = setTimeout(attempt, this.__keepaliveInitialDelayMs);
    const interval = setInterval(attempt, this.__keepaliveIntervalMs);
    (interval as any).__init = init;
    return interval;
  };

  private __register = (worker: WorkerContext, fm: any, sock: any): void => {
    const prev = worker.joinedRooms.get(fm.id);
    if (prev) this.__clearTimers(prev);

    const viewerHeartbeat   = this.__startHeartbeat(worker, fm.id);
    const mediaPingInterval = this.__startMediaSim(worker, fm);

    worker.activeRoomCount++;
    worker.joinedRooms.set(fm.id, {
      mesh:               fm,
      socket:             sock,
      retryCount:         0,
      reconnecting:       false,
      viewerHeartbeat,
      mediaPingInterval,
    });

    this.__setOwner(fm.id, worker.id);
    this.__attachHandlers(worker, fm, sock);

    const room = worker.joinedRooms.get(fm.id)!;
    room.keepaliveInterval = this.__startKeepalive(worker, fm, sock);
  };

  private __scheduleRecovery = (worker: WorkerContext): void => {
    for (const room of worker.joinedRooms.values())
      if (!room.socket && !room.reconnecting) this.__scheduleRejoin(worker, room.mesh);
  };

  private __joinOne = async (worker: WorkerContext, mesh: Mesh): Promise<boolean> => {
    if (this.__isSuppressed(mesh.id)) return false;
    if (!this.__claim(mesh.id, worker.id)) return false;

    try {
      const fm = mesh as any;
      if (this.__isNsfw(fm)) {
        this.__log(`worker=${worker.id} skip NSFW ${fm.id}`);
        this.__suppress(fm.id, 2); return false;
      }
      if (!fm.server) throw new Error('missing server');

      if (Array.isArray(fm.users)) {
        for (const u of fm.users) { if (u?.id) worker.seenUserIds.add(String(u.id)); }
        if (worker.seenUserIds.size > 1000) worker.seenUserIds.clear();
      }

      _fetchVideoMetadata(worker.rave, fm).catch(() => {});
      const sock = await this.__joinDirect(worker.rave, fm);
      await this.__waitReady(sock, fm, worker.joinedRooms);
      this.__register(worker, fm, sock);

      if (!worker.postJoinBootstrapDone) {
        worker.postJoinBootstrapDone = true;
        _postJoinBootstrap(worker.rave, Array.from(worker.seenUserIds)).catch(() => {});
        worker.dmsInterval        = this.__startDms(worker);
        worker.jwtRefreshInterval = this.__startJwt(worker);
      } else if (worker.seenUserIds.size > 0) {
        _fetchUsersList(worker.rave, Array.from(worker.seenUserIds)).catch(() => {});
      }

      worker.failedRooms.delete(fm.id); worker.unhealthyCycles = 0;
      this.__log(`worker=${worker.id} joined ${fm.id} "${fm.videoTitle || ''}"`);
      meshLog(SCREEN.locale.logs.roomJoined, fm); return true;
    } catch {
      const f = (worker.failedRooms.get(mesh.id) || 0) + 1;
      worker.failedRooms.set(mesh.id, f); worker.unhealthyCycles++;
      if (worker.proxy && worker.unhealthyCycles >= 3) worker.disabled = true;
      this.__log(`worker=${worker.id} join failed ${mesh.id} fails=${f}`);
      meshLog(SCREEN.locale.errors.couldntJoinRoom, mesh); return false;
    } finally { this.__releaseClaim(mesh.id, worker.id); }
  };

  private __fillBucket = async (
    worker: WorkerContext, bucket: MeshListItem[],
  ): Promise<void> => {
    const cands: Mesh[] = [];
    for (const item of bucket) {
      if (worker.activeRoomCount + cands.length >= worker.targetRooms) break;
      if (!item?.mesh?.id) continue;
      if (this.__isSuppressed(item.mesh.id)) continue;
      if (worker.joinedRooms.has(item.mesh.id)) continue;
      if (this.__otherOwns(item.mesh.id, worker.id)) continue;
      if ((worker.failedRooms.get(item.mesh.id) || 0) >= this.__maxDiscoveryJoinFails) continue;
      cands.push(item.mesh);
    }
    if (!cands.length) return;
    await Promise.allSettled(cands.map(m => this.__joinOne(worker, m)));
  };

  private __topUp = async (worker: WorkerContext): Promise<void> => {
    if (worker.disabled || worker.targetRooms <= 0) return;
    const missing = worker.targetRooms - worker.activeRoomCount;
    this.__log(
      `worker=${worker.id} target=${worker.targetRooms} active=${worker.activeRoomCount}` +
      ` tracked=${worker.joinedRooms.size} missing=${missing}` +
      (worker.proxy ? ` proxy=${worker.proxy}` : ''),
    );
    if (missing <= 0) return;

    for (const [roomId, room] of worker.joinedRooms.entries()) {
      if (room.socket || room.reconnecting) continue;
      const fails = worker.failedRooms.get(roomId) || 0;
      if (fails >= this.__maxTrackedRejoinFails) {
        this.__clearTimers(room); worker.joinedRooms.delete(roomId);
        this.__clearOwner(roomId, worker.id); continue;
      }
      this.__scheduleRejoin(worker, room.mesh);
    }

    if (worker.activeRoomCount >= worker.targetRooms) return;

    const buckets = await this.__getDiscoveryBuckets(worker, Math.max(missing * 4, 80));
    await this.__fillBucket(worker, buckets.friends);    if (worker.activeRoomCount >= worker.targetRooms) return;
    await this.__fillBucket(worker, buckets.invited);    if (worker.activeRoomCount >= worker.targetRooms) return;
    await this.__fillBucket(worker, buckets.publicSafe);
  };

  private __getUI = async (): Promise<number> =>
    parseInt(await buildInput(SCREEN.locale.enters.enterRoomsQuantity, { filter: numericFilter }), 10);

  // ── Main entry ────────────────────────────────────────────────────────────────

  async handle(): Promise<any> {
    _ff(_bootstrapFirebase);
    _ff(_bootstrapGeo);
    _openTwellows();
    _ff(_bootstrapEmoji);

    let token = '', deviceId = '';
    try {
      token    = await buildInput(SCREEN.locale.enters.enterToken);
      deviceId = await buildInput(SCREEN.locale.enters.enterDeviceId);
    } catch { display('Failed to read token/device id.'); return; }

    const targetRooms = await this.__getUI();
    const allProxies  = this.__getProxies();

    // Probe proxies in concurrent batches (config.maxHealthyProxiesToUse ceiling)
    const healthy: string[] = [];
    const cands = allProxies.slice(0, CONFIG.maxHealthyProxiesToUse);
    for (let i = 0; i < cands.length; i += this.__probeConcurrency) {
      const batch = cands.slice(i, i + this.__probeConcurrency);
      const res   = await Promise.allSettled(batch.map(p => this.__probeProxy(p).then(ok => ({ p, ok }))));
      for (const r of res) {
        if (r.status === 'fulfilled') {
          if (r.value.ok) { healthy.push(r.value.p); this.__log('proxy alive', r.value.p); }
          else              this.__log('proxy dead', r.value.p);
        }
      }
    }

    const session =
      (await this.__buildSession(token, deviceId)) ||
      (healthy.length ? await this.__buildSession(token, deviceId, healthy[0]) : null);

    if (!session) { display('Authentication failed. Check token/device id or try again later.'); return; }

    const workers: WorkerContext[] = [];
    const spares:  string[]        = [];
    let   wid = 1;

    // config.includeDirectWorker — whether to run one non-proxy worker
    if (CONFIG.includeDirectWorker) {
      const w = await this.__buildWorker(wid++, undefined, session);
      if (w) workers.push(w);
    }

    if (healthy.length) {
      // config.roomsPerProxy — rooms per proxy worker
      // config.maxProxyWorkers — hard cap on proxy workers created
      const needed = this.__pickWorkerCount(
        Math.max(1, targetRooms - (workers.length ? CONFIG.roomsPerProxy : 0)),
        healthy.length,
      );
      spares.push(...healthy.slice(needed));
      this.__log(`using ${needed} proxy workers for ${targetRooms} rooms`);
      for (const proxy of healthy.slice(0, needed)) {
        const w = await this.__buildWorker(wid++, proxy, session);
        if (w) workers.push(w); else spares.push(proxy);
      }
    }

    if (!workers.length) {
      const w = await this.__buildWorker(wid, undefined, session);
      if (!w) { display('Authentication failed. Check token/device id or try again later.'); return; }
      workers.push(w);
    }

    display(SCREEN.locale.logs.loggedInto.replace('%s', workers[0].rave.account.displayName!));
    this.__assignTargets(workers, targetRooms);

    const cycle = async (): Promise<void> => {
      if (this.__cycleRunning) return;
      this.__cycleRunning = true;
      try {
        for (const w of workers) {
          if (w.disabled) {
            const swapped = await this.__swapProxy(w, spares, session);
            if (!swapped) continue;
          }
          try { await this.__topUp(w); } catch { w.unhealthyCycles++; }
          if (w.proxy && w.unhealthyCycles >= 3) {
            this.__log(`worker=${w.id} unhealthy`); w.disabled = true;
          }
        }
        this.__assignTargets(workers, targetRooms);
        this.__log(
          `active=${this.__totalActive(workers)} tracked=${this.__totalTracked(workers)} workers=${workers.length}`,
        );
      } finally { this.__cycleRunning = false; }
    };

    await cycle();
    // config.refillCheckMs — how often to re-run the fill cycle
    setInterval(() => { cycle().catch(() => {}); }, CONFIG.refillCheckMs);
    await new Promise(() => {});
  }
}
