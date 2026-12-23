FROM gitlab/gitlab-runner:ubuntu-v18.3.0
RUN (sed -i 's|archive.ubuntu.com|mirrors.tuna.tsinghua.edu.cn|g; s|security.ubuntu.com|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list /etc/apt/sources.list.d/* 2>/dev/null || true) \
 && apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    python3 python3-pytest python3-yaml golang-go ansible-core git curl tar \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /home/gitlab-runner /srv/ci && chown gitlab-runner /home/gitlab-runner /srv/ci
COPY --from=alpine/helm:3.17.3 /usr/bin/helm /usr/local/bin/helm
