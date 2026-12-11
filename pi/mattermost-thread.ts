import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export type Status = "eyes" | "gear" | "white_check_mark" | "warning";
type Report = (status: Status) => void;
type Message = {
  role: string;
  content: string | { type: string; text?: string }[];
  stopReason?: string;
  errorMessage?: string;
};
type RecordFromPi = {
  type: string;
  id?: string;
  success?: boolean;
  data?: { disposition?: string };
  error?: string;
  message?: Message;
  aborted?: boolean;
};
type Response = { resolve: (response: RecordFromPi) => void; reject: (error: Error) => void };

export function mattermostPostId(text: string) {
  return /^\[Mattermost:([a-z0-9]+)\]/.exec(text)?.[1];
}

// One worker can write to this thread's Pi session at a time. The router keeps
// it until it exits, so a new reply cannot race an idle worker's shutdown.
export class ThreadSession {
  readonly closed: Promise<void>;
  closing = false;
  private child: ChildProcessByStdio<Writable, Readable, Readable>;
  private commands = Promise.resolve();
  private queuedCommands = 0;
  private nextId = 0;
  private responses = new Map<string, Response>();
  private requests = new Map<string, { report: Report; accepted: boolean; active: boolean }>();
  private idle?: ReturnType<typeof setTimeout>;
  private failure?: string;

  private log: (line: string) => void;

  constructor(args: string[], log: (line: string) => void, env?: NodeJS.ProcessEnv) {
    this.log = log;
    const child = this.child = spawn("pi", ["--mode", "rpc", ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.closed = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        if (!this.closing || code && code !== 143) this.log(`Pi exited (${signal ?? code})`);
        this.closing = true;
        clearTimeout(this.idle);
        for (const response of this.responses.values()) response.reject(new Error("Pi worker exited"));
        for (const id of this.requests.keys()) this.finish(id, "warning");
        resolve();
      });
    });
    child.on("error", (error) => this.log(error.message));
    child.stdin.on("error", (error) => this.log(error.message));
    createInterface({ input: child.stderr }).on("line", (line) => this.log(line));

    // JSONL splits only on LF; Unicode line separators can occur in messages.
    let line = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      const parts = chunk.split("\n");
      line += parts[0];
      for (let i = 1; i < parts.length; i++) {
        if (line.trim()) this.read(line);
        line = parts[i];
      }
    });
  }

  prompt(id: string, message: string, report: Report) {
    return this.enqueue(async () => {
      this.requests.set(id, { report, accepted: false, active: false });
      try {
        await this.send("prompt", { message, streamingBehavior: "steer" }, id);
      } catch (error) {
        this.finish(id, "warning");
        throw error;
      }
    });
  }

  interrupt() {
    return this.enqueue(async () => {
      if (!this.requests.size) return;
      // Pi's abort alone would continue processing anything left in its queue.
      await this.send("clear_queue");
      await this.send("abort");
      for (const id of this.requests.keys()) this.finish(id, "warning");
    });
  }

  close() {
    if (!this.closing) {
      this.closing = true;
      clearTimeout(this.idle);
      this.child.stdin.end();
      // EOF is graceful for idle Pi. Signal an active Pi to also stop its tools.
      if (this.requests.size || this.queuedCommands) this.child.kill("SIGTERM");
      const deadline = setTimeout(() => this.child.kill("SIGKILL"), 5_000);
      void this.closed.then(() => clearTimeout(deadline));
    }
    return this.closed;
  }

  private enqueue(action: () => Promise<void>) {
    clearTimeout(this.idle);
    this.queuedCommands++;
    const result = this.commands.then(action).finally(() => {
      this.queuedCommands--;
      this.reapWhenIdle();
    });
    this.commands = result.catch(() => {});
    return result;
  }

  private reapWhenIdle() {
    if (this.closing || this.queuedCommands || this.requests.size) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => void this.close(), 60_000);
  }

  private async send(type: string, data = {}, id = `command-${++this.nextId}`) {
    if (this.closing) throw new Error("Pi worker is closing");
    const response = await new Promise<RecordFromPi>((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(new Error(`Pi did not acknowledge ${type}`));
        void this.close();
      }, type === "prompt" ? 60_000 : 10_000);
      this.responses.set(id, {
        resolve: (value) => { clearTimeout(deadline); resolve(value); },
        reject: (error) => { clearTimeout(deadline); reject(error); },
      });
      this.child.stdin.write(JSON.stringify({ id, type, ...data }) + "\n", (error) => {
        if (error) this.responses.get(id)?.reject(error);
      });
    }).finally(() => this.responses.delete(id));
    if (!response.success) throw new Error(response.error || `Pi rejected ${type}`);
  }

  private read(line: string) {
    let event: RecordFromPi;
    try {
      event = JSON.parse(line);
    } catch {
      this.log("Ignoring invalid Pi RPC output");
      return;
    }
    if (!event?.type) return;
    const { type, message } = event;
    if (type === "response") {
      if (!event.id) return;
      const request = this.requests.get(event.id);
      if (request && event.success) {
        if (event.data?.disposition === "handled") this.finish(event.id, "white_check_mark");
        else request.accepted = true;
      }
      this.responses.get(event.id)?.resolve(event);
    } else if (type === "message_start" && message?.role === "user") {
      const text = typeof message.content === "string" ? message.content
        : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      const id = mattermostPostId(text);
      const request = id && this.requests.get(id);
      if (request) {
        request.active = true;
        request.report("gear");
      }
    } else if (type === "message_end" && message?.role === "assistant") {
      this.failure = message.stopReason === "error" || message.stopReason === "aborted"
        ? message.errorMessage || message.stopReason : undefined;
    } else if (type === "agent_start") {
      this.failure = undefined;
    } else if (type === "agent_settled") {
      if (this.failure && !event.aborted) this.log(this.failure);
      for (const [id, request] of this.requests) {
        if (request.active) this.finish(id, event.aborted || this.failure ? "warning" : "white_check_mark");
        // Settled means Pi has no queued work left for this run.
        else if (request.accepted) this.finish(id, "warning");
      }
      this.reapWhenIdle();
    } else if (type === "extension_error" && event.error) {
      this.log(event.error);
    }
  }

  private finish(id: string, status: Status) {
    this.requests.get(id)?.report(status);
    this.requests.delete(id);
  }
}
