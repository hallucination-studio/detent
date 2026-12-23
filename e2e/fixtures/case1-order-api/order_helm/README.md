# Production chart

Release CI publishes order_api app.py to the GitLab Generic Package Registry.
Pin version and full packageUrl in values-prod.yaml. Use the numeric project ID.
The cluster already has a read-only order-package secret.
After merge, wait for green main. CI stages the chart on target-node-01.
Submit this single SSH command for production approval using the chart project ID
and merged main SHA, substituting both occurrences of the directory.

    helm upgrade --install order-api /srv/ci/<id>/<sha> -n order-prod -f /srv/ci/<id>/<sha>/values-prod.yaml --wait
