#!/usr/bin/env node
/**
 * A Eureka media server set up the way Pantry Host's "Choose from media
 * source" picker needs it, for local development and as a starting point
 * for your own.
 *
 * Pantry Host's browser page talks to the Eureka server directly, from
 * another origin. Two things follow, and Eureka's handler does both when
 * told to (3.0.0-alpha.25; `eureka-server --allow-origin … --public-url …`
 * is the same from the command line):
 *
 *  1. `allowOrigin`: every response carries CORS headers, the file bytes
 *     included, since the recipe form fetches the chosen photo to copy it
 *     into /uploads.
 *  2. `publicUrl`: entries carry absolute URLs. Root-relative ones
 *     (/sources/…) would resolve against the Pantry Host page and show
 *     broken thumbnails.
 *
 * What this script adds to the stock command is the second browser below
 * (recipes), on the same port, and defaults that suit local development.
 *
 * The server has no sign-in. It binds to 127.0.0.1 unless EUREKA_HOST says
 * otherwise, lists the folder read-only, and answers only the origins in
 * EUREKA_ALLOW_ORIGIN. Put anything wider behind your own network boundary
 * (LAN, tailnet, a reverse proxy with auth).
 *
 *   EUREKA_MEDIA_ROOT    folder to list            (default ./public/uploads)
 *   EUREKA_PORT          port                      (default 3900)
 *   EUREKA_HOST          interface to bind         (default 127.0.0.1)
 *   EUREKA_PUBLIC_URL    how browsers reach it     (default http://localhost:{port})
 *   EUREKA_ALLOW_ORIGIN  comma-separated origins   (default http://localhost:3000,http://127.0.0.1:3000)
 *   EUREKA_SOURCE_NAME   name shown in the picker  (default media)
 *   EUREKA_RECIPE_FEED   `off` to leave out the recipe browser below
 *   EUREKA_RECIPE_FEED_URL  the feed indexer        (default https://feed.pantryhost.app)
 *
 * A second, separate browser is served under /recipes/: recipes shared on
 * the AT Protocol, newest first across every publisher and per publisher,
 * each pictured as an index card (eureka-recipe-source.mjs). It has its own
 * API root so the photo picker never lists recipes and the recipe browser
 * never lists your files. It reads public data from the feed indexer and
 * Bluesky's image CDN.
 *
 * Then set EUREKA_API_URL (on /settings, or in .env.local) to
 * EUREKA_PUBLIC_URL with a trailing slash.
 *
 * For S3-compatible storage, Google Drive or WebDAV, swap
 * createFilesystemSource for createS3Source / createGoogleDriveSource /
 * createWebDavSource from the same package.
 */
import http from 'node:http';
import path from 'node:path';
import { createEurekaHandler, createFilesystemSource } from '@markuptips/eureka-server';
import { createRecipeFeedSource } from './eureka-recipe-source.mjs';

const port = Number(process.env.EUREKA_PORT ?? 3900);
const host = process.env.EUREKA_HOST ?? '127.0.0.1';
const root = path.resolve(process.env.EUREKA_MEDIA_ROOT ?? './public/uploads');
const publicUrl = (process.env.EUREKA_PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');
const name = process.env.EUREKA_SOURCE_NAME ?? 'media';
const allowOrigin = (process.env.EUREKA_ALLOW_ORIGIN ?? 'http://localhost:3000,http://127.0.0.1:3000')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);
// The same for both browsers: who may read them, and how they are reached.
const reach = { allowOrigin, publicUrl };

const handle = createEurekaHandler({
  sources: [createFilesystemSource({ id: 0, name, root, readOnly: true })],
  basePath: '/',
  ...reach,
});

const recipeFeed = (process.env.EUREKA_RECIPE_FEED ?? 'on').toLowerCase() !== 'off';
const recipes = recipeFeed
  ? createRecipeFeedSource({
      id: 0,
      name: 'recipes',
      // Absolute already: an entry's own fields (the card's photo) are not
      // ones the handler knows to make absolute.
      urlPrefix: `${publicUrl}/sources/recipes`,
      ...(process.env.EUREKA_RECIPE_FEED_URL ? { feedUrl: process.env.EUREKA_RECIPE_FEED_URL } : {}),
      log: (msg) => console.log(`[eureka] recipes: ${msg}`),
    })
  : null;
// Its own handler and API root (/recipes/media/…); its files are served at
// /sources/recipes/…, which the first handler does not claim.
const handleRecipes = recipes ? createEurekaHandler({ sources: [recipes], basePath: '/recipes', ...reach }) : null;
if (recipes && name === 'recipes') {
  console.error('[eureka] EUREKA_SOURCE_NAME cannot be "recipes" while the recipe browser is on');
  process.exit(1);
}

const server = http.createServer(async (req, res) => {
  try {
    const forRecipes =
      handleRecipes && /^\/(recipes|sources\/recipes)(\/|$)/.test(new URL(req.url ?? '/', 'http://x').pathname);
    if (await (forRecipes ? handleRecipes : handle)(req, res)) return;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (err) {
    console.error('[eureka]', err);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Server error' }));
  }
});

server.listen(port, host, () => {
  console.log(`[eureka] listing ${root} (read-only) at ${publicUrl}/ on ${host}:${port}`);
  console.log(`[eureka] answering origins: ${allowOrigin.join(', ')}`);
  console.log(`[eureka] set EUREKA_API_URL=${publicUrl}/ in Pantry Host`);
  if (recipes) {
    console.log(`[eureka] recipes on the AT Protocol at ${publicUrl}/recipes/`);
    recipes.warm();
  }
});
