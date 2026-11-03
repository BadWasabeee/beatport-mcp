import { API_BASE, getToken, log } from "./auth.ts";

interface RequestOpts {
  method?: string;
  query?: Record<string, string | number>;
  body?: unknown;
}

/**
 * Authed request against /v4. Retries exactly once on 401 with a fresh
 * full-flow token (covers server-side session/token revocation).
 * Unwraps a top-level `results` key when present.
 */
async function request<T>(path: string, opts: RequestOpts = {}, retrying = false): Promise<T> {
  const token = await getToken(retrying);
  const url = new URL(`${API_BASE}${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    url.searchParams.set(k, String(v));
  }

  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  if (res.status === 401 && !retrying) {
    log("got 401, re-authenticating once");
    return request<T>(path, opts, true);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `${opts.method ?? "GET"} ${path} failed: HTTP ${res.status} ${res.statusText}` +
        (detail ? ` — ${detail.slice(0, 500)}` : ""),
    );
  }
  if (res.status === 204) return undefined as T;

  const json = (await res.json()) as Record<string, unknown>;
  if (json !== null && typeof json === "object" && "results" in json) {
    return json.results as T;
  }
  return json as T;
}

// ---------------------------------------------------------------- verified

export interface Account {
  id: number;
  username: string;
  email: string;
  first_name?: string;
  last_name?: string;
}

/** GET /my/account — known-good; doubles as the auth smoke test. */
export function whoami(): Promise<Account> {
  return request<Account>("/my/account");
}

interface RawTrack {
  id: number;
  name: string;
  mix_name?: string;
  artists?: { name: string }[];
  bpm?: number;
  key?: { name: string };
  release?: { name: string };
  slug?: string;
}

export interface TrackMatch {
  id: number;
  title: string;
  mix: string | null;
  artists: string[];
  bpm: number | null;
  key: string | null;
  release: string | null;
  url: string;
}

/** GET /catalog/search — verified live; with type=tracks the array comes back under a `tracks` key. */
export async function searchTracks(query: string, perPage = 10): Promise<TrackMatch[]> {
  const { tracks = [] } = await request<{ tracks?: RawTrack[] }>("/catalog/search", {
    query: { q: query, type: "tracks", per_page: perPage },
  });
  return tracks.map((t) => ({
    id: t.id,
    title: t.name,
    mix: t.mix_name ?? null,
    artists: (t.artists ?? []).map((a) => a.name),
    bpm: t.bpm ?? null,
    key: t.key?.name ?? null,
    release: t.release?.name ?? null,
    url: `https://www.beatport.com/track/${t.slug ?? "-"}/${t.id}`,
  }));
}

// ------------------------------------------------- playlists (verified live 2026-07-11)

export interface Playlist {
  id: number;
  name: string;
  track_count?: number;
  is_public?: boolean;
}

/** GET /my/playlists/ — paginated (`next` URL + `results`); fetches every page. */
export async function listPlaylists(): Promise<Playlist[]> {
  const all: Playlist[] = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await request<Playlist[]>("/my/playlists/", {
      query: { page, per_page: 100 },
    });
    all.push(
      ...batch.map((p) => ({
        id: p.id,
        name: p.name,
        track_count: p.track_count,
        is_public: p.is_public,
      })),
    );
    if (batch.length < 100) break;
  }
  return all;
}

/** POST /my/playlists/ {name} → 201 with the new playlist. */
export function createPlaylist(name: string): Promise<Playlist> {
  return request<Playlist>("/my/playlists/", { method: "POST", body: { name } });
}

export interface AddedTrack {
  id: number;
  position: number;
  track_id: number;
  track_available: boolean;
}

/** POST /my/playlists/{id}/tracks/bulk/ {track_ids} — batch add, returns per-track results. */
export async function addTracksToPlaylist(
  playlistId: number,
  trackIds: number[],
): Promise<AddedTrack[]> {
  const res = await request<{ items?: AddedTrack[] }>(
    `/my/playlists/${playlistId}/tracks/bulk/`,
    { method: "POST", body: { track_ids: trackIds } },
  );
  return res.items ?? [];
}

// ------------------------------------------- playlist tracks (verified live 2026-11-04)

