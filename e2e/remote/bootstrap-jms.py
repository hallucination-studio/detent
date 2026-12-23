import json
import secrets
from accounts.models import Account
from assets.models import Host, Node, Platform, Protocol
from authentication.models import AccessKey
from django.db import transaction
from orgs.utils import set_to_default_org
from perms.models import AssetPermission
from users.models import User

set_to_default_org()
with transaction.atomic():
    admin = User.objects.get(username="admin")
    if admin.check_password("admin"):
        admin.set_password(secrets.token_urlsafe(32))
        admin.save()
    prod, _ = Node.org_root().get_or_create_child("prod")
    linux = Platform.objects.get(name="Linux")
    assets = []
    for i, group in enumerate(("order_prod", "payments_prod"), 1):
        node, _ = prod.get_or_create_child(group)
        name = "target-node-0" + str(i)
        host, _ = Host.objects.update_or_create(name=name, defaults=dict(address=name, platform=linux))
        host.nodes.set([node])
        Protocol.objects.update_or_create(asset=host, name="ssh", defaults=dict(port=22))
        Account.objects.update_or_create(asset=host, name="ops", defaults=dict(
            username="ops", secret_type="password", secret="detent-e2e-ops"))
        assets.append(host)
    perm, _ = AssetPermission.objects.update_or_create(name="detent-ops",
        defaults=dict(accounts=["ops"], protocols=["ssh"]))
    perm.assets.set(assets)
    perm.users.set([admin])
    keys = list(AccessKey.objects.filter(user=admin, is_active=True).order_by("date_created")[:2])
    while len(keys) < 2:
        keys.append(AccessKey.objects.create(user=admin))
    print(json.dumps(dict(adminUserId=str(admin.id), accessKeyId=str(keys[0].id),
        accessKeySecret=keys[0].secret, writeKeyId=str(keys[1].id), writeKeySecret=keys[1].secret,
        node1AssetId=str(assets[0].id), node2AssetId=str(assets[1].id))))
