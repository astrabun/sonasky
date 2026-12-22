import { decode, decodeFirst } from "@atcute/cbor";
import { generateRealmsOptions } from "@sonasky/labels-def";
import WebSocket from "ws";
import { db } from "../db/index.ts";
import { isServedLabel } from "../feeds.ts";
import { labeledDids } from "../labeledDids.ts";
import { redis } from "../utils/redis.ts";
import { resolveLabelerUrl } from "../utils/labelerEndpoints.ts";

/** A connection's backlog is considered drained once no frame arrives for this long. */
const CATCHUP_IDLE_MS = 3_000;
/** Startup stops waiting on a realm's first catch-up after this long (it keeps syncing). */
const STARTUP_CATCHUP_MAX_MS = 2 * 60_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;

const cursorKey = (realm: string) => `feeds:labels:seq:${realm}`;

const normalizeVal = (val: string): string => val.toLowerCase().replaceAll("_", "-");

interface StreamLabel {
  src: string;
  uri: string;
  val: string;
  neg?: boolean;
  cts: string;
}

interface FrameHeader {
  op: number;
  t?: string;
}

/**
 * Account labels only (bare-DID subject; post/profile labels don't map to a feed
 * author) whose normalized value is one we serve. Returns the label with `val`
 * normalized, or null to drop it.
 */
const relevant = (label: StreamLabel): StreamLabel | null => {
  if (!label.uri.startsWith("did:")) return null;
  const val = normalizeVal(label.val);
  if (!isServedLabel(val)) return null;
  return { src: label.src, uri: label.uri, val, neg: label.neg, cts: label.cts };
};

const applyLabel = async (label: StreamLabel): Promise<void> => {
  const did = label.uri;

  if (label.neg) {
    await db
      .deleteFrom("account_label")
      .where("did", "=", did)
      .where("label", "=", label.val)
      .where("src", "=", label.src)
      .execute();

    const stillLabeled = await db
      .selectFrom("account_label")
      .select("did")
      .where("did", "=", did)
      .limit(1)
      .executeTakeFirst();

    if (!stillLabeled) {
      labeledDids.remove(did);
      await db.deleteFrom("post").where("author_did", "=", did).execute();
    }
    return;
  }

  await db
    .insertInto("account_label")
    .values({ did, label: label.val, src: label.src, created_at: label.cts })
    .onConflict((oc) => oc.columns(["did", "label", "src"]).doUpdateSet({ created_at: label.cts }))
    .execute();

  labeledDids.add(did);
};

