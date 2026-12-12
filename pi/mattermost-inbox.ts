import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { directory, type Mattermost } from "./mattermost-client.ts";

export type Post = {
  id: string; channel_id: string; root_id: string; user_id: string;
  message: string; create_at: number;
  delete_at: number; type: string; file_ids?: string[];
};
export type Channel = { name: string; type: string };
export type Posts = { posts: Record<string, Post> };
type Delivery = { post: Post; channel?: Channel };
type State = { since: number; seen: string[] };

// One ordered inbox per bot. Only this queue advances the on-disk checkpoint.
export async function openInbox(
  client: Mattermost,
  userId: string,
  receive: (post: Post, channel: Channel, remember: () => Promise<void>) => Promise<void>,
  log: (message: string) => void,
  warn: (error: unknown) => void,
) {
  const path = join(directory, "state", `${client.member}.json`);
  let state: State;
  try {
    state = JSON.parse(await readFile(path, "utf8"));
    if (!Number.isFinite(state.since) || !Array.isArray(state.seen)) throw new Error("Invalid Mattermost state.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    state = { since: Date.now(), seen: [] };
  }
  const seen = new Set(state.seen);
  let since = state.since;
  let deliveries = Promise.resolve();
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let stopped = false;

  async function save(timestamp: number) {
    since = Math.max(since, timestamp);
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify({ since, seen: [...seen] }), { mode: 0o600 });
    await rename(temporary, path);
  }

  function enqueue({ post, channel }: Delivery) {
    deliveries = deliveries.then(async () => {
      if (stopped || post.user_id === userId || post.delete_at || post.type?.startsWith("system_") || seen.has(post.id)) return;
      const source = channel ?? await client.api<Channel>("GET", `/channels/${post.channel_id}`);
      if (stopped) return;
      await receive(post, source, () => {
        seen.add(post.id);
        if (seen.size > 2000) seen.delete(seen.values().next().value!);
        return save(post.create_at);
      });
    }).catch(warn);
  }

  function connect() {
    if (stopped) return;
    const current = client.socket();
    socket = current;
    const connected = () => !stopped && current === socket && current.readyState === WebSocket.OPEN;
    const handshake = setTimeout(() => current.close(), 15_000);
    const backlog = new Map<string, Delivery>();
    let syncing = true;
    log("connecting");

    async function sync() {
      clearTimeout(handshake);
      log("syncing");
      const started = Date.now();
      const query = { since: since - 30_000 };
      const channels = await client.api<(Channel & { id: string })[]>("GET", `/users/${userId}/channels`);
      for (const channel of channels) {
        if (!connected()) return;
        const { posts } = await client.api<Posts>("GET", `/channels/${channel.id}/posts`, query);
        for (const post of Object.values(posts)) backlog.set(post.id, { post, channel });
      }
      if (!connected()) return;
      // A post can arrive over both the socket and the history endpoint.
      const pending = [...backlog.values()].sort(({ post: a }, { post: b }) =>
        a.create_at - b.create_at || a.id.localeCompare(b.id));
      backlog.clear();
      syncing = false;
      for (const delivery of pending) enqueue(delivery);
      deliveries = deliveries.then(async () => {
        if (!connected()) return;
        await save(started);
        failures = 0;
        log("online");
      }).catch((error) => {
        warn(error);
        current.close();
      });
    }

    current.addEventListener("message", async (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.seq_reply === 1) {
          if (message.status !== "OK") throw new Error("WebSocket authentication failed.");
          await sync();
        } else if (message.event === "posted") {
          const { post, channel_name, channel_type } = message.data;
          const delivery = {
            post: JSON.parse(post) as Post,
            channel: channel_type && channel_name ? { type: channel_type, name: channel_name } : undefined,
          };
          if (syncing) backlog.set(delivery.post.id, delivery);
          else enqueue(delivery);
        }
      } catch (error) {
        warn(error);
        current.close();
      }
    });
    current.addEventListener("error", () => current.close());
    current.addEventListener("close", () => {
      clearTimeout(handshake);
      if (stopped || current !== socket) return;
      log("offline; reconnecting");
      retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)));
    });
  }

  await save(since);
  connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    socket?.close();
    return deliveries;
  };
}
