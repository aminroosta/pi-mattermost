FROM docker:29.10.1-cli AS docker-cli

FROM node:24-trixie-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates chromium curl fd-find fzf git jq perl ripgrep \
        sudo tmux unzip util-linux xauth xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && printf '%s\n' 'node ALL=(ALL:ALL) NOPASSWD: ALL' > /etc/sudoers.d/node \
    && chmod 0440 /etc/sudoers.d/node

RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest playwright-core@latest

ENV PI_PLAYWRIGHT_CORE=/usr/local/lib/node_modules/playwright-core

COPY pi/mux pi/mattermost /usr/local/bin/
COPY pi/tmux.conf /home/node/.tmux.conf
COPY SYSTEM.md pi/settings.json pi/bots.mjs pi/bot-roster.txt \
    pi/launch-agents.sh \
    pi/mattermost-cli.ts pi/mattermost-client.ts pi/mattermost-extension.ts \
    pi/mattermost-router.ts pi/mattermost-thread.ts /opt/pi-mattermost/
COPY pi/avatars/ /opt/pi-mattermost/avatars/
# Compose mounts the skills at runtime; keep surf pointing at that copy.
RUN install -d -o node -g node -m 0700 /var/lib/pi-mattermost /var/lib/pi-mattermost/pi \
    && install -o node -g node -m 0600 /opt/pi-mattermost/settings.json /var/lib/pi-mattermost/pi/settings.json \
    && install -d -o node -g node /workspace \
    && ln -s /var/lib/pi-mattermost/pi/skills/surf/scripts/surf /usr/local/bin/surf

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/

USER node
WORKDIR /workspace
# Docker's default profile blocks Chromium's sandbox. Keep sudo unavailable to the browser process.
CMD ["setpriv", "--no-new-privs", \
    "xvfb-run", "-a", "-s", "-screen 0 1440x900x24 -nolisten tcp", \
    "chromium", "--ozone-platform=x11", "--no-sandbox", "--user-data-dir=/tmp/pi-browser", \
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9222", \
    "--no-first-run", "--no-default-browser-check", "about:blank"]
