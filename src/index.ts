import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { log } from "./auth.ts";
import {
  addTracksToPlaylist,
  createPlaylist,
  getPlaylistTracks,
  listPlaylists,
  reorderPlaylist,
  searchTracks,
  whoami,
} from "./client.ts";

const server = new McpServer({ name: "beatport", version: "0.1.0" });

/** Wrap a tool handler: JSON result on success, fail-loud isError on failure. */
function handler<A extends unknown[]>(fn: (...args: A) => Promise<unknown>) {
  return async (...args: A) => {
    try {
      const result = await fn(...args);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`tool error: ${message}`);
      return {
        content: [{ type: "text" as const, text: `Error: ${message}` }],
        isError: true,
      };
    }
  };
}

server.registerTool(
  "whoami",
  {
    description:
      "Return the authenticated Beatport account. Use as an auth smoke test before other calls.",
    inputSchema: {},
  },
  handler(() => whoami()),
);

server.registerTool(
  "search_tracks",
  {
    description:
      "Search the Beatport catalog for tracks. Returns candidate matches with id, title, mix, " +
      "artists, bpm, key, and release so the best match can be picked. Query works best as " +
      '"artist title" in one string.',
    inputSchema: {
      query: z.string().describe('Search text, e.g. "Bicep Glue"'),
      limit: z.number().int().min(1).max(50).default(10).describe("Max results to return"),
    },
  },
  handler(({ query, limit }) => searchTracks(query, limit)),
);

server.registerTool(
  "list_playlists",
  {
    description:
      "List all of the user's Beatport playlists with id, name, track_count, and visibility.",
    inputSchema: {},
  },
  handler(() => listPlaylists()),
);

server.registerTool(
  "create_playlist",
  {
    description: "Create a new Beatport playlist by name and return it (including its id).",
    inputSchema: {
      name: z.string().min(1).describe("Playlist name"),
    },
  },
  handler(({ name }) => createPlaylist(name)),
);

server.registerTool(
  "add_tracks_to_playlist",
  {
    description:
      "Add tracks (by Beatport track id, from search_tracks) to a playlist (by id, from " +
      "list_playlists/create_playlist). Batch call — pass all ids at once. Returns the " +
      "position and availability of each added track.",
    inputSchema: {
      playlist_id: z.number().int().describe("Target playlist id"),
      track_ids: z.array(z.number().int()).min(1).describe("Beatport track ids to add"),
    },
  },
  handler(({ playlist_id, track_ids }) => addTracksToPlaylist(playlist_id, track_ids)),
);

server.registerTool(
  "get_playlist_tracks",
  {
    description:
      "List every track in a playlist (by id, from list_playlists) in playlist order, with " +
      "entry_id, position, track_id, title, mix, artists, bpm, key, and Camelot key.",
    inputSchema: {
      playlist_id: z.number().int().describe("Playlist id"),
    },
  },
  handler(({ playlist_id }) => getPlaylistTracks(playlist_id)),
);

server.registerTool(
  "reorder_playlist",
  {
    description:
      "Reorder a playlist's tracks. track_ids must be exactly the playlist's current track ids " +
      "(from get_playlist_tracks), in the desired order — no additions or removals; the call " +
      "refuses otherwise. Moves tracks in place (nothing deleted), then verifies by reading the " +
      "order back. Returns the new entries with positions.",
    inputSchema: {
      playlist_id: z.number().int().describe("Playlist id"),
      track_ids: z
        .array(z.number().int())
        .min(1)
        .describe("All of the playlist's Beatport track ids, in the new order"),
    },
  },
  handler(({ playlist_id, track_ids }) => reorderPlaylist(playlist_id, track_ids)),
);

const transport = new StdioServerTransport();
await server.connect(transport);
log("stdio server started");