interface RawPlaylistEntry {
  id: number;
  position: number;
  track: RawTrack & { key?: { name: string; camelot_number?: number; camelot_letter?: string } };
}

export interface PlaylistTrack {
  entry_id: number;
  position: number;
  track_id: number;
  title: string;
  mix: string | null;
  artists: string[];
  bpm: number | null;
  key: string | null;
  camelot: string | null;
}

/** GET /my/playlists/{id}/tracks/ — paginated like /my/playlists/; fetches every page, in order. */
export async function getPlaylistTracks(playlistId: number): Promise<PlaylistTrack[]> {
  const all: PlaylistTrack[] = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await request<RawPlaylistEntry[]>(`/my/playlists/${playlistId}/tracks/`, {
      query: { page, per_page: 100 },
    });
    all.push(
      ...batch.map(({ id, position, track: t }) => ({
        entry_id: id,
        position,
        track_id: t.id,
        title: t.name,
        mix: t.mix_name ?? null,
        artists: (t.artists ?? []).map((a) => a.name),
        bpm: t.bpm ?? null,
        key: t.key?.name ?? null,
        camelot:
          t.key?.camelot_number != null ? `${t.key.camelot_number}${t.key.camelot_letter ?? ""}` : null,
      })),
    );
    if (batch.length < 100) break;
  }
  return all.sort((a, b) => a.position - b.position);
}

interface PlaylistEntryIds {
  count: number;
  tracks: AddedTrack[];
}

/** GET /my/playlists/{id}/tracks/ids/ — unpaginated entry/track id list, sorted by position. */
async function getPlaylistEntryIds(playlistId: number): Promise<AddedTrack[]> {
  const res = await request<PlaylistEntryIds>(`/my/playlists/${playlistId}/tracks/ids/`);
  if (res.tracks.length !== res.count) {
    throw new Error(
      `GET /my/playlists/${playlistId}/tracks/ids/ returned ${res.tracks.length} of ${res.count} entries`,
    );
  }
  return [...res.tracks].sort((a, b) => a.position - b.position);
}

/**
 * Reorder a playlist to match `trackIds` exactly. Refuses unless `trackIds` is a permutation
 * of the playlist's current tracks (duplicates included). Writes every position in one
 * PATCH /my/playlists/{id}/tracks/bulk/ {items: [{item_id, position}]} — nothing is
 * deleted or re-added — then reads the order back and fails loud on any mismatch.
 */
export async function reorderPlaylist(playlistId: number, trackIds: number[]): Promise<AddedTrack[]> {
  const current = await getPlaylistEntryIds(playlistId);

  // track_id -> entry ids in current order (a track can appear more than once)
  const entriesByTrack = new Map<number, number[]>();
  for (const e of current) {
    entriesByTrack.set(e.track_id, [...(entriesByTrack.get(e.track_id) ?? []), e.id]);
  }

  const items: { item_id: number; position: number }[] = [];
  const unknown: number[] = [];
  trackIds.forEach((trackId, i) => {
    const entryId = entriesByTrack.get(trackId)?.shift();
    if (entryId === undefined) unknown.push(trackId);
    else items.push({ item_id: entryId, position: i + 1 });
  });
  const missing = [...entriesByTrack.entries()].flatMap(([t, ids]) => ids.map(() => t));
  if (unknown.length || missing.length || trackIds.length !== current.length) {
    throw new Error(
      `refusing to reorder playlist ${playlistId}: track_ids must be exactly its current ` +
        `${current.length} tracks (got ${trackIds.length}).` +
        (unknown.length ? ` Not in playlist (or extra copies): ${unknown.join(", ")}.` : "") +
        (missing.length ? ` Missing from track_ids: ${missing.join(", ")}.` : ""),
    );
  }

  await request(`/my/playlists/${playlistId}/tracks/bulk/`, { method: "PATCH", body: { items } });

  const after = await getPlaylistEntryIds(playlistId);
  const got = after.map((e) => e.track_id);
  if (got.length !== trackIds.length || got.some((t, i) => t !== trackIds[i])) {
    throw new Error(
      `PATCH /my/playlists/${playlistId}/tracks/bulk/ succeeded but read-back order differs: ` +
        `expected [${trackIds.join(", ")}], got [${got.join(", ")}]`,
    );
  }
  return after;
}
