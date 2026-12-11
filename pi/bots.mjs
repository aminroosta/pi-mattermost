import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const tokensPath = "/var/lib/pi-mattermost/bot-tokens.json";

function parseRoster(text) {
  const bots = [];
  const names = new Set();
  for (const [index, source] of text.split(/\r?\n/).entries()) {
    const line = source.trim();
    if (!line || line.startsWith("#")) continue;
    const [display, model, ...extra] = line.split(/\s+/);
    const name = display.toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name) ||
        !/^[a-z0-9][a-z0-9_-]*\/\S+$/.test(model ?? "") || extra.length) {
      throw new Error(`pi/bot-roster.txt:${index + 1}: Use Name provider/model:effort, for example Newton openai-codex/gpt-6.2-sol:high.`);
    }
    if (names.has(name)) throw new Error(`pi/bot-roster.txt:${index + 1}: @${name} is already listed. Use a different bot name.`);
    names.add(name);
    bots.push({ name, display, model });
  }
  if (!bots.length) throw new Error("Add at least one bot to pi/bot-roster.txt, then run make up again.");
  return bots;
}

export async function readRoster() {
  return parseRoster(await readFile(new URL("./bot-roster.txt", import.meta.url), "utf8"));
}

function parse(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Cannot parse ${label}.`);
  }
}

async function readTokens() {
  try {
    const tokens = parse(await readFile(tokensPath, "utf8"), "saved bot credentials");
    if (!tokens || Array.isArray(tokens) || typeof tokens !== "object") {
      throw new Error("Saved bot credentials must be a JSON object.");
    }
    return tokens;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function usable(name, token) {
  if (typeof token !== "string" || !token) return false;
  const response = await fetch(`${process.env.MATTERMOST_URL}/api/v4/users/me`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => { throw new Error("Cannot reach Mattermost to check bot credentials."); });
  if (response.status === 401) return false;
  if (!response.ok) throw new Error(`Mattermost returned HTTP ${response.status} while checking @${name}.`);
  const user = parse(await response.text(), "Mattermost user");
  return user.username === name && user.is_bot === true && user.roles === "system_user";
}

function owner(users) {
  return users
    .filter((user) => !user.is_bot && !user.delete_at && user.roles?.split(" ").includes("system_admin"))
    .sort((a, b) => a.create_at - b.create_at || a.username.localeCompare(b.username))[0]?.username;
}

function chooseTeam(input, name, pinned) {
  const teams = (parse(input, "Mattermost teams") ?? []).filter((team) => team.delete_at === 0);
  if (!teams.length) throw new Error("Create a team in Mattermost, then try again.");
  if (pinned) {
    const team = teams.find((team) => team.id === pinned);
    if (!team) throw new Error("Your project team is no longer active. Restore it in Mattermost, then try again.");
    if (name && name !== team.name) throw new Error(`Projects already use team ${team.name}.`);
    return team;
  }
  if (name) {
    const team = teams.find((team) => team.name === name);
    if (!team) throw new Error(`No active Mattermost team named ${name}. Check the team name in its Mattermost URL.`);
    return team;
  }
  if (teams.length !== 1) {
    throw new Error(`Choose a team: ${teams.map((team) => team.name).join(", ")}. Set TEAM to its name.`);
  }
  return teams[0];
}

async function plan(input, roster) {
  const users = parse(input, "Mattermost users") ?? [];
  if (!owner(users)) {
    console.log("needs-admin");
    return;
  }

  const tokens = await readTokens();
  for (const { name, display } of roster) {
    const user = users.find((user) => user.username === name);
    let action;
    if (!user) {
      action = "create";
    } else if (user.delete_at) {
      throw new Error(`@${name} is disabled. Reactivate it in Mattermost, then run make up again.`);
    } else if (!user.is_bot) {
      if (user.email !== `${name}@bots.pi-mattermost.invalid` || user.roles !== "system_user") {
        throw new Error(`@${name} is already a Mattermost user. Give the bot another name in pi/bot-roster.txt, then run make up again.`);
      }
      action = "convert"; // Resume a setup interrupted between creating and converting the user.
    } else if (user.roles !== "system_user") {
      throw new Error(`@${name} has extra Mattermost permissions. Remove them or give the bot another name in pi/bot-roster.txt.`);
    } else if (!(await usable(name, tokens[name]))) {
      action = "token";
    }
    if (action) console.log(name, display, action);
  }
}

async function save(name, input, roster) {
  if (!roster.some((bot) => bot.name === name)) throw new Error("Unknown bot.");
  const [credential] = parse(input, "generated bot credential") ?? [];
  if (!(await usable(name, credential?.token))) {
    throw new Error(`Mattermost did not issue a usable token for @${name}.`);
  }

  const tokens = await readTokens();
  tokens[name] = credential.token;
  const temporary = `${tokensPath}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(tokens, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, tokensPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function setupBots(input, roster, ownerName) {
  const [credential] = parse(input, "temporary setup credential") ?? [];
  if (!credential?.token) throw new Error("Could not sign in to set up the bots.");
  const { Mattermost } = await import("./mattermost-client.ts");
  const admin = new Mattermost(ownerName, credential.token);
  const { id: ownerId } = await admin.api("GET", "/users/me");
  const preferencesPath = `/users/${ownerId}/preferences`;
  const category = "direct_channel_show";
  const existing = (await admin.api("GET", preferencesPath)) ?? [];
  const preferences = [];

  for (const { name } of roster) {
    const user = await admin.api("GET", "/users/username/" + encodeURIComponent(name));
    const path = fileURLToPath(new URL(`./avatars/${name}.jpg`, import.meta.url));
    if (existsSync(path)) {
      await admin.request("POST", `/users/${user.id}/image`, undefined, [["image", path]]);
    }

    const channel = await admin.api("POST", "/channels/direct", [ownerId, user.id]);
    // Match Mattermost's "open DM" action without reopening chats the user has closed.
    if (!existing.some((preference) => preference.category === category && preference.name === user.id)) {
      preferences.push(
        { user_id: ownerId, category, name: user.id, value: "true" },
        { user_id: ownerId, category: "channel_open_time", name: channel.id, value: String(Date.now()) },
      );
    }
  }
  if (preferences.length) await admin.api("PUT", preferencesPath, preferences);
}

async function cli() {
  const command = process.argv[2];
  const roster = await readRoster();
  if (command === "roster") {
    for (const { name, display, model } of roster) console.log([name, display, model].join("\t"));
  } else {
    // Read mmctl JSON from stdin so access tokens never appear in command arguments.
    let input = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
    if (command === "plan") await plan(input, roster);
    else if (command === "save") await save(process.argv[3], input, roster);
    else if (command === "setup") await setupBots(input, roster, process.argv[3]);
    else if (command === "owner") {
      const username = owner(parse(input, "Mattermost users") ?? []);
      if (!username) throw new Error("Run make up and create your Mattermost account when prompted.");
      console.log(username);
    } else if (command === "team") {
      const team = chooseTeam(input, process.argv[3], process.argv[4] ?? process.env.PI_MATTERMOST_TEAM_ID);
      console.log([team.id, team.name].join("\t"));
    } else throw new Error("Expected roster, plan, save, setup, owner, or team.");
  }
}

if (import.meta.main) await cli().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
