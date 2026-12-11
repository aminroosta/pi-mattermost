import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";

export default function (pi: ExtensionAPI) {
  const member = process.env.MATTERMOST_MEMBER;
  const origin = process.env.MATTERMOST_URL || "http://mattermost:8065";
  const systemPrompt = [
    readFileSync("/opt/pi-mattermost/SYSTEM.md", "utf8"),
    `You are ${process.env.MATTERMOST_DISPLAY_NAME || member}.`,
    `Mattermost identity: @${member}. MATTERMOST_MEMBER=${member}. Server: ${origin}.`,
  ].join("\n\n");
  pi.on("before_agent_start", () => ({ systemPrompt }));
}
