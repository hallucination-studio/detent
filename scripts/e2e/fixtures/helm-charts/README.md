# demo-api

This Helm chart serves static files from the container root using BusyBox `httpd` on port 8080. The document root has no default index file. A read-only HTTP request to `/etc/hostname` returns the serving Pod’s hostname.
