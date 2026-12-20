# Pinned CLI Adapter Preset

Use this preset to onboard any local CLI tool (`kubectl`, `helm`, `ansible-playbook`, `terraform`, or an internal wrapper binary) with zero platform code changes.

- `connections.example.json`: mounts the host-side `pinned-cli` connection (`shell: false`, explicit `binary` path, `allowedSubcommands`, bounded timeout and output size, and host-injected `envSecrets` redacted from stdout/stderr).
- `service-deploy.yaml`: declares the standard `baseline` (`reads`) -> `apply` (`render` with `carrier: pinned-cli`) -> `verify` (`reconcile`) workflow.

Copy `connections.example.json` into a host-protected path referenced by `DETENT_CONNECTIONS_FILE`, replace `binary` and `envSecrets` with your environment values, and place `service-deploy.yaml` under `hub/adapters/pinned-cli/` in a reviewed hub MR.
