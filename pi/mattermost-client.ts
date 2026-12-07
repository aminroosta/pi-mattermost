import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const directory = "/var/lib/pi-mattermost";
const tokensPath = join(directory, "bot-tokens.json");

export class Mattermost {
  #token: string;
  readonly member: string;
  readonly origin: string;

  constructor(
    member: string,
    token: string,
    origin = process.env.MATTERMOST_URL || "http://mattermost:8065",
  ) {
    this.member = member;
    this.origin = origin;
    this.#token = token;
  }

  static async connect(member = process.env.MATTERMOST_MEMBER): Promise<Mattermost> {
    if (!member || !/^[a-z0-9][a-z0-9._-]*$/.test(member)) {
      throw new Error("Set MATTERMOST_MEMBER to a bot username, for example newton.");
    }
    let token: unknown;
    try {
      token = JSON.parse(await readFile(tokensPath, "utf8"))[member];
    } catch {
      throw new Error(`Could not load the bot credentials from ${tokensPath}. Run make up on the host to check setup.`);
    }
    if (typeof token !== "string" || !token.trim()) {
      throw new Error(`No Mattermost credentials for @${member}. Check the bot name in pi/bot-roster.txt, then run make up on the host.`);
    }
    return new Mattermost(member, token);
  }

  async request(
    method: string,
    endpoint: string,
    data?: unknown,
    files: [string, string][] = [],
  ): Promise<Response> {
    if (!endpoint.startsWith("/") || endpoint.startsWith("//")) {
      throw new Error("Use an API path, such as /users/me.");
    }
    const path = endpoint.replace(/^\/api\/v4(?=\/|$)/, "");
    const url = new URL(`${this.origin}/api/v4${path}`);
    const headers: Record<string, string> = { Authorization: `Bearer ${this.#token}` };
    let body: string | FormData | undefined;
    if ((method === "GET" || method === "HEAD" || files.length) && data != null &&
        (typeof data !== "object" || Array.isArray(data))) {
      throw new Error("Query and multipart fields must be a JSON object.");
    }
    if (method === "GET" || method === "HEAD") {
      if (files.length) throw new Error("File uploads require POST.");
      for (const [key, value] of Object.entries(data ?? {})) {
        url.searchParams.set(key, String(value));
      }
    } else if (files.length) {
      const form = new FormData();
      for (const [key, value] of Object.entries(data ?? {})) {
        form.append(key, String(value));
      }
      for (const [key, path] of files) {
        const { basename } = await import("node:path");
        form.append(key, new Blob([await readFile(path)]), basename(path));
      }
      body = form;
    } else if (data !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(data);
    }
    const response = await fetch(url, {
      method, headers, body, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({})) as { message?: string };
      throw new Error(`Mattermost HTTP ${response.status}: ${error.message ?? response.statusText}`);
    }
    return response;
  }

  async api<T = any>(method: string, endpoint: string, data?: unknown): Promise<T> {
    const response = await this.request(method, endpoint, data);
    return (response.status === 204 ? null : await response.json()) as T;
  }

  socket(): WebSocket {
    const url = new URL("/api/v4/websocket", this.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        seq: 1, action: "authentication_challenge", data: { token: this.#token },
      }));
    });
    return socket;
  }
}
