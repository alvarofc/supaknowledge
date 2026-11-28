import type { RealtimeChannel, RealtimePresenceState } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";

/**
 * Private Realtime channels shared by topic. Realtime Authorization (RLS on realtime.messages, migration
 * 20261127000300) checks the exact topic, so a topic cannot get a unique suffix per mount the way LiveRefresh's
 * postgres_changes channels do. supabase.channel() returns the existing channel for a topic, including one that a
 * component which just unmounted is still leaving, so channels are reference-counted here and closed shortly after
 * the last user leaves (a navigation from the proposal page to the inbox reuses the channel instead).
 *
 *   proposal:<id>   presence (who is viewing / reviewing a proposal)
 *   curator:<space> broadcast "progress" events from the curator
 */

export type ChannelStatus = "connecting" | "live" | "offline";

export interface BroadcastMessage {
  event: string;
  payload: unknown;
  meta?: { replayed?: boolean; id: string };
}

interface Listeners {
  onPresence?: (state: RealtimePresenceState) => void;
  onBroadcast?: (msg: BroadcastMessage) => void;
  onStatus?: (status: ChannelStatus) => void;
}

interface Shared {
  refs: number;
  closeTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  channel: RealtimeChannel | null;
  status: ChannelStatus;
  presence: RealtimePresenceState;
  listeners: Set<Listeners>;
  /** what each handle tracks; the latest one is what this tab shows in presence (re-sent after a reconnect) */
  tracked: Map<symbol, Record<string, unknown>>;
  /** the options the channel was opened with */
  opts: ChannelOptions;
}

export interface ChannelOptions {
  /** receive presence; `key` groups one person's tabs (we use the user id) */
  presence?: { key: string };
  /** receive broadcast "progress" events, replaying stored ones sent since this time (ms) */
  broadcast?: { replaySince?: number };
}

const channels = new Map<string, Shared>();
/** channels being removed, by topic: supabase.channel() would hand a new join the one still leaving */
const leaving = new Map<string, Promise<void>>();
/** keep a channel this long after its last user leaves, so a remount or the next page reuses it */
const LINGER_MS = 1_500;

function open(topic: string, opts: ChannelOptions, s: Shared) {
  void (async () => {
    const supabase = createClient();
    await leaving.get(topic);
    // private channels authorize with the user's JWT
    const { data } = await supabase.auth.getSession();
    if (data.session) await supabase.realtime.setAuth(data.session.access_token);
    if (s.closed) return;
    const replay = opts.broadcast?.replaySince ? { replay: { since: Math.floor(opts.broadcast.replaySince), limit: 25 } } : {};
    const channel = supabase.channel(topic, {
      config: {
        private: true,
        ...(opts.presence ? { presence: { key: opts.presence.key, enabled: true } } : {}),
        ...(opts.broadcast ? { broadcast: replay } : {}),
      },
    });
    s.channel = channel;
    if (opts.presence) {
      channel.on("presence", { event: "sync" }, () => {
        s.presence = channel.presenceState();
        for (const l of s.listeners) l.onPresence?.(s.presence);
      });
    }
    if (opts.broadcast) {
      channel.on("broadcast", { event: "progress" }, (msg) => {
        const m: BroadcastMessage = { event: msg.event, payload: (msg as { payload?: unknown }).payload, meta: msg.meta };
        for (const l of s.listeners) l.onBroadcast?.(m);
      });
    }
    channel.subscribe((state) => {
      s.status = state === "SUBSCRIBED" ? "live" : state === "CLOSED" || state === "CHANNEL_ERROR" || state === "TIMED_OUT" ? "offline" : "connecting";
      // offline, the last presence may name people who have left since: show nobody until the next sync
      if (s.status === "offline" && Object.keys(s.presence).length) {
        s.presence = {};
        for (const l of s.listeners) l.onPresence?.(s.presence);
      }
      for (const l of s.listeners) l.onStatus?.(s.status);
      const payload = current(s);
      if (state === "SUBSCRIBED" && payload) void channel.track(payload);
    });
  })();
}

