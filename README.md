# pi-mattermost

Run Newton, Heisenberg, Leibniz, and daVinci in Pi alongside a local Mattermost server. For now, chat with the agents in the terminal; they don’t reply in Mattermost yet.

## Setup

With Docker Compose and `make` installed, run this from the checkout:

```sh
make setup
```

1. **Mattermost:** Open the URL shown, create your account, then press **Enter** in the terminal.
2. **Pi:** Choose **OpenAI Codex** or **Anthropic**, then open the URL Pi prints in your browser and follow the code instructions. Setup starts the Pi sessions in the background.

Run `make attach` to see the Pi sessions. Detach with **Ctrl+B**, then **D**. Run `docker compose down` to stop without deleting your data.
