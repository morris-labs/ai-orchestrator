# The AI Orchestrator image: one container per project runs the keeper, a tmux
# session per box, and the aio engine.
#
# Build it with scripts/build-image.sh, which packs the engine into
# image/dist/ and passes every pin in image/versions.env as a build argument.
# An installed .deb carries this directory under /usr/share/ai-orchestrator/image/,
# with the engine tarballs already in dist/, so the setup wizard can build
# the image without a source checkout.

# ubuntu:26.04, pinned by the digest of its multi-platform index.
# Looked up 2026-10-28 from registry-1.docker.io. To move to a newer base,
# run scripts/bump-versions.sh --base.
FROM ubuntu:26.04@sha256:0e73b71479e7bc5f006bca872e25c3cd680dc052a0116f90d63ae363537db0dd

# The container user takes the host user's name, uid, and gid, so file
# ownership in the bind mounts matches the host. scripts/build-image.sh passes
# them; the uid and gid default to 1000 (see the remap step).
ARG USER_NAME=user
ARG USER_UID=1000
ARG USER_GID=1000

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Install curl first so the GitHub CLI apt repo step can run.
# Includes a virtual display and the libraries Electron needs, so that an agent
# can run and screenshot the apps without a monitor.
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb xauth imagemagick libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libxss1 \
    libatk-bridge2.0-0t64 libdrm2 libxkbcommon0 \
    curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# GitHub CLI apt repo. curl writes the keyring with -o rather than through a
# pipe, so a failed download fails this step instead of leaving an empty
# keyring for `apt-get install gh` to trip over later.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg && \
    chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] \
https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list

