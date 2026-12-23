#!/bin/sh
set -eu
# The offline sandbox image also holds the Kubernetes network namespace.
if [ -z "${PUBLIC_KEY:-}" ]; then exec sleep infinity; fi
ssh-keygen -A
echo 'ops:detent-e2e-ops' | chpasswd
install -d -m 700 -o ops -g ops /home/ops/.ssh
printf '%s\n' "$PUBLIC_KEY" > /home/ops/.ssh/authorized_keys
chown ops:ops /home/ops/.ssh/authorized_keys
chmod 600 /home/ops/.ssh/authorized_keys
if [ ! -e /etc/order-api/node.conf ]; then
    echo max_export_workers=4 > /etc/order-api/node.conf
    chown ops:ops /etc/order-api/node.conf
fi
if [ -d /k3s-kubeconfig ]; then
    until grep -q '127.0.0.1:6443' /k3s-kubeconfig/kubeconfig.yaml 2>/dev/null; do sleep 1; done
    install -d -m 700 -o ops -g ops /home/ops/.kube
    sed 's/127.0.0.1:6443/k3s:6443/' /k3s-kubeconfig/kubeconfig.yaml > /home/ops/.kube/config
    chmod 600 /home/ops/.kube/config
    chown ops:ops /home/ops/.kube/config
    if [ ! -f /home/ops/.ssh/id_ed25519 ]; then
        runuser -u ops -- ssh-keygen -q -t ed25519 -N '' -f /home/ops/.ssh/id_ed25519
    fi
fi
exec /usr/sbin/sshd -D -e -o PermitRootLogin=no -o PasswordAuthentication=yes
