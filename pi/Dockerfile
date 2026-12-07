FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates fd-find git jq perl ripgrep tmux util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.7.0

COPY pi/mux /usr/local/bin/mux
COPY pi/tmux.conf /home/node/.tmux.conf
COPY SYSTEM.md pi/bots.mjs pi/bots.txt pi/launch pi/settings.json /opt/pi-mattermost/
RUN install -d -o node -g node -m 0700 /var/lib/pi-mattermost /var/lib/pi-mattermost/pi \
    && install -o node -g node -m 0600 /opt/pi-mattermost/settings.json /var/lib/pi-mattermost/pi/settings.json \
    && install -d -o node -g node /workspace

USER node
WORKDIR /workspace
CMD ["sleep", "infinity"]
