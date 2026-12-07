import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

const tokensPath = "/var/lib/pi-mattermost/bot-tokens.json";
const roster = (await readFile(new URL("./bots.txt", import.meta.url), "utf8")).trim().split("\n");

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

async function plan(input) {
  const users = parse(input, "Mattermost users") ?? [];
  if (!users.some((user) => !user.is_bot && !user.delete_at && user.roles?.split(" ").includes("system_admin"))) {
    console.log("needs-admin");
    return;
  }

  const tokens = await readTokens();
  for (const display of roster) {
    const name = display.toLowerCase();
    const user = users.find((user) => user.username === name);
    let action;
    if (!user) {
      action = "create";
    } else if (user.delete_at) {
      throw new Error(`@${name} is disabled in Mattermost; restore it before running setup.`);
    } else if (!user.is_bot) {
      if (user.email !== `${name}@bots.pi-mattermost.invalid` || user.roles !== "system_user") {
        throw new Error(`@${name} is already in use by a human account. Setup will not convert it.`);
      }
      action = "convert"; // Resume a setup interrupted between creating and converting the user.
    } else if (user.roles !== "system_user") {
      throw new Error(`@${name} has elevated Mattermost permissions. Setup will not provision it.`);
    } else if (!(await usable(name, tokens[name]))) {
      action = "token";
    }
    if (action) console.log(name, display, action);
  }
}

async function save(name, input) {
  if (!roster.some((display) => display.toLowerCase() === name)) throw new Error("Unknown bot.");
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

try {
  // Read mmctl JSON from stdin so access tokens never appear in command arguments.
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
  if (process.argv[2] === "plan") await plan(input);
  else if (process.argv[2] === "save") await save(process.argv[3], input);
  else throw new Error("Expected plan or save.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
