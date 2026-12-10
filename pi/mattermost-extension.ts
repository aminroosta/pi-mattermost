import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { directory, Mattermost } from "./mattermost-client.ts";

type Post = {
  id: string; channel_id: string; root_id: string; user_id: string;
  message: string; create_at: number;
  delete_at: number; type: string; file_ids?: string[];
};
type Channel = { name: string; type: string };
type Account = { username: string; is_bot: boolean };
type Posts = { order: string[]; posts: Record<string, Post> };
type Request = { post: Post; active: boolean; emoji?: string; updates: Promise<void> };
type State = { since: number; seen: string[]; restart?: boolean };

function mentionedNames(text: string) {
  return Array.from(
    text.matchAll(/(?:^|[^a-zA-Z0-9._-])@([a-zA-Z0-9][a-zA-Z0-9._-]*)/g),
    (match) => match[1].toLowerCase(),
  );
}

export default function (pi: ExtensionAPI) {
  pi.registerFlag("mattermost", { description: "Connect a Mattermost member", type: "string" });

  let client: Mattermost | undefined;
  let ctx: ExtensionContext;
  let persona = "";
  let memberId = "";
  let username = "";
  let stopped = true;
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let handshake: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let state: State;
  let statePath = "";
  let writes = Promise.resolve();
  let deliveries = Promise.resolve();
  let failed = false;
  const requests = new Map<string, Request>();

  function notify(error: unknown) {
    ctx.ui.notify(`Mattermost: ${error instanceof Error ? error.message : "request failed"}`, "warning");
  }

  function save() {
    const snapshot = JSON.stringify(state);
    const writing = writes.then(async () => {
      const temporary = `${statePath}.${process.pid}.tmp`;
      await writeFile(temporary, snapshot, { mode: 0o600 });
      await rename(temporary, statePath);
    });
    writes = writing.catch(notify);
    return writing;
  }

  function reaction(request: Request, emoji: string) {
    request.updates = request.updates.then(async () => {
      const previous = request.emoji;
      await client!.api("POST", "/reactions", {
        user_id: memberId, post_id: request.post.id, emoji_name: emoji,
      });
      request.emoji = emoji;
      if (previous && previous !== emoji) {
        await client!.api("DELETE", `/users/${memberId}/posts/${request.post.id}/reactions/${previous}`);
      }
    }).catch(notify);
    return request.updates;
  }

  async function shouldReceive(post: Post, channel: Channel) {
    const me = username.toLowerCase();
    const names = mentionedNames(post.message);
    if (names.includes(me)) return true;
    if (channel.type !== "D" && !post.root_id) return false;
    if (names.length) {
      const addressed = await client!.api<Account[]>("POST", "/users/usernames", names);
      if (addressed?.length) return false;
    }
    const sender = await client!.api<Account>("GET", `/users/${post.user_id}`);
    if (sender.is_bot) return false;
    if (channel.type === "D") return true;
    const { posts } = await client!.api<Posts>("GET", `/posts/${post.root_id}/thread`);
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

    const accounts = await client!.api<Account[]>("POST", "/users/usernames", previousNames);
    const bots = new Set(accounts.filter((account) => account.is_bot).map((account) => account.username.toLowerCase()));
    const lastTags = history.find((names) => names.some((name) => bots.has(name)));
    return lastTags?.includes(me) ?? false;
  }

  function remember(post: Post) {
    state.seen = [...state.seen, post.id].slice(-2000);
    state.since = Math.max(state.since, post.create_at);
    return save();
  }

  async function receive(post: Post) {
    if (stopped || post.user_id === memberId || post.delete_at || post.type?.startsWith("system_") || state.seen.includes(post.id)) return;
    if (requests.has(post.id)) return;
    const channel = await client!.api<Channel>("GET", `/channels/${post.channel_id}`);
    const text = post.message.trim().toLowerCase();
    if (text === "@channel reset" || text === `@${username.toLowerCase()} reset` || (channel.type === "D" && text === "reset")) {
      const sender = await client!.api<Account>("GET", `/users/${post.user_id}`);
      if (sender.is_bot || sender.username !== process.env.MATTERMOST_RESET_USER) return;
      try {
        state.restart = true;
        await remember(post); // Deduplicate the reset before the launcher restarts Pi.
        await client!.api("POST", "/reactions", {
          user_id: memberId, post_id: post.id, emoji_name: "white_check_mark",
        }).catch(notify); // A failed acknowledgment must not prevent the reset.
        stopped = true;
        ctx.abort();
        ctx.shutdown();
      } catch (error) {
        delete state.restart;
        notify(error);
      }
      return;
    }
    if (!await shouldReceive(post, channel) || stopped) return;
    const request: Request = { post, active: false, updates: Promise.resolve() };
    requests.set(post.id, request);
    try {
      const root = post.root_id || post.id;
      await reaction(request, "eyes");
      if (stopped) return;
      const header = [
        `[Mattermost:${post.id}]`,
        `channel: ${channel.name ? `${channel.name} (${post.channel_id})` : post.channel_id}`,
        `root_id: ${root}`,
        `sender_id: ${post.user_id}`,
      ];
      if (post.file_ids?.length) header.push(`file_ids: ${post.file_ids.join(", ")}`);
      pi.sendUserMessage(
        header.join("\n") + "\n\n" + post.message,
        { deliverAs: "steer" },
      );
      await remember(post);
    } catch (error) {
      await reaction(request, "warning");
      requests.delete(post.id);
      notify(error);
    }
  }

  function enqueue(post: Post) {
    deliveries = deliveries.then(() => receive(post)).catch(notify);
  }

  function connect() {
    if (stopped) return;
    let syncing = true;
    let buffered: Post[] = [];
    const current = client!.socket();
    socket = current;
    ctx.ui.setStatus("mattermost", `@${username} · connecting`);
    handshake = setTimeout(() => current.close(), 15_000);

    current.addEventListener("message", async (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.seq_reply === 1) {
          if (message.status !== "OK") throw new Error("WebSocket authentication failed.");
          clearTimeout(handshake);
          ctx.ui.setStatus("mattermost", `@${username} · syncing`);
          const since = state.since - 30_000;
          const started = Date.now();
          const channels = await client!.api<{ id: string }[]>("GET", `/users/${memberId}/channels`);
          for (const channel of channels) {
            const history = await client!.api<Posts>("GET", `/channels/${channel.id}/posts`, { since });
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
          ctx.ui.setStatus("mattermost", `@${username} · online`);
        } else if (message.event === "posted") {
          const post = JSON.parse(message.data.post) as Post;
          if (syncing) buffered.push(post);
          else enqueue(post);
        }
      } catch (error) {
        notify(error);
        current.close();
      }
    });
    current.addEventListener("error", () => current.close());
    current.addEventListener("close", () => {
      clearTimeout(handshake);
      if (stopped || current !== socket) return;
      ctx.ui.setStatus("mattermost", `@${username} · offline; reconnecting`);
      retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)));
    });
  }

  pi.on("session_start", async (_event, context) => {
    ctx = context;
    const member = pi.getFlag("mattermost") || process.env.MATTERMOST_MEMBER;
    if (!member || typeof member !== "string") return;
    try {
      client = await Mattermost.connect(member);
      persona = [
        await readFile("/opt/pi-mattermost/SYSTEM.md", "utf8"),
        `You are ${process.env.MATTERMOST_DISPLAY_NAME || member}.`,
      ].join("\n\n");
      const me = await client.api<{ id: string; username: string }>("GET", "/users/me");
      memberId = me.id;
      username = me.username;
      process.env.MATTERMOST_MEMBER = member;
      statePath = join(directory, "state", `${member}.json`);
      await mkdir(join(directory, "state"), { recursive: true, mode: 0o700 });
      try {
        state = JSON.parse(await readFile(statePath, "utf8"));
        if (!Number.isFinite(state.since) || !Array.isArray(state.seen)) throw new Error("Invalid Mattermost state.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        state = { since: Date.now(), seen: [] };
      }
      await save();
      stopped = false;
      connect();
    } catch (error) {
      ctx.ui.setStatus("mattermost", "Mattermost · unavailable");
      notify(error);
    }
  });

  pi.on("before_agent_start", () => {
    if (!stopped) return {
      systemPrompt: persona +
        `\n\nMattermost identity: @${username}. MATTERMOST_MEMBER=${client!.member}. Server: ${client!.origin}.`,
    };
  });

  pi.on("message_start", async (event) => {
    if (stopped || event.message.role !== "user") return;
    const content = event.message.content;
    const text = typeof content === "string" ? content
      : content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
    const id = /^\[Mattermost:([a-z0-9]+)\]/.exec(text)?.[1];
    const request = id && requests.get(id);
    if (request) {
      request.active = true;
      failed = false;
      await reaction(request, "gear");
    }
  });

  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") {
      failed = event.message.stopReason === "error" || event.message.stopReason === "aborted";
    }
  });

  pi.on("agent_settled", async (event) => {
    for (const [id, request] of requests) {
      if (!request.active) continue;
      await reaction(request, event.aborted || failed ? "warning" : "white_check_mark");
      requests.delete(id);
    }
  });

  pi.on("session_shutdown", async () => {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(handshake);
    socket?.close();
    await deliveries;
    for (const request of requests.values()) await reaction(request, "warning");
    requests.clear();
    await writes;
    ctx?.ui.setStatus("mattermost", undefined);
  });
}
