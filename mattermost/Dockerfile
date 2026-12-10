ARG MATTERMOST_IMAGE=mattermost/mattermost-team-edition:12.1.0
FROM ${MATTERMOST_IMAGE} AS upstream

# Keep the upstream runtime unchanged; patch only the web client entry point.
FROM --platform=$BUILDPLATFORM alpine:3.22 AS theme
WORKDIR /out
COPY --from=upstream /mattermost/client/root.html .
COPY theme/ theme/
RUN set -eu; \
    grep -q '</head>' root.html; \
    hash="$(sha256sum theme/* | sha256sum | cut -c1-16)"; \
    assets="pi-theme-$hash"; \
    mv theme "$assets"; \
    sed -i "s|</head>|<link rel=\"stylesheet\" href=\"/static/$assets/slack.css\"></head>|" root.html

FROM upstream
COPY --from=theme /out/ /mattermost/client/