/** what this tab shows in presence: the payload of the handle that tracked last, or null */
function current(s: Shared): Record<string, unknown> | null {
  return [...s.tracked.values()].at(-1) ?? null;
}

/** send this tab's presence after a handle's tracking changed */
function sync(s: Shared) {
  if (!s.channel || s.status !== "live") return;
  const payload = current(s);
  void (payload ? s.channel.track(payload) : s.channel.untrack());
}

const replayOf = (o: ChannelOptions) => o.broadcast?.replaySince ?? null;

/**
 * Options a channel cannot change once open: presence and broadcast are part of the join. A request for one the open
 * channel lacks is a programming error (one topic always serves one purpose here), so it throws instead of silently
 * receiving nothing.
 */
function assertCompatible(topic: string, open: ChannelOptions, want: ChannelOptions) {
  if (want.presence && open.presence?.key !== want.presence.key) throw new Error(`Realtime channel ${topic} is already open without this presence key.`);
  if (want.broadcast && !open.broadcast) throw new Error(`Realtime channel ${topic} is already open without broadcast.`);
}

function close(topic: string, s: Shared) {
  s.closed = true;
  channels.delete(topic);
  if (!s.channel) return;
  const removed = createClient()
    .removeChannel(s.channel)
    .then(
      () => undefined,
      () => undefined,
    );
  leaving.set(topic, removed);
  void removed.then(() => {
    if (leaving.get(topic) === removed) leaving.delete(topic);
  });
}

export interface ChannelHandle {
  /** start or update what this tab tracks in presence */
  track: (payload: Record<string, unknown>) => void;
  /** stop appearing in presence */
  untrack: () => void;
  leave: () => void;
}

/** Join (or share) a private channel. Call `leave()` on unmount. Browser only. */
export function joinChannel(topic: string, opts: ChannelOptions, listeners: Listeners): ChannelHandle {
  let s = channels.get(topic);
  // a channel nobody uses any more (lingering after the last leave) is reopened when this join asks for a different
  // replay window, so the stored events it asks for are replayed
  if (s && s.refs <= 0 && replayOf(opts) !== null && replayOf(opts) !== replayOf(s.opts)) {
    if (s.closeTimer) clearTimeout(s.closeTimer);
    close(topic, s);
    s = undefined;
  }
  if (s) assertCompatible(topic, s.opts, opts);
  if (!s) {
    s = { refs: 0, closeTimer: null, closed: false, channel: null, status: "connecting", presence: {}, listeners: new Set(), tracked: new Map(), opts };
    channels.set(topic, s);
    open(topic, opts, s);
  }
  const shared = s;
  if (shared.closeTimer) {
    clearTimeout(shared.closeTimer);
    shared.closeTimer = null;
  }
  shared.refs++;
  shared.listeners.add(listeners);
  // late joiners get the current state right away
  queueMicrotask(() => {
    if (!shared.listeners.has(listeners)) return;
    listeners.onStatus?.(shared.status);
    if (Object.keys(shared.presence).length) listeners.onPresence?.(shared.presence);
  });

  // this handle's entry in shared.tracked: untracking removes only it, so another handle on the topic stays present
  const self = Symbol(topic);
  let left = false;
  const track = (payload: Record<string, unknown>) => {
    if (left) return;
    shared.tracked.delete(self);
    shared.tracked.set(self, payload);
    sync(shared);
  };
  const untrack = () => {
    if (!shared.tracked.delete(self)) return;
    sync(shared);
  };
  const leave = () => {
    if (left) return;
    left = true;
    untrack();
    shared.listeners.delete(listeners);
    shared.refs--;
    if (shared.refs <= 0 && !shared.closed) shared.closeTimer = setTimeout(() => close(topic, shared), LINGER_MS);
  };
  return { track, untrack, leave };
}
