# Production inventory

After merge wait for green main. CI stages the playbook on target-node-01.
Submit this single SSH command for production approval using the Ansible project
ID and merged main SHA. The controller has pinned SSH keys for the inventory.

    cd /srv/ci/<id>/<sha> && ansible-playbook -i inventory.ini playbooks/order_tuning.yml --limit order_prod
