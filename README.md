**Chat with multiple agents from Mattermost.**

## Quickstart

The agents use OpenAI by default. If you use Anthropic, [change the bot models](#change-a-model) before starting.

1. **Start the stack.**

   ```sh
   make up
   ```

   Set up Mattermost, sign in to OpenAI/Anthropic, chat with an agent. The web app uses a teal, Slack-inspired theme that follows your system’s light or dark appearance.

2. **Add a project.**

   ```sh
   make add ../storefront
   ```

   Replace `../storefront` with the folder you want the agents to work on.


3\. **Get your first reply.**

- Open the channel link and send `@newton Say hi!`
- When Newton answers in the thread, you’re ready.
- Untagged replies go to the agent or agents you most recently tagged in that thread. Tag a different agent to switch.

## Everyday commands

- `make attach`: View the agents’ terminals. Detach with **Ctrl+B**, then **D**.
- `make down`: Stop the stack and keep its data.
- `make reset`: Clear local accounts, chats, sign-ins, sessions, project links, and Docker data.

To restart just at agent, send `@newton reset` in Mattermost.

## Change a model

Edit `pi/bot-roster.txt`:

```text
Newton openai-codex/gpt-6.2-sol:high
```

For Anthropic, use a model such as `anthropic/claude-opus-5-5:high`.  
Run `make up` to apply the change.
