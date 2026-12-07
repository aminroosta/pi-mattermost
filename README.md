# pi-mattermost

Ask a Pi agent to track down a bug from Mattermost, then get back to what you were doing. Follow up in the same thread, even if the fix spans two repos. You don’t have to keep a Pi terminal open.

## Quickstart

You’ll need Docker with Compose and `make`. The bots use OpenAI Codex by default. If you use Anthropic, [change the bot models](#change-a-model) before starting.

1. **Start the stack.**

   ```sh
   make up
   ```

   On your first run, open the Mattermost link, create an account, and create or join a team. Then follow the sign-in prompts in your terminal. Just want to try it? Open Newton under **Direct Messages** or say hi to `@newton` in **Town Square**—no project needed.

2. **Add a project.**

   ```sh
   make add ../storefront
   ```

   Replace `../storefront` with the folder you want the agents to work on.

3. **Get your first reply.** Open the channel link and send `@newton Reply with pong.` When Newton answers in the thread, you’re ready. You can reply there without tagging Newton again.

Project channels are visible to everyone on the team. Only invite people you trust to ask the bots to read or edit **any** folder you’ve added. Let active tasks finish before adding a folder or changing a model—both restart the agents.

## Everyday commands

- `make attach`: View the agents’ terminals. Detach with **Ctrl+B**, then **D**.
- `make down`: Stop the stack and keep its data.
- `make reset`: Clear local accounts, chats, sign-ins, sessions, and project links after confirmation. Your project files stay on disk.

To restart just one agent, the first local admin can send `@newton reset` in Mattermost.

## Change a model

Edit the bot’s line in `pi/bots.txt`. Here’s the default:

```text
Newton openai-codex/gpt-6.2-sol:high
```

For Anthropic, use a model such as `anthropic/claude-opus-5-5:high`. Run `make up` to apply the change.
