FROM debian:bookworm-slim
RUN (sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null || true) \
 && apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    openssh-server python3 python3-yaml ansible-core curl procps iproute2 socat ca-certificates \
 && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
 && useradd -m -s /bin/bash ops && mkdir -p /run/sshd /etc/order-api /opt/quota-ledger \
 && chown ops:ops /etc/order-api /opt/quota-ledger
COPY --from=alpine/helm:3.17.3 /usr/bin/helm /usr/local/bin/helm
COPY --from=rancher/k3s:v1.31.4-k3s1 /bin/k3s /usr/local/bin/kubectl
COPY --chmod=755 ctl.sh /opt/quota-ledger/ctl.sh
COPY --chmod=755 entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