# Passing --build-arg CACHEBUST_PACKAGES=$(date +%s) busts this layer and
# everything after it: apt packages, NodeSource, nvm, SDKMAN, the agent
# CLIs, and the engine. Use it for a full package update without pulling a
# new base image.
ARG CACHEBUST_PACKAGES=1
RUN echo "packages cache key: ${CACHEBUST_PACKAGES}" && \
    apt-get update && apt-get install -y --no-install-recommends \
    # core utilities; iproute2 provides the `ss` command the engine's port
    # discovery polls
    git openssh-client wget zip unzip sudo tmux jq iproute2 \
    # GitHub CLI and git extras
    gh tig lazygit git-delta bat git-lfs git-filter-repo pre-commit \
    # C and C++ toolchain
    build-essential cmake ninja-build clang gdb valgrind pkg-config \
    # Java and Maven
    openjdk-21-jdk maven \
    # Python, with venv for `python3 -m venv`
    python3 python3-pip python3-venv \
    # libfaketime gives a process a moved clock, which measurement suites
    # use to move a server's clock
    libfaketime \
    && rm -rf /var/lib/apt/lists/* && \
    # Ubuntu marks its Python as externally managed (PEP 668), and pip then
    # refuses every install outside a virtual environment, even
    # `pip install --user`. Allow them, so the container user and the review
    # user can each add a Python tool to their own ~/.local without root.
    # Only root can write the system site-packages.
    printf '%s\n' '[install]' 'break-system-packages = true' > /etc/pip.conf

# Ubuntu 24.04 and later base images ship a uid and gid 1000 "ubuntu" user.
# Rename it to match the host user's name, then give it the host user's uid
# and gid, so a host file with mode 0600, such as a sign-in, stays readable.
# A gid can match an existing group, such as 100 (users); a uid must be free.
RUN [[ "${USER_UID}" =~ ^[0-9]+$ && "${USER_GID}" =~ ^[0-9]+$ ]] || \
      { echo "USER_UID and USER_GID must be numbers." >&2; exit 1; } && \
    [[ "${USER_UID}" != 0 && "${USER_GID}" != 0 ]] || \
      { echo "The container user can't be root (uid or gid 0)." >&2; exit 1; } && \
    usermod -l "${USER_NAME}" ubuntu && \
    groupmod -n "${USER_NAME}" ubuntu && \
    usermod -d "/home/${USER_NAME}" -m "${USER_NAME}" && \
    if [[ "${USER_GID}" != 1000 ]]; then groupmod -o -g "${USER_GID}" "${USER_NAME}"; fi && \
    if [[ "${USER_UID}" != 1000 ]]; then \
      if getent passwd "${USER_UID}" > /dev/null; then \
        echo "uid ${USER_UID} belongs to $(getent passwd "${USER_UID}" | cut -d: -f1) in the base image." >&2; exit 1; \
      fi; \
      usermod -u "${USER_UID}" "${USER_NAME}"; \
    fi && \
    usermod -g "${USER_GID}" "${USER_NAME}" && \
    chown -R "${USER_UID}:${USER_GID}" "/home/${USER_NAME}"

# No passwordless sudo: container root is host root on the bind mounts (see
# "Container boundaries" in docs/architecture.md), so an agent must not be
# able to become root. The image has no sudo rule that lets the user become
# root, and it locks the user's password. Its one passwordless rule runs the
# review launcher as the review user (see the review layer below). When the settings name a sudo password reference, the
# server's root setup step installs the password's hash and a rule that asks
# for it in each container it starts (docs/secrets.md). The server runs what
# needs root through `docker exec --user root`, never sudo.
RUN rm -f /etc/sudoers.d/aio && \
    usermod -p '!' "${USER_NAME}"

# System Node.js 22 from NodeSource: it runs the agent CLIs and the engine.
# Ubuntu's own nodejs package lags behind. `corepack enable` links pnpm and
# yarn into /usr/bin, so a command that puts /usr/bin first on PATH still
# finds them: the box user can't write /usr/bin to link them later.
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && \
    apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/* && \
    /usr/bin/corepack enable && \
    { test -x /usr/bin/pnpm || { echo "corepack enable linked no /usr/bin/pnpm" >&2; exit 1; }; }

USER ${USER_NAME}

# nvm and Node.js LTS for project work inside the container. The nvm
# installer is pinned (NVM_VERSION); the LTS release is whatever is current
# at build time, on purpose, so project code runs on a supported Node.js.
# Node.js 25 and later ship no corepack, so the corepack step after the PATH
# lines installs it. A "current" symlink gives PATH a fixed directory.
ARG NVM_VERSION
RUN test -n "${NVM_VERSION}" || { echo "NVM_VERSION is not set; build with scripts/build-image.sh" >&2; exit 1; } && \
    curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION}/install.sh" | bash && \
    bash -c '. "$HOME/.nvm/nvm.sh" && nvm install --lts && nvm alias default node && \
      ln -s "$NVM_DIR/versions/node/$(nvm version default)" "$NVM_DIR/current"'

# SDKMAN and Gradle, the default Gradle release at build time.
RUN curl -fsSL https://get.sdkman.io | bash && \
    bash -c 'source "$HOME/.sdkman/bin/sdkman-init.sh" && sdk install gradle'

# Without a UTF-8 locale, tmux renders non-ASCII characters as underscores.
ENV LANG=C.UTF-8

# nvm and SDKMAN only add their PATH lines to ~/.bashrc, which a
# non-interactive `bash -c` never reads. Expose both toolchains through
# PATH, using the "current" symlinks, so gradle and the nvm node resolve in
# every shell.
ENV NVM_DIR=/home/${USER_NAME}/.nvm
ENV SDKMAN_DIR=/home/${USER_NAME}/.sdkman
ENV PATH=${NVM_DIR}/current/bin:${SDKMAN_DIR}/candidates/gradle/current/bin:${PATH}

# corepack, pinned (COREPACK_VERSION), in the nvm Node.js that PATH finds
# first, with its pnpm and yarn shims. Without it, `corepack` falls through
# to /usr/bin/corepack, whose `corepack enable` can't write /usr/bin as the
# box user, and `pnpm` isn't found. The shims live in the image, so they
# survive a container restart, and the box user owns the nvm directory, so a
# project's own `corepack enable` works without root.
# COREPACK_ENABLE_DOWNLOAD_PROMPT=0 stops a plain `pnpm` in a terminal from
# waiting for a yes before corepack downloads the project's package manager.
ARG COREPACK_VERSION
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN test -n "${COREPACK_VERSION}" || { echo "COREPACK_VERSION is not set; build with scripts/build-image.sh" >&2; exit 1; } && \
    bin="${NVM_DIR}/current/bin" && \
    "${bin}/npm" install -g --no-audit --no-fund "corepack@${COREPACK_VERSION}" && \
    "${bin}/corepack" enable && \
    for tool in corepack pnpm pnpx yarn yarnpkg; do \
      test "$(command -v "${tool}")" = "${bin}/${tool}" || \
        { echo "${tool} doesn't resolve to ${bin}/${tool}" >&2; exit 1; }; \
    done && \
    { test "$(corepack --version)" = "${COREPACK_VERSION}" || \
      { echo "the corepack in ${bin} isn't ${COREPACK_VERSION}" >&2; exit 1; }; }

# Playwright, pinned (PLAYWRIGHT_VERSION), with its headless Chromium and
# Firefox and the system libraries and fonts they need, so an agent can
# drive a browser without an install. Non-root users can't install the
# system libraries themselves. WebKit is left out: its libraries add about
# 400 MB, on top of its own 250 MB.
#
# Root installs the package into /opt/playwright and the browsers into
# /opt/ms-playwright, both root-owned and readable by every user, so the
# container user and the review user share them and neither can change
# them. PLAYWRIGHT_BROWSERS_PATH points every Playwright at the browsers,
# and NODE_PATH lets a script `require("playwright")` without an install;
# the review launcher sets both for review calls too
# (packages/engine/src/review-run/environment.ts). A project that pins
# another Playwright version needs that version's browsers: it can install
# them with its own PLAYWRIGHT_BROWSERS_PATH, such as a folder in its home.
#
# /usr/local/bin/playwright runs the pinned CLI, and /usr/local/bin/chromium
# links to Playwright's full Chromium, for Puppeteer
# (PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/chromium) and other tools that
# take a Chrome binary. Without a user namespace, Chromium runs only with
# --no-sandbox, which Playwright passes by itself.
#
# The layer comes after the toolchains, which rarely change, and before the
# agent CLIs, which change most often. Like the CLI layer, it runs npm with
# PATH reset to system directories, so the system Node.js 22 installs it.
# It ends by launching both browsers through Playwright, and Chromium
# directly, as the container user; the engine layer does the same for the
# review user through the review launcher.
USER root
ARG PLAYWRIGHT_VERSION
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
ENV NODE_PATH=/opt/playwright/node_modules
# BuildKit gives the folder that COPY creates the same --chmod mode as the
# file, so the RUN sets the folder back to 0755: without the execute bit, no
# other user can reach the check script.
COPY --chmod=0644 browsers/check-browsers.cjs /usr/local/lib/ai-orchestrator/
RUN test -n "${PLAYWRIGHT_VERSION}" || { echo "PLAYWRIGHT_VERSION is not set; build with scripts/build-image.sh" >&2; exit 1; } && \
    chmod 0755 /usr/local/lib/ai-orchestrator && \
    image_path="${PATH}" && \
    export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin DEBIAN_FRONTEND=noninteractive && \
    mkdir -p /opt/playwright && \
    /usr/bin/npm install --prefix /opt/playwright --no-audit --no-fund --no-update-notifier \
      "playwright@${PLAYWRIGHT_VERSION}" && \
    version="$(/usr/bin/node -p "require('/opt/playwright/node_modules/playwright/package.json').version")" && \
    { test "${version}" = "${PLAYWRIGHT_VERSION}" || \
      { echo "npm installed playwright ${version}, not ${PLAYWRIGHT_VERSION}" >&2; exit 1; }; } && \
    /opt/playwright/node_modules/.bin/playwright install --with-deps chromium firefox && \
    rm -rf /var/lib/apt/lists/* /root/.npm /root/.cache && \
    chmod -R a+rX,go-w /opt/playwright /opt/ms-playwright && \
    printf '%s\n' "${version}" > /etc/playwright-version && \
    chromium="$(/usr/bin/node -p "require('/opt/playwright/node_modules/playwright').chromium.executablePath()")" && \
    { test -x "${chromium}" || { echo "Playwright's Chromium isn't at ${chromium}" >&2; exit 1; }; } && \
    ln -s "${chromium}" /usr/local/bin/chromium && \
    ln -s /opt/playwright/node_modules/.bin/playwright /usr/local/bin/playwright && \
    check_home="$(mktemp -d)" && \
    chown "${USER_NAME}:" "${check_home}" && \
    runuser -u "${USER_NAME}" -- env HOME="${check_home}" TMPDIR="${check_home}" PATH="${image_path}" \
      node /usr/local/lib/ai-orchestrator/check-browsers.cjs chromium firefox && \
    { dom="$(runuser -u "${USER_NAME}" -- env HOME="${check_home}" TMPDIR="${check_home}" PATH="${image_path}" \
        chromium --headless --no-sandbox --disable-gpu --user-data-dir="${check_home}/chromium" \
        --dump-dom 'data:text/html,<title>aio-browser-check</title>' 2>&1)" || \
      { echo "chromium --dump-dom failed: ${dom}" >&2; exit 1; }; } && \
    { [[ "${dom}" == *'<title>aio-browser-check</title>'* ]] || \
      { echo "chromium --dump-dom printed: ${dom}" >&2; exit 1; }; } && \
    rm -rf "${check_home}"

# The agent CLIs, pinned in image/versions.env. They sit after the toolchain
# so a version bump, or --build-arg CACHEBUST=$(date +%s), rebuilds only
# this layer and the ones after it. /usr/bin/npm is the system npm, not the
# nvm one that PATH finds first, but it starts with `#!/usr/bin/env node`, so
# the step resets PATH to system directories: with the nvm node first, npm
# installs into the box user's nvm directory, as root. Each CLI's version
# goes in its own /etc/*-version file, which the server reads for the image
# status. A
# package upgrade passes the CLI versions the current image carries and no
# CACHEBUST, so Docker's cache serves this layer and every one above it, and
# only the engine layer rebuilds. Keep every ARG that changes with the release,
# such as AIO_ENGINE_VERSION, below this layer, or each release would rebuild it.
USER root
ARG CACHEBUST=1
ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
ARG COPILOT_VERSION
RUN echo "agent CLI cache key: ${CACHEBUST}" && \
    export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin && \
    for v in CLAUDE_CODE_VERSION CODEX_VERSION COPILOT_VERSION; do \
      test -n "${!v}" || { echo "$v is not set; build with scripts/build-image.sh" >&2; exit 1; }; \
    done && \
    /usr/bin/npm install -g --no-audit --no-fund \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@openai/codex@${CODEX_VERSION}" \
      "@github/copilot@${COPILOT_VERSION}" && \
    root="$(/usr/bin/npm root -g)" && \
    { test "${root}" = /usr/lib/node_modules || \
      { echo "npm installed the CLIs into ${root}, not /usr/lib/node_modules" >&2; exit 1; }; } && \
    for pair in /etc/claude-code-version:@anthropic-ai/claude-code:CLAUDE_CODE_VERSION \
                /etc/codex-version:@openai/codex:CODEX_VERSION \
                /etc/copilot-version:@github/copilot:COPILOT_VERSION; do \
      file="${pair%%:*}"; rest="${pair#*:}"; pkg="${rest%:*}"; pin="${rest##*:}"; \
      /usr/bin/node -p "require('${root}/${pkg}/package.json').version" > "$file" && \
      test "$(cat "$file")" = "${!pin}" || { echo "$file doesn't match ${pin}" >&2; exit 1; }; \
    done

# The review user, aio-review, runs review agents and the untrusted code
# they start, apart from the container user. scripts/build-image.sh passes a
# uid and gid that no host user or group has, so a file the review user
# makes never belongs to someone on the host. The review user has no sudo
# rule, a locked password, and no login shell. The container user reaches
# it through one passwordless sudo rule (image/review/sudoers) for one
# root-owned launcher (image/review/aio-review-run).
#
# Every setuid program that any user could run becomes executable only by
# its owner and the aio-trusted group, which the container user joins: the
# container user keeps su, sudo, passwd, mount, and the rest, and the review
# user can run none of them. The sweep comes after every package install,
# so it sees every setuid program the image has.
#
# sudo is pinned to sudo.ws: the rule relies on its sudoers semantics, and a
# newer base image could switch the alternative to sudo-rs.
#
# image/review/check-review-user.sh checks the result, including what sudo
# lets each user do, and that the review user can install tools with npm,
# npx, pnpm, and pip into its own home over the network but can't write the
# image's shared tools. It fails the build when a check fails.
ARG AIO_REVIEW_UID=64900
ARG AIO_REVIEW_GID=64900
COPY --chmod=0755 review/aio-review-run review/check-review-user.sh /tmp/aio-review/
COPY --chmod=0644 review/sudoers review/gitconfig /tmp/aio-review/
RUN [[ "${AIO_REVIEW_UID}" =~ ^[0-9]+$ && "${AIO_REVIEW_GID}" =~ ^[0-9]+$ ]] || \
      { echo "AIO_REVIEW_UID and AIO_REVIEW_GID must be numbers." >&2; exit 1; } && \
    [[ "${AIO_REVIEW_UID}" != 0 && "${AIO_REVIEW_GID}" != 0 ]] || \
      { echo "The review user can't be root (uid or gid 0)." >&2; exit 1; } && \
    [[ "${AIO_REVIEW_UID}" != "${USER_UID}" && "${AIO_REVIEW_GID}" != "${USER_GID}" ]] || \
      { echo "The review user needs a uid and gid of its own, not the container user's." >&2; exit 1; } && \
    [[ "${USER_NAME}" =~ ^[a-z_][a-z0-9_-]*$ ]] || \
      { echo "USER_NAME ${USER_NAME} can't go in a sudo rule." >&2; exit 1; } && \
    { ! getent passwd "${AIO_REVIEW_UID}" > /dev/null || \
      { echo "uid ${AIO_REVIEW_UID} belongs to $(getent passwd "${AIO_REVIEW_UID}" | cut -d: -f1) in the image." >&2; exit 1; }; } && \
    { ! getent group "${AIO_REVIEW_GID}" > /dev/null || \
      { echo "gid ${AIO_REVIEW_GID} belongs to $(getent group "${AIO_REVIEW_GID}" | cut -d: -f1) in the image." >&2; exit 1; }; } && \
    update-alternatives --set sudo /usr/bin/sudo.ws && \
    groupadd -g "${AIO_REVIEW_GID}" aio-review && \
    useradd -l -u "${AIO_REVIEW_UID}" -g aio-review -M -d /var/lib/aio-review/home \
      -s /usr/sbin/nologin -c "AI Orchestrator review user" aio-review && \
    usermod -p '!' aio-review && \
    groupadd -r aio-trusted && \
    usermod -aG aio-trusted "${USER_NAME}" && \
    install -d -o aio-review -g aio-review -m 0755 /var/lib/aio-review \
      /var/lib/aio-review/codex /var/lib/aio-review/runs /var/lib/aio-review/calls && \
    install -d -o aio-review -g aio-review -m 0700 /var/lib/aio-review/home \
      /var/lib/aio-review/claude /var/lib/aio-review/tmp && \
    install -d -o root -g root -m 0755 /etc/aio-review /usr/local/libexec && \
    install -o root -g root -m 0644 /tmp/aio-review/gitconfig /etc/aio-review/gitconfig && \
    sed "s/@USER_NAME@/${USER_NAME}/g" /tmp/aio-review/sudoers > /tmp/aio-review/sudoers.rule && \
    install -o root -g root -m 0440 /tmp/aio-review/sudoers.rule /etc/sudoers.d/aio-review && \
    visudo -cf /etc/sudoers.d/aio-review && \
    install -o root -g root -m 0755 /tmp/aio-review/aio-review-run /usr/local/libexec/aio-review-run && \
    while IFS= read -r -d '' program; do \
      if [[ -g "${program}" ]]; then \
        chmod o-x "${program}"; \
      else \
        chgrp aio-trusted "${program}" && chmod u=rwxs,g=rx,o= "${program}"; \
      fi; \
    done < <(find / -xdev -type f -perm -4000 -perm -0001 -print0) && \
    /tmp/aio-review/check-review-user.sh "${USER_NAME}" "${AIO_REVIEW_UID}" "${AIO_REVIEW_GID}" && \
    rm -rf /tmp/aio-review

# The engine, from the tarball scripts/build-image.sh packs into dist/: a
# `pnpm deploy` of @aio/engine with node_modules already in it, at the
# versions in pnpm-lock.yaml, including workspace packages such as
# @aio/contracts. The build only unpacks it, so no dependency comes
# from the npm registry and every host gets the versions the tests ran
# against. The engine layer comes last among the installs because it
# changes most often.
# The box user runs the engine, so the build makes every engine file
# readable by all, whatever modes the tarball carries.
# The build then runs the review launcher's `probe` as the container user
# through the review user's sudo rule, which checks the rule, the wrapper,
# the caller check, and that the launcher reports this engine. Then it runs
# one real call, `/bin/cat` on a short input, which exercises prlimit,
# setpriv, the request checks, and the input and output relay. A second
# call launches headless Chromium through Playwright as the review user,
# which checks that the launcher's environment reaches the image's
# browsers. The build then empties the review user's home, where the
# browser might leave a cache, and checks that the calls leave nothing in
# /var/lib/aio-review.
ARG AIO_ENGINE_VERSION
COPY dist/ /tmp/aio-dist/
RUN test -n "${AIO_ENGINE_VERSION}" || { echo "AIO_ENGINE_VERSION is not set; build with scripts/build-image.sh" >&2; exit 1; } && \
    test -f "/tmp/aio-dist/aio-engine-${AIO_ENGINE_VERSION}.tgz" || \
      { echo "dist/aio-engine-${AIO_ENGINE_VERSION}.tgz is missing; run scripts/build-image.sh" >&2; exit 1; } && \
    mkdir -p /usr/local/lib/ai-orchestrator && \
    tar -xzf "/tmp/aio-dist/aio-engine-${AIO_ENGINE_VERSION}.tgz" \
      -C /usr/local/lib/ai-orchestrator --no-same-owner && \
    engine_pkg=/usr/local/lib/ai-orchestrator/engine && \
    { test -d "${engine_pkg}/node_modules" || \
      { echo "dist/aio-engine-${AIO_ENGINE_VERSION}.tgz has no node_modules; pack it with scripts/build-image.sh" >&2; exit 1; }; } && \
    chmod -R u=rwX,go=rX "${engine_pkg}" && \
    engine_ver="$(/usr/bin/node -p "require('${engine_pkg}/package.json').version")" && \
    test "${engine_ver}" = "${AIO_ENGINE_VERSION}" && \
    engine_hash="$(tr -d '[:space:]' < "${engine_pkg}/dist/identity")" && \
    { test -n "${engine_hash}" || { echo "the engine package has no dist/identity; build it with scripts/build-image.sh" >&2; exit 1; }; } && \
    printf '%s+%s\n' "${engine_ver}" "${engine_hash}" > /etc/aio-engine-version && \
    engine_bin="$(/usr/bin/node -p "const p=require('${engine_pkg}/package.json'); (typeof p.bin === 'string' ? p.bin : p.bin?.['aio-engine']) ?? ''")" && \
    { test -n "${engine_bin}" || { echo "the engine package has no aio-engine bin" >&2; exit 1; }; } && \
    { test -f "${engine_pkg}/${engine_bin#./}" || { echo "the engine bin ${engine_bin} is missing from the package" >&2; exit 1; }; } && \
    printf '#!/bin/sh\n# Runs the engine on the system Node.js 22, whatever nvm puts first on PATH.\nexec /usr/bin/node %s "$@"\n' \
      "${engine_pkg}/${engine_bin#./}" > /usr/local/bin/aio-engine && \
    chmod 0755 /usr/local/bin/aio-engine && \
    secret_bin="$(/usr/bin/node -p "require('${engine_pkg}/package.json').bin['aio-secret'] ?? ''")" && \
    { test -n "${secret_bin}" || { echo "the engine package has no aio-secret bin" >&2; exit 1; }; } && \
    { test -f "${engine_pkg}/${secret_bin#./}" || { echo "the secret bin ${secret_bin} is missing from the package" >&2; exit 1; }; } && \
    printf '#!/bin/sh\n# Gets secrets from the AI Orchestrator secrets broker, on the system Node.js 22.\nexec /usr/bin/node %s "$@"\n' \
      "${engine_pkg}/${secret_bin#./}" > /usr/local/bin/aio-secret && \
    chmod 0755 /usr/local/bin/aio-secret && \
    build_bin="$(/usr/bin/node -p "require('${engine_pkg}/package.json').bin['aio-build'] ?? ''")" && \
    { test -n "${build_bin}" || { echo "the engine package has no aio-build bin" >&2; exit 1; }; } && \
    { test -f "${engine_pkg}/${build_bin#./}" || { echo "the build bin ${build_bin} is missing from the package" >&2; exit 1; }; } && \
    printf '#!/bin/sh\n# Drives a build through the engine build socket, on the system Node.js 22.\nexec /usr/bin/node %s "$@"\n' \
      "${engine_pkg}/${build_bin#./}" > /usr/local/bin/aio-build && \
    chmod 0755 /usr/local/bin/aio-build && \
    review_bin="$(/usr/bin/node -p "require('${engine_pkg}/package.json').bin['aio-box-review'] ?? ''")" && \
    { test -n "${review_bin}" || { echo "the engine package has no aio-box-review bin" >&2; exit 1; }; } && \
    { test -f "${engine_pkg}/${review_bin#./}" || { echo "the box review bin ${review_bin} is missing from the package" >&2; exit 1; }; } && \
    printf '#!/bin/sh\n# Starts a review run of this box through the secrets broker, on the system Node.js 22.\nexec /usr/bin/node %s "$@"\n' \
      "${engine_pkg}/${review_bin#./}" > /usr/local/bin/aio-box-review && \
    chmod 0755 /usr/local/bin/aio-box-review && \
    drive_bin="$(/usr/bin/node -p "require('${engine_pkg}/package.json').bin['aio-drive'] ?? ''")" && \
    { test -n "${drive_bin}" || { echo "the engine package has no aio-drive bin" >&2; exit 1; }; } && \
    { test -f "${engine_pkg}/${drive_bin#./}" || { echo "the drive bin ${drive_bin} is missing from the package" >&2; exit 1; }; } && \
    printf '#!/bin/sh\n# Drives the boxes of a granted project through the secrets broker, on the system Node.js 22.\nexec /usr/bin/node %s "$@"\n' \
      "${engine_pkg}/${drive_bin#./}" > /usr/local/bin/aio-drive && \
    chmod 0755 /usr/local/bin/aio-drive && \
    { test -f "${engine_pkg}/dist/review-run-main.js" || \
      { echo "the engine package has no dist/review-run-main.js, which the review launcher runs" >&2; exit 1; }; } && \
    probe="$(runuser -u "${USER_NAME}" -- sudo -n -u aio-review /usr/local/libexec/aio-review-run probe < /dev/null)" && \
    { [[ "${probe}" == *'"launcher":"aio-review-run"'* && "${probe}" == *"\"engine\":\"${engine_ver}+${engine_hash}\""* ]] || \
      { echo "the review launcher's probe printed: ${probe}" >&2; exit 1; }; } && \
    call_out="$(printf '%s\n%s' '{"v":1,"callId":"01JF0000000000000000000000","kind":"command","argv":["/bin/cat"],"cwd":"/var/lib/aio-review","timeoutMs":60000}' 'review-call-ok' \
      | runuser -u "${USER_NAME}" -- sudo -n -u aio-review /usr/local/libexec/aio-review-run call)" && \
    { test "${call_out}" = review-call-ok || \
      { echo "the review launcher's call check printed: ${call_out}" >&2; exit 1; }; } && \
    browser_out="$(printf '%s\n' '{"v":1,"callId":"01JF0000000000000000000001","kind":"command","argv":["node","/usr/local/lib/ai-orchestrator/check-browsers.cjs","chromium"],"cwd":"/var/lib/aio-review","timeoutMs":180000,"nproc":4096}' \
      | runuser -u "${USER_NAME}" -- sudo -n -u aio-review /usr/local/libexec/aio-review-run call)" && \
    { test "${browser_out}" = "chromium ok" || \
      { echo "the review launcher's browser check printed: ${browser_out}" >&2; exit 1; }; } && \
    find /var/lib/aio-review/home -mindepth 1 -delete && \
    { test -z "$(find /var/lib/aio-review/calls /var/lib/aio-review/tmp -mindepth 1 -print -quit)" || \
      { echo "the review launcher's call check left files in /var/lib/aio-review:" >&2; \
        ls -laR /var/lib/aio-review/calls /var/lib/aio-review/tmp >&2; exit 1; }; } && \
    rm -rf /tmp/aio-dist

# The keeper scripts the server runs: keeper.sh is the container's PID 1
# and starts the engine; start-session.sh starts one box's tmux session.
COPY --chmod=0755 keeper/keeper.sh keeper/start-session.sh /usr/local/lib/ai-orchestrator/

USER ${USER_NAME}

# The server sets the working directory (-w) and the command (the keeper)
# for every container it creates, so the image has no CMD. This directory
# is only a fallback.
WORKDIR /home/${USER_NAME}/workspace

# The engine's health route needs no token. AIO_ENGINE_PORT comes from
# the server; 20411 is the engine's default port.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${AIO_ENGINE_PORT:-20411}/api/v1/health" > /dev/null || exit 1
