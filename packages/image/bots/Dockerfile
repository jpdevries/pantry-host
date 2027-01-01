# Everything the Telegram bots need on a 64-bit Pi, laid out under /usr/local/lib
# and exported as one tar: Hermes with its own Python, Node, and the Pantry MCP
# server, and optionally the HomeBox one. Built by build-bots.sh. Nothing in here is secret.
FROM debian:bookworm-slim AS hermes
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git \
 && rm -rf /var/lib/apt/lists/*
ARG UV_VERSION
RUN curl -fsSL "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-aarch64-unknown-linux-gnu.tar.gz" \
  | tar xz -C /usr/local/bin --strip-components=1
ARG HERMES_TAG HERMES_COMMIT
RUN git clone --depth 1 --branch "$HERMES_TAG" https://github.com/NousResearch/hermes-agent /usr/local/lib/hermes/app \
 && [ "$(git -C /usr/local/lib/hermes/app rev-parse HEAD)" = "$HERMES_COMMIT" ]
ENV UV_PYTHON_INSTALL_DIR=/usr/local/lib/hermes/python \
    UV_PROJECT_ENVIRONMENT=/usr/local/lib/hermes/venv \
    UV_LINK_MODE=copy
ARG PYTHON_VERSION
RUN uv python install "$PYTHON_VERSION" \
 && cd /usr/local/lib/hermes/app \
 && uv sync --frozen --no-dev --python "$PYTHON_VERSION" --extra anthropic --extra mcp --extra telegram
# Not needed to run it: history, tests, the desktop and web apps' sources.
RUN cd /usr/local/lib/hermes/app \
 && rm -rf .git tests tests-js apps contributors website evals nix docker
# Compile now, because the bots can't write to this folder. A few files are
# templates that don't compile, which doesn't matter.
RUN /usr/local/lib/hermes/venv/bin/python -m compileall -q -j 0 /usr/local/lib/hermes >/dev/null 2>&1 || true
RUN cd /usr/local/lib/hermes/app && HERMES_HOME=/tmp/h /usr/local/lib/hermes/venv/bin/python -m hermes_cli.main --version

FROM node:22-bookworm-slim AS node
ARG SHARP_VERSION
WORKDIR /usr/local/lib/pantry-mcp
# The one dependency that can't be bundled: it has a native part per platform.
# (Without a package.json here, npm installs into its own folder a level up.)
RUN echo '{"private":true}' > package.json \
 && npm install --no-audit --no-fund "sharp@$SHARP_VERSION"
COPY pantry-mcp.mjs ./
RUN node -e 'import("/usr/local/lib/pantry-mcp/node_modules/sharp/lib/index.js").then(()=>console.log("sharp loads"))'

FROM scratch
COPY --from=hermes --chown=0:0 /usr/local/lib/hermes /usr/local/lib/hermes
COPY --from=node --chown=0:0 /usr/local/bin/node /usr/local/lib/node/bin/node
COPY --from=node --chown=0:0 /usr/local/lib/pantry-mcp /usr/local/lib/pantry-mcp
# Empty when built without --homebox-mcp.
COPY --chown=0:0 homebox-mcp /usr/local/lib/homebox-mcp
