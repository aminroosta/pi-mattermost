import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRoster } from "./bots.mjs";
import { directory, Mattermost } from "./mattermost-client.ts";
import { openInbox, type Channel, type Post, type Posts } from "./mattermost-inbox.ts";
import { ThreadSession, type Status } from "./mattermost-thread.ts";

type Account = { id: string; username: string; is_bot: boolean };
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

async function startBot({ name, display, model }: Bot, owner: string, botNames: Set<string>, botIds: Set<string>) {
  const client = await Mattermost.connect(name);
  const me = await client.api<Account>("GET", "/users/me");
  const username = me.username.toLowerCase();
  botIds.add(me.id);
  const threads = new Map<string, ThreadSession>();
  const reactions = new Set<Promise<void>>();
  const actions = new Set<Promise<void>>();
  let stopped = false;
  let resetting = false;

  function log(message: string) {
    console.log(`@${username} · ${message}`);
  }

  function warn(error: unknown) {
    console.error(`@${username} · ${error instanceof Error ? error.message : String(error)}`);
  }

  function track(pending: Set<Promise<void>>, task: Promise<void>) {
    const result = task.catch(warn);
    pending.add(result);
    void result.then(() => pending.delete(result));
    return result;
  }

  async function react(post: Post, emoji: Status) {
    await client.api("POST", "/reactions", {
      user_id: me.id, post_id: post.id, emoji_name: emoji,
    });
  }

  function reporter(post: Post, label: string, interrupt: boolean) {
    let current: Status | undefined;
    let requested: Status | undefined;
    let updates = Promise.resolve();
    return (status: Status) => {
      if (status === requested) return;
      requested = status;
      log(`${label} · ${interrupt && status === "white_check_mark" ? "stopped" : activity[status]}`);
      updates = track(reactions, updates.then(async () => {
        await react(post, status);
        const previous = current;
        current = status;
        if (previous && previous !== status) {
          await client.api("DELETE", `/users/${me.id}/posts/${post.id}/reactions/${previous}`);
        }
      }));
    };
  }

  async function shouldReceive(post: Post, channel: Channel) {
    const names = mentionedNames(post.message);
    if (names.includes(username)) return true;
    if (channel.type !== "D" && !post.root_id) return false;
    if (botIds.has(post.user_id) || names.some((name) => botNames.has(name))) return false;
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
      .sort((a, b) => b.create_at - a.create_at || b.id.localeCompare(a.id));

    // A newer tag for a bot outside the roster also switches the conversation.
    const unknown = new Set<string>();
    for (const entry of history) {
      const tags = mentionedNames(entry.message);
      if (tags.some((name) => botNames.has(name))) {
        if (!tags.includes(username)) return false;
        if (!unknown.size) return true;
        const accounts = await client.api<Account[]>("POST", "/users/usernames", [...unknown]);
        return !accounts.some((account) => account.is_bot);
      }
      for (const name of tags) unknown.add(name);
    }
    return false;
  }

  function startThread(root: string, label: string) {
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
    return worker;
  }

  async function dispatch(post: Post, channel: Channel, interrupt: boolean) {
    const root = post.root_id || post.id;
    const label = `${channel.type === "D" ? "DM" : "#" + (channel.name || post.channel_id)} / ${root.slice(0, 8)}`;
    const report = reporter(post, label, interrupt);
    if (!interrupt) report("eyes");
    try {
      let thread = threads.get(root);
      while (thread?.closing) {
        await thread.closed;
        thread = threads.get(root);
      }
      if (stopped || resetting) throw new Error("Bot workers are shutting down");
      if (interrupt) {
        await thread?.interrupt();
        report(post.root_id ? "white_check_mark" : "warning");
        return;
      }

      const header = [
        `[Mattermost:${post.id}]`,
        `channel: ${channel.name ? `${channel.name} (${post.channel_id})` : post.channel_id}`,
        `root_id: ${root}`,
        `sender_id: ${post.user_id}`,
      ];
      if (post.file_ids?.length) header.push(`file_ids: ${post.file_ids.join(", ")}`);
      thread ??= startThread(root, label);
      await thread.prompt(post.id, header.join("\n") + "\n\n" + post.message, report);
    } catch (error) {
      report("warning");
      throw error;
    }
  }

  async function receive(post: Post, channel: Channel, remember: () => Promise<void>) {
    if (!/^[a-z0-9]+$/.test(post.root_id || post.id)) return;
    const text = post.message.trim().toLowerCase();
    const direct = channel.type === "D";
    const reset = text === "@channel reset" || text === `@${username} reset` || (direct && text === "reset");
    const interrupt = text === `@${username} stop` || (direct && text === "stop");
    if (reset || interrupt) {
      const sender = await client.api<Account>("GET", `/users/${post.user_id}`);
      if (sender.is_bot || (reset && sender.username !== owner)) return;
    } else if (!await shouldReceive(post, channel)) return;
    if (stopped) return;

    if (reset) {
      await remember();
      resetting = true;
      log("resetting workers");
      try {
        await closeWorkers();
        await Promise.all(actions);
      } finally {
        resetting = false;
      }
      log("workers reset");
      track(reactions, react(post, "white_check_mark"));
      return;
    }

    // Serialize routing and deduplication, never the work in separate threads.
    track(actions, dispatch(post, channel, interrupt));
    await remember();
  }

  function closeWorkers() {
    return Promise.all([...threads.values()].map((thread) => thread.close()));
  }

  const closeInbox = await openInbox(client, me.id, receive, log, warn);
  return async () => {
    stopped = true;
    await Promise.all([closeInbox(), closeWorkers()]);
    await Promise.all(actions);
    await Promise.all(reactions);
  };
}

async function main(owner: string) {
  if (!owner) throw new Error("Missing Mattermost owner");
  process.umask(0o077);
  await mkdir(join(directory, "state"), { recursive: true, mode: 0o700 });

  const roster: Bot[] = await readRoster();
  const botNames = new Set(roster.map((bot) => bot.name));
  const botIds = new Set<string>();
  const bots = roster.map((bot) => startBot(bot, owner, botNames, botIds).catch((error) => {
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
