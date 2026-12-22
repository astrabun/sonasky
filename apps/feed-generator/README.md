# @sonasky/app-feed-generator

A Bluesky [custom feed generator](https://atproto.com/guides/custom-feed-tutorial)
that serves **one reverse-chronological feed per active SonaSky species label** - the feed
for label `X` is the recent posts authored by accounts that currently carry label `X` -
plus an **"All SonaSky Users"** feed of posts from any account with any SonaSky species
label, a **"SonaSky Trending"** feed of the same population ranked by recent engagement,
and a **"SonaSky Comet"** feed of recent posts ranked by how many labeled accounts have
liked or reposted them (discovering posts popular with SonaSky users but may extend outside
the user base a bit more).

The feed catalog (record keys, `at://` URIs, `bsky.app` links) lives in
[`@sonasky/feeds-def`](../../packages/feeds-def) so front-ends can link to a label's feeds.
Setting `TRENDING_PER_SPECIES=true` also defines/serves a trending feed per species label.

## How it works

One process runs eight things:

1. **Label sync** - subscribes to each realm's Ozone labeler via
   `com.atproto.label.subscribeLabels`, keeping the `account_label` table and an in-memory
   DID set in sync, honoring `neg` retractions. Label values are normalized (`Red_Panda` ->
   `red-panda`) to match `@sonasky/labels-def` ids. Per-realm stream seq in Redis
   (`feeds:labels:seq:<realm>`); with none saved it replays the labeler's full history.
   Startup waits (up to 2 min) for each realm's backlog to be applied before the
   post/interaction streams start. If a labeler errors mid-replay, the progress so far is
   kept and the stream reconnects from the last applied seq with backoff.
2. **Post stream consumer** - reads the main `app.bsky.feed.post` Jetstream firehose and
   stores every post whose author is a currently-labeled account. Cursor in Redis
   (`feeds:jetstream:cursor`). Only posts seen after an account is known to be labeled are
   captured, and only as far back as the cursor - a fresh Redis defaults to "now" (no
   historical backfill) unless seeded, see below.
3. **Interaction stream consumer** - reads the `app.bsky.feed.like` and
   `app.bsky.feed.repost` Jetstream firehoses and stores every like/repost whose author is a
   currently-labeled account (row dropped when the like/repost is undone). Cursor in Redis
   (`feeds:jetstream:interactions:cursor`). Same cursor-seeding caveat.
4. **Content-visibility consumer** - reads the
   `app.bsky.actor.contentVisibilityDeclaration` Jetstream firehose and keeps the `opt_out`
   table / in-memory DID set in sync with each account's
   `hideFromAlgorithmicRecommendations` flag (record key `self`; a delete reverts to not
   hidden). Cursor in Redis (`feeds:jetstream:contentVisibility:cursor`). Every feed here is
   an algorithmic recommendation surface, so an opted-out account's posts are never ingested
   and never returned by any skeleton; opting in also drops the author's already-stored
   posts. Declarations published before this consumer existed are seeded with
   `pnpm feed-generator:backfill-content-visibility` (walks labeled DIDs, resolves each PDS,
   reads the `self` record).
5. **Prune job** - hourly, drops `post` and `interaction` rows older than
   `POST_RETENTION_DAYS` (default 7).
6. **Trending refresh** - every 15 min, scores the last 24h of posts from labeled accounts
   (engagement / age falloff, counts pulled from the AppView `app.bsky.feed.getPosts`) and
   rebuilds the `trending:all` Redis sorted set the "SonaSky Trending" feed is served from
   (plus `trending:species:<label>` sets when `TRENDING_PER_SPECIES=true`). Tuning constants
   are at the top of [`src/consumers/trending.ts`](./src/consumers/trending.ts); the shared
   scoring/hydration helpers live in [`src/consumers/ranking.ts`](./src/consumers/ranking.ts).
7. **Picks refresh** - every 15 min, groups the last 24h of `interaction` rows by post,
   scores each post by its weighted count of distinct labeled likers/reposters (repost =
   2x like) with the same age falloff, and rebuilds the `interacted:all` sorted set the
   "SonaSky Comet" feed is served from. Constants at the top of
   [`src/consumers/interacted.ts`](./src/consumers/interacted.ts).
8. **HTTP server** - serves the XRPC endpoints:
   - `GET /.well-known/did.json` - the `did:web:<SERVICE_HOSTNAME>` document
   - `GET /xrpc/app.bsky.feed.describeFeedGenerator`
   - `GET /xrpc/app.bsky.feed.getFeedSkeleton?feed=<at-uri>&limit=&cursor=`

Feeds are non-personalized.

## Pinned posts

[`src/pinnedPosts.ts`](./src/pinnedPosts.ts) is a hand-maintained list of posts to pin into
feeds (edit + redeploy to change). Each entry:

```ts
{ uri: "at://did:plc:.../app.bsky.feed.post/xyz",
  feeds: ["rabbit"],   // feed selectors - omit or ["*"] = every feed
  position: 0 }         // 0-indexed slot from the top; default 0
```

`feeds` selectors: `"all"` (global reverse-chron), `"trending"` (global trending),
`"interacted"` (global "SonaSky Comet"), `"<labelId>"` (a species' reverse-chron feed),
`"<labelId>.trending"` (a species' trending feed), `"*.chrono"` / `"*.trending"` (every feed
of that kind), `"*"` (everything).

Pins are injected into the **first page only** (requests with no `cursor`), de-duplicated
from the organic results, and clamped into the visible page. Cursor continuity is preserved,
so no organic post is dropped or duplicated across pages. At least one organic slot is always
kept (pins beyond `limit - 1` are ignored).

The plan for having this here is mainly if I want to pin a feedback/announcement post.

## Running locally (not in Docker)

`docker-compose.yml` is written for the self-contained prod stack, where feed-generator itself
also runs in a container on the same internal network, so it doesn't publish Postgres/Redis to
the host. Running feed-generator itself locally (`pnpm feed-generator:start`, not in Docker)
needs those ports published - `docker-compose.local.yml` does that (loopback only):

```
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d postgres redis
pnpm feed-generator:migrate
pnpm feed-generator:start
```

Always pass `-f docker-compose.local.yml` explicitly like this - it is **not** named
`docker-compose.override.yml` on purpose, so a bare `docker compose up` (as prod's deploy runs
it) never picks it up automatically.

## Backfilling a local dev copy

By default, a fresh local instance (empty Redis) only tails Jetstream from the moment it
starts - `account_label` catches up in full from Ozone automatically, but `post`/`interaction`
start empty. To match prod's last N hours instead:

```
pnpm feed-generator:backfill-jetstream-cursor            # seeds a 24h-ago cursor in Redis
pnpm feed-generator:backfill-content-visibility           # optional: seed opt_out too
pnpm feed-generator:start                                 # replays from the seeded cursor, then tails live
```

[`src/scripts/backfillJetstreamCursor.ts`](./src/scripts/backfillJetstreamCursor.ts) just
rewinds the `feeds:jetstream:cursor` / `feeds:jetstream:interactions:cursor` Redis keys to N
hours ago (`--hours=`, default 24) - the actual replay is done by the normal post/interaction
stream consumers reading that cursor on next boot, the same code path as live tailing. It
refuses to touch a non-local-looking `REDIS_URL` without confirmation, and won't overwrite an
existing cursor unless passed `--force`. How far back it can actually reach depends on how
much history your Jetstream endpoint retains (commonly on the order of a day).

## Data store

Postgres (w/ Kysely). Migrations live in `src/db/migrations/` and run automatically on
startup; run them standalone with `pnpm feed-generator:migrate`.

## Env

See [.env.example](./.env.example). For the compose stack the only DB knob is
`POSTGRES_PASSWORD` (generate with `openssl rand -hex 16`) - compose builds `DATABASE_URL`
from it and starts Postgres with the same value. Also `SERVICE_HOSTNAME`,
`CLOUDFLARE_TUNNEL_TOKEN`, `SONASKY_BSKY_USER` / `SONASKY_BSKY_PASS` (publisher account),
and one `{REALM}_OZONE_SERVICE_USER_DID` per realm in `@sonasky/labels-def`.
`DATABASE_URL` / `REDIS_URL` / `PORT` in `.env` are only for running locally without Docker.

## Publishing the feed records

After adding/removing labels in `@sonasky/labels-def`, publish the
`app.bsky.feed.generator` records (owned by the main SonaSky account). The record key is a
stable 16-hex-char hash of the label id - the raw ids can't be used because some species
names trip the PDS record-key slur filter. `getFeedSkeleton` maps the rkey back to a label.

```
pnpm feed-generator:publish      # idempotent create/update, preserves createdAt
pnpm feed-generator:unpublish    # deletes records whose rkey is no longer an active label
pnpm feed-generator:purge        # DESTRUCTIVE: deletes ALL feed records; prompts for the
                                 # account handle to confirm (--yes to skip). Wipes a test account.
```

CI (`.github/workflows/publish-feeds.yml`) runs `publish` on pushes to `main` that touch
`packages/labels-def/**` or `apps/feed-generator/**`.

## Deploy

Self-contained stack in [`docker-compose.yml`](./docker-compose.yml): the service plus its
own `postgres`, `redis`, and `cloudflared` sidecar. From this directory:

```
cp .env.example .env   # fill in the values
docker compose up -d --build
```

The tunnel ingress rule (`feeds.sonasky.app` --> `http://feed-generator:8080`) and its DNS
record are configured out-of-repo.