const toWebSocketUrl = (baseUrl: string, cursor: number | undefined): string => {
  const url = new URL("/xrpc/com.atproto.label.subscribeLabels", baseUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  if (cursor !== undefined) url.searchParams.set("cursor", String(cursor));
  return url.toString();
};

/**
 * One realm's `com.atproto.label.subscribeLabels` subscription.
 *
 * Every connection starts in catch-up mode: backlog frames are folded into the
 * net latest state per (subject, value, labeler), keeping the label with the
 * greatest `cts` (seq order can be out of time order after an Ozone migration).
 * Once the stream has been idle for CATCHUP_IDLE_MS, or the connection drops,
 * that net state is applied, positives before retractions, so a retraction of
 * one value never briefly empties an account that a newer label keeps. After
 * that, each live frame is applied as it arrives. All DB work and cursor saves
 * run on one serial chain, so the saved seq never gets ahead of what's applied.
 */
class RealmSubscription {
  private ws: WebSocket | undefined;
  private cursor: number | undefined;
  private catchingUp = true;
  private pending = new Map<string, StreamLabel>();
  private pendingSeq: number | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectDelay = RECONNECT_MIN_MS;
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;
  private resolveFirstCatchUp!: () => void;
  readonly firstCatchUp = new Promise<void>((resolve) => {
    this.resolveFirstCatchUp = resolve;
  });

  private readonly realm: string;
  private readonly baseUrl: string;

  constructor(realm: string, baseUrl: string) {
    this.realm = realm;
    this.baseUrl = baseUrl;
  }

  async start(): Promise<void> {
    const saved = await redis.get(cursorKey(this.realm));
    this.cursor = saved ? Number(saved) : 0;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }

  private connect(): void {
    this.catchingUp = true;
    const ws = new WebSocket(toWebSocketUrl(this.baseUrl, this.cursor));
    this.ws = ws;

    ws.on("open", () => this.armIdleTimer());
    ws.on("message", (data: Buffer) => this.onFrame(data));
    ws.on("error", (err) => console.error(`[${this.realm}] label stream error:`, err.message));
    ws.on("close", () => {
      clearTimeout(this.idleTimer);
      // Keep whatever backlog arrived before the drop.
      if (this.catchingUp) this.finishCatchUp();
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    console.warn(
      `[${this.realm}] label stream closed; reconnecting in ${delay / 1000}s from seq ${this.cursor}`,
    );
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
    this.reconnectTimer.unref();
  }

  private armIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.finishCatchUp(), CATCHUP_IDLE_MS);
    this.idleTimer.unref();
  }

  private onFrame(data: Buffer): void {
    let header: FrameHeader;
    let body: Record<string, unknown>;
    try {
      const [h, rest] = decodeFirst(new Uint8Array(data));
      header = h as FrameHeader;
      body = decode(rest) as Record<string, unknown>;
    } catch (err) {
      console.error(`[${this.realm}] undecodable label frame:`, err);
      return;
    }

    if (header.op === -1) {
      // The server closes the socket after an error frame; `close` handles the retry.
      console.error(
        `[${this.realm}] labeler sent error after seq ${this.pendingSeq ?? this.cursor}: ` +
          `${String(body.error)}: ${String(body.message ?? "")}`,
      );
      return;
    }

    if (header.t === "#info") {
      console.warn(
        `[${this.realm}] labeler info: ${String(body.name)} ${String(body.message ?? "")}`,
      );
      return;
    }

    if (header.t !== "#labels") return;

    const seq = body.seq as number;
    const labels = ((body.labels as StreamLabel[]) ?? [])
      .map(relevant)
      .filter((l): l is StreamLabel => l !== null);

    // A frame got through, so the connection is healthy again.
    this.reconnectDelay = RECONNECT_MIN_MS;

    if (this.catchingUp) {
      for (const label of labels) {
        const key = `${label.uri}\0${label.val}\0${label.src}`;
        const prev = this.pending.get(key);
        if (!prev || label.cts >= prev.cts) this.pending.set(key, label);
      }
      this.pendingSeq = seq;
      this.armIdleTimer();
      return;
    }

    this.enqueue(async () => {
      for (const label of labels) await applyLabel(label);
      await this.saveCursor(seq);
    });
  }

  private finishCatchUp(): void {
    if (!this.catchingUp) return;
    this.catchingUp = false;

    const net = [...this.pending.values()];
    const seq = this.pendingSeq;
    this.pending = new Map();
    this.pendingSeq = undefined;

    this.enqueue(async () => {
      for (const label of net) if (!label.neg) await applyLabel(label);
      for (const label of net) if (label.neg) await applyLabel(label);
      if (seq !== undefined) await this.saveCursor(seq);
    });
    void this.chain.then(() => this.resolveFirstCatchUp());
  }

  private async saveCursor(seq: number): Promise<void> {
    this.cursor = seq;
    await redis.set(cursorKey(this.realm), String(seq));
  }

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain
      .then(task)
      .catch((err) => console.error(`[${this.realm}] failed to apply labels:`, err));
  }
}

/**
 * Keeps `account_label` / `labeledDids` in sync with every realm's Ozone
 * labeler via `com.atproto.label.subscribeLabels`. Waits (up to
 * STARTUP_CATCHUP_MAX_MS) for each realm's backlog to be applied before
 * returning, so the post/interaction streams start with a current label set;
 * then follows the live stream, reconnecting with backoff.
 */
export async function startLabelSync(): Promise<{ stop: () => void }> {
  const subs: RealmSubscription[] = [];
  for (const realm of generateRealmsOptions()) {
    subs.push(new RealmSubscription(realm, await resolveLabelerUrl(realm)));
  }

  await Promise.all(subs.map((s) => s.start()));

  let timedOut = false;
  const cap = new Promise<void>((resolve) => {
    setTimeout(() => {
      timedOut = true;
      resolve();
    }, STARTUP_CATCHUP_MAX_MS).unref();
  });
  await Promise.race([Promise.all(subs.map((s) => s.firstCatchUp)), cap]);

  console.log(
    timedOut
      ? `Label sync still catching up after ${STARTUP_CATCHUP_MAX_MS / 1000}s; continuing startup with ${labeledDids.size} labeled accounts`
      : `Label sync caught up: ${labeledDids.size} labeled accounts`,
  );

  return { stop: () => subs.forEach((s) => s.stop()) };
}
