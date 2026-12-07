import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { Mattermost } from "./mattermost-client.ts";

const help = `Usage: mattermost [METHOD] /api/path [options]

Send requests as the current bot. Inside the container, set MATTERMOST_MEMBER
to choose a bot account. Use paths like /users/me; /api/v4 is added for you.

  -X, --method METHOD     HTTP method (default GET)
  -f, --field key=value   Query parameter for GET/HEAD; otherwise a string field
  --json JSON|-          JSON request body, or read JSON from stdin
  -F, --file key=@path    Multipart upload, repeat for multiple files
  -o, --output path      Write response bytes to a file

Examples:
  mattermost /users/me
  mattermost /posts/ROOT_ID/thread
  mattermost POST /posts -f channel_id=CHANNEL_ID -f root_id=ROOT_ID -f message='Hello'
  mattermost POST /files -f channel_id=CHANNEL_ID -F files=@./screenshot.png
`;

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(help);
    return;
  }
  let method = "GET";
  if (/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(args[0])) method = args.shift()!;
  let endpoint: string | undefined;
  let output: string | undefined;
  let data: unknown;
  const files: [string, string][] = [];
  const value = () => {
    const result = args.shift();
    if (result === undefined) throw new Error("Missing option value.");
    return result;
  };
  while (args.length) {
    const arg = args.shift()!;
    if (arg === "-X" || arg === "--method") method = value().toUpperCase();
    else if (arg === "-o" || arg === "--output") output = value();
    else if (arg === "--json") {
      const json = value();
      data = JSON.parse(json === "-" ? readFileSync(0, "utf8") : json);
    } else if (["-f", "--field", "-F", "--file"].includes(arg)) {
      const field = value();
      const split = field.indexOf("=");
      if (split < 1) throw new Error("Fields must use key=value.");
      const key = field.slice(0, split);
      const content = field.slice(split + 1);
      if (arg === "-F" || arg === "--file") {
        if (!content.startsWith("@") || content.length < 2) {
          throw new Error("Files must use key=@path.");
        }
        files.push([key, content.slice(1)]);
      } else {
        if (data != null && (typeof data !== "object" || Array.isArray(data))) {
          throw new Error("-f fields require a JSON object.");
        }
        data = { ...(data as Record<string, unknown> | undefined), [key]: content };
      }
    } else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else if (!endpoint) endpoint = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!endpoint) throw new Error("Pass an API path, for example: mattermost /users/me.");
  const client = await Mattermost.connect();
  const response = await client.request(method, endpoint, data, files);
  if (output) {
    await writeFile(output, new Uint8Array(await response.arrayBuffer()));
    process.stdout.write(`${output}\n`);
  } else {
    const text = await response.text();
    if (text) process.stdout.write(
      (response.headers.get("content-type")?.includes("application/json")
        ? JSON.stringify(JSON.parse(text), null, 2) : text) + "\n",
    );
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
