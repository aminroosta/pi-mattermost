import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRoster } from "./bots.mjs";
import { directory, Mattermost } from "./mattermost-client.ts";
import { ThreadSession, type Status } from "./mattermost-thread.ts";

type Post = {
  id: string; channel_id: string; root_id: string; user_id: string;
  message: string; create_at: number;
  delete_at: number; type: string; file_ids?: string[];
};
type Channel = { name: string; type: string };
type Account = { id: string; username: string; is_bot: boolean };
type Posts = { posts: Record<string, Post> };
type State = { since: number; seen: string[] };
type Bot = { name: string; display: string; model: string };

const extension = fileURLToPath(new URL("./mattermost-extension.ts", import.meta.url));
const activity: Record<Status, string> = {
  eyes: "queued", gear: "working", white_check_mark: "done", warning: "incomplete",
};

function mentionedNames(text: string) {
  return Array.from(
    text.matchAll(/(?:^|[^a-zA-Z0-9._-])@([a-zA-Z0-9][a-zA-Z0-9._-]*)/g),
    (match) => match[1].toLowerCase(),
  );
}

async function startBot({ name, display, model }: Bot, owner: string) {
  const client = await Mattermost.connect(name);
  const me = await client.api<Account>("GET", "/users/me");
  const username = me.username.toLowerCase();
  const statePath = join(directory, "state", `${client.member}.json`);
  const threads = new Map<string, ThreadSession>();
  const reactions = new Set<Promise<void>>();
  const actions = new Set<Promise<void>>();
  let state: State;
  let stopped = false;
  let resetting = false;
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let writes = Promise.resolve();
  let deliveries = Promise.resolve();

  function log(message: string) {
    console.log(`@${username} · ${message}`);
  }

  function warn(error: unknown) {
    console.error(`@${username} · ${error instanceof Error ? error.message : String(error)}`);
  }

  function save() {
    const snapshot = JSON.stringify({ since: state.since, seen: state.seen });
    const writing = writes.then(async () => {
      const temporary = `${statePath}.${process.pid}.tmp`;
      await writeFile(temporary, snapshot, { mode: 0o600 });
      await rename(temporary, statePath);
    });
    writes = writing.catch(warn);
    return writing;
  }

  async function react(post: Post, emoji: Status) {
    await client.api("POST", "/reactions", {
      user_id: me.id, post_id: post.id, emoji_name: emoji,
    });
  }

  function reporter(post: Post, label: string, done = activity.white_check_mark) {
    let current: Status | undefined;
    let requested: Status | undefined;
    let updates = Promise.resolve();
    return (status: Status) => {
      if (status === requested) return;
      requested = status;
      log(`${label} · ${status === "white_check_mark" ? done : activity[status]}`);
      reactions.delete(updates);
      updates = updates.then(async () => {
        await react(post, status);
        const previous = current;
        current = status;
        if (previous && previous !== status) {
          await client.api("DELETE", `/users/${me.id}/posts/${post.id}/reactions/${previous}`);
        }
      }).catch(warn);
      const update = updates;
      reactions.add(update);
      void update.then(() => reactions.delete(update));
    };
  }

  async function shouldReceive(post: Post, channel: Channel) {
    const names = mentionedNames(post.message);
    if (names.includes(username)) return true;
    if (channel.type !== "D" && !post.root_id) return false;
    if (names.length) {
      const addressed = await client.api<Account[]>("POST", "/users/usernames", names);
      if (addressed?.length) return false;
    }
    const sender = await client.api<Account>("GET", `/users/${post.user_id}`);
    if (sender.is_bot) return false;
    if (channel.type === "D") return true;
    const { posts } = await client.api<Posts>("GET", `/posts/${post.root_id}/thread`);
    const root = posts[post.root_id];
    if (!root || root.delete_at) return false;

    // On reconnect, the thread can already contain replies newer than this post.
    const history = Object.values(posts)
      .filter((entry) => entry.user_id === post.user_id && !entry.delete_at &&
        !entry.type?.startsWith("system_") && (entry.create_at < post.create_at ||
          (entry.create_at === post.create_at && (entry.id === root.id || entry.id < post.id))))
      .sort((a, b) => b.create_at - a.create_at || b.id.localeCompare(a.id))
      .map((entry) => mentionedNames(entry.message));
    const previousNames = [...new Set(history.flat())];
    if (!previousNames.length) return false;

    const accounts = await client.api<Account[]>("POST", "/users/usernames", previousNames);
    const bots = new Set(accounts.filter((account) => account.is_bot).map((account) => account.username.toLowerCase()));
    const lastTags = history.find((names) => names.some((name) => bots.has(name)));
    return lastTags?.includes(username) ?? false;
  }

  function remember(post: Post) {
    state.seen = [...state.seen, post.id].slice(-2000);
    state.since = Math.max(state.since, post.create_at);
    return save();
  }

  async function dispatch(root: string, label: string, start: boolean, action: (thread?: ThreadSession) => Promise<void>): Promise<void> {
    let thread = threads.get(root);
    if (thread?.closing) {
      await thread.closed;
      return dispatch(root, label, start, action);
    }
    if (stopped || resetting) throw new Error("Bot workers are shutting down");
    if (!thread && start) {
      const worker = new ThreadSession([
        "--model", model, "--name", `@${username} ${label}`,
        "--session-dir", join(directory, "thread-sessions", client.member, root),
        "--continue", "-e", extension,
      ], (line) => log(`${label} · ${line}`), {
        MATTERMOST_MEMBER: client.member,
        MATTERMOST_DISPLAY_NAME: display,
      });
      threads.set(root, worker);
      void worker.closed.then(() => threads.delete(root));
      thread = worker;
    }
    return action(thread);
  }

  function track(action: Promise<void>) {
    const tracked = action.catch(warn);
    actions.add(tracked);
    void tracked.then(() => actions.delete(tracked));
  }

  async function receive(post: Post) {
    if (stopped || post.user_id === me.id || post.delete_at || post.type?.startsWith("system_") || state.seen.includes(post.id)) return;
    const root = post.root_id || post.id;
    if (!/^[a-z0-9]+$/.test(root)) return;
    const channel = await client.api<Channel>("GET", `/channels/${post.channel_id}`);
    if (stopped) return;
    const label = `${channel.type === "D" ? "DM" : "#" + (channel.name || post.channel_id)} / ${root.slice(0, 8)}`;
    const text = post.message.trim().toLowerCase();
    if (text === "@channel reset" || text === `@${username} reset` || (channel.type === "D" && text === "reset")) {
      const sender = await client.api<Account>("GET", `/users/${post.user_id}`);
      if (stopped || sender.is_bot || sender.username !== owner) return;
      await remember(post);
      // The inbox is paused for this bot while its old workers exit. Other bots keep routing.
      resetting = true;
      log("resetting workers");
      try {
        await closeWorkers();
        await Promise.all(actions);
      } finally {
        resetting = false;
      }
      log("workers reset");
      track(react(post, "white_check_mark"));
      return;
    }
    if (text === `@${username} stop` || (channel.type === "D" && text === "stop")) {
      const sender = await client.api<Account>("GET", `/users/${post.user_id}`);
      if (sender.is_bot || stopped) return;
      const report = reporter(post, label, "stopped");
      track(dispatch(root, label, false, async (thread) => {
        await thread?.interrupt();
        report(post.root_id ? "white_check_mark" : "warning");
      }).catch((error) => {
        report("warning");
        throw error;
      }));
      await remember(post);
      return;
    }
    if (!await shouldReceive(post, channel) || stopped) return;
    const header = [
      `[Mattermost:${post.id}]`,
      `channel: ${channel.name ? `${channel.name} (${post.channel_id})` : post.channel_id}`,
      `root_id: ${root}`,
      `sender_id: ${post.user_id}`,
    ];
    if (post.file_ids?.length) header.push(`file_ids: ${post.file_ids.join(", ")}`);

    const report = reporter(post, label);
    report("eyes");
    // Wait for routing and deduplication, never for another thread's Pi worker.
    track(dispatch(root, label, true, async (thread) => {
      await thread!.prompt(post.id, header.join("\n") + "\n\n" + post.message, report);
    }).catch((error) => {
      report("warning");
      throw error;
    }));
    await remember(post);
  }

  function enqueue(post: Post) {
    deliveries = deliveries.then(() => receive(post)).catch(warn);
  }

  function connect() {
    if (stopped) return;
    let syncing = true;
    let buffered: Post[] = [];
    const current = client.socket();
    socket = current;
    log("connecting");
    const handshake = setTimeout(() => current.close(), 15_000);

    current.addEventListener("message", async (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.seq_reply === 1) {
          if (message.status !== "OK") throw new Error("WebSocket authentication failed.");
          clearTimeout(handshake);
          log("syncing");
          const since = state.since - 30_000;
          const started = Date.now();
          const channels = await client.api<{ id: string }[]>("GET", `/users/${me.id}/channels`);
          for (const channel of channels) {
            const history = await client.api<Posts>("GET", `/channels/${channel.id}/posts`, { since });
            buffered.push(...Object.values(history.posts));
          }
          if (stopped || current !== socket || current.readyState !== WebSocket.OPEN) return;
          for (const post of buffered.sort((a, b) => a.create_at - b.create_at || a.id.localeCompare(b.id))) {
            enqueue(post);
          }
          buffered = [];
          syncing = false;
          await deliveries;
          if (stopped || current !== socket || current.readyState !== WebSocket.OPEN) return;
          state.since = Math.max(state.since, started);
          await save();
          failures = 0;
          log("online");
        } else if (message.event === "posted") {
          const post = JSON.parse(message.data.post) as Post;
          if (syncing) buffered.push(post);
          else enqueue(post);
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

  function closeWorkers() {
    return Promise.all([...threads.values()].map((thread) => thread.close()));
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(retry);
    socket?.close();
    await closeWorkers();
    await deliveries;
    await Promise.all(actions);
    await Promise.all(reactions);
    await writes;
  }

  try {
    state = JSON.parse(await readFile(statePath, "utf8"));
    if (!Number.isFinite(state.since) || !Array.isArray(state.seen)) throw new Error("Invalid Mattermost state.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    state = { since: Date.now(), seen: [] };
  }
  await save();
  connect();
  return stop;
}

async function main(owner: string) {
  if (!owner) throw new Error("Missing Mattermost owner");
  process.umask(0o077);
  await mkdir(join(directory, "state"), { recursive: true, mode: 0o700 });

  const roster: Bot[] = await readRoster();
  const bots = roster.map((bot) => startBot(bot, owner).catch((error) => {
    console.error(`@${bot.name} · unavailable: ${error.message}`);
  }));
  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    void Promise.all(bots.map(async (bot) => (await bot)?.())).then(() => process.exit());
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, shutdown);

  if (!(await Promise.all(bots)).some(Boolean)) process.exitCode = 1;
}

main(process.argv[2]).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
