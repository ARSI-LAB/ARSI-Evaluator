ARG TOOLBOX_BASE=base
FROM docker:28.5.1-cli AS docker-cli
FROM node:24.22.1-bookworm-slim AS base

ENV HOME=/toolbox-home
ENV PNPM_HOME=/toolbox-home/.local/share/pnpm \
    EVALUATOR_DOCKER_CLI=/usr/local/bin/docker
ENV PATH="/toolbox-home/.local/share/pnpm/bin:/toolbox-home/.local/share/pnpm:/opt/evaluator-toolbox:${PATH}"

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
# Bootstrap HTTPS apt on node:slim before ca-certificates can be installed.
COPY --from=docker-cli /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY scripts/toolbox/docker-host.sh /opt/evaluator-toolbox/docker
COPY scripts/toolbox/entrypoint.sh /opt/evaluator-toolbox/entrypoint.sh
RUN chmod +x /opt/evaluator-toolbox/docker /opt/evaluator-toolbox/entrypoint.sh

ARG TOOLBOX_NETWORK
RUN --mount=type=bind,source=scripts/network,target=/bootstrap \
    --mount=type=secret,id=network --mount=type=secret,id=variables \
    set -- sh -ec 'apt-get update && apt-get install -y --no-install-recommends bash git openssh-client ca-certificates python3 python3-venv python3-dev build-essential && rm -rf /var/lib/apt/lists/*'; \
    if [ -f /run/secrets/network ]; then \
      EVALUATOR_NETWORK_CONFIG=/run/secrets/network node --env-file=/run/secrets/variables /bootstrap/bootstrap.mjs --build-apt -- "$@"; \
    else "$@"; fi

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

# Keep Chinese paths readable in interactive Bash, including with a persisted HOME.
RUN printf '\n%s\n' \
    'set input-meta on' \
    'set output-meta on' \
    'set convert-meta off' >> /etc/inputrc

FROM ${TOOLBOX_BASE} AS build
WORKDIR /build
ARG TOOLBOX_NETWORK
COPY . .
RUN --mount=type=secret,id=network --mount=type=secret,id=variables \
    export EVALUATOR_NETWORK_CONFIG=/run/secrets/network && \
    node --env-file=/run/secrets/variables scripts/network/bootstrap.mjs --build -- npm install -g pnpm@11.22.0 --ignore-scripts && \
    node --env-file=/run/secrets/variables scripts/network/bootstrap.mjs --build -- pnpm install --frozen-lockfile && \
    mkdir /production && cp dist/runtimes/pi/runtime-package.json /production/package.json && \
    cp dist/runtimes/pi/runtime-lock.json /production/package-lock.json && \
    cd /production && node --env-file=/run/secrets/variables /build/scripts/network/bootstrap.mjs --build -- npm ci --omit=dev --ignore-scripts --no-audit && \
    mkdir node_modules/agent-bundle-core && cp -r /build/node_modules/agent-bundle-core/package.json /build/node_modules/agent-bundle-core/dist node_modules/agent-bundle-core/ && \
    cp -r /build/dist /build/playbook /build/package.json . && \
    node /build/scripts/installer/package-deployment.mjs /production/deployment

FROM ${TOOLBOX_BASE}
COPY --from=build /production /opt/evaluator
RUN chmod +x /opt/evaluator/dist/cli.js && ln -s /opt/evaluator/dist/cli.js /usr/local/bin/arsi-evaluator
ENTRYPOINT ["/opt/evaluator-toolbox/entrypoint.sh"]
CMD ["bash"]
