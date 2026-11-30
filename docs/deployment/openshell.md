# Running with NVIDIA OpenShell

You can run a sportsclaw [operator job](../advanced/operator) inside an
[NVIDIA OpenShell](https://github.com/ai-openshell/openshell) sandbox. OpenShell enforces filesystem,
process and network policy, and keeps real provider credentials out of the agent process: the
sandbox gets an opaque placeholder, and OpenShell's proxy swaps in the real credential only at
endpoints the attached provider profile authorizes.

This integration was tested against **OpenShell 0.1.5 only**. `sportsclaw openshell doctor`
reports 0.1.5 as ok, newer stable 0.1.x as an unqualified warning, and rejects prereleases,
0.0.x and 0.2+. OpenShell is optional — jobs without an `openshell` block make direct model calls
exactly as before. The media recipe [below](#media-stories-in-the-sandbox) was written against
OpenShell 0.1.10 and has not been run yet.

OpenShell moved from `NVIDIA/OpenShell` to `ai-openshell/openshell` in 0.1.10 (the old GitHub URLs
redirect). Install a pinned release with
`curl -LsSf https://raw.githubusercontent.com/ai-openshell/openshell/main/install.sh | OPENSHELL_VERSION=v0.1.10 sh`.

::: warning OpenShell 0.1 changed the model
0.1 removed the managed `inference.local` route and the `openshell inference` commands. Jobs now
call the provider's **native** endpoint with the credential env var injected by an attached
provider. Moving from 0.0.x is a migration (import profiles, recreate sandboxes) — see the
[runbook](https://github.com/machina-sports/sportsclaw/blob/main/openshell/README.md).
:::

## Local gateway and reference-architecture foundation

For a versioned local MicroVM gateway, authenticated access, audit export and the
remaining enterprise controls, use the
[NVIDIA reference-architecture foundation](nvidia-reference-architecture.md).
A working gateway does not by itself qualify sandbox enforcement or the full reference design.

## Check your setup

```bash
sportsclaw openshell doctor          # version gate, gateway registration, providers, image
sportsclaw openshell doctor --json   # machine-readable
sportsclaw openshell doctor --image <registry>/sportsclaw-openshell:<tag>   # image to check (default sportsclaw-openshell:latest)
sportsclaw openshell doctor --remote --image <registry>/sportsclaw-openshell:<tag>   # no local docker/podman checks
sportsclaw openshell setup           # prints the step-by-step recipe; runs nothing
```

`doctor` inspects `--image` with whichever local runtime responds (docker, else podman); the same
image is used by the opt-in `--probe` (which creates and deletes one short-lived sandbox) and named
in remediation hints. `--remote` omits the local runtime and image checks and reports them as
skipped/not checked — it does **not** verify that the gateway can pull the image or that the
runtime enforces policy. The CLI version, gateway registration and provider checks always run.
Live sandbox/runtime behaviour is not qualified by `doctor`.

`setup` is print-only: it renders shell-quoted profile lint/import, provider create and
`sandbox create --provider` commands plus a matching job config, runs no probes, never
provisions or takes credentials, and exits 0. Diagnostics (including `--json`) are `doctor` only.
The printed base policy defaults to the local-only `policy.vault.yaml`; pass
`--policy connected` (write-capable Machina MCP + public market/news egress, printed with a
warning) or `--policy vault-espn` to opt in to more. A hosted provider attachment still authorizes
external inference egress to that provider even on the local-only policy.
`openshell gateway add` only registers an existing gateway; it does not start one.
`openshell profile lint` needs an active gateway. Lint the shipped profiles against your selected
gateway before importing them; static repository checks cannot establish live compatibility.

## The steps

```bash
# 1. Import a provider profile (shipped in the npm package under openshell/providers/)
openshell profile lint -f openshell/providers/nvidia-native.yaml
openshell profile import -f openshell/providers/nvidia-native.yaml

# 2. Create a provider from the NVIDIA_API_KEY in your own shell
openshell provider create --name nvidia-native-prod --type nvidia-native --from-existing

# 3. Launch from an OCI image with the provider attached
openshell sandbox create --name sportsclaw-tv \
  --from <registry>/sportsclaw-openshell:<tag> \
  --provider nvidia-native-prod \
  --policy openshell/policy.vault.yaml \
  --upload ./tv-operator.json:/sandbox/.sportsclaw/operator/tv-operator.json \
  --detach

# 4. Run one operator tick inside the sandbox
openshell sandbox exec sportsclaw-tv -- node /app/dist/index.js operate --job tv-operator --once
```

`--from` takes an image reference the gateway's engine can pull (or a rootfs tar), not a
Dockerfile. OpenShell 0.1.5 refuses `--upload` together with a command after `--`, so the
sandbox is created detached and the job runs with `sandbox exec`. For a long-running job, drop
`--once`; the daemon stays in the foreground of that `sandbox exec`. Don't use
`sportsclaw start operator` for OpenShell jobs — it installs a host service outside any sandbox,
where the job refuses to start.

## Your own model, plus hosted NIMs

`--profile` repeats. The first profile is the agent's own model; each one after it is created and
attached next to it when the sandbox is created, so nothing is attached by hand later. For a model
served on the GPU host (a local NIM on port 8000) that can also call hosted NVIDIA NIMs, with
read-only ESPN data for the Python skills:

```bash
sportsclaw openshell setup --profile nim-local --profile nvidia-native --policy vault-espn
```

The recipe it prints creates both providers and attaches both at creation:

```bash
openshell sandbox create --name sportsclaw-op --from <registry>/sportsclaw-openshell:<tag> \
  --provider nim-local-prod --provider nvidia-native-prod \
  --policy openshell/policy.vault-espn.yaml \
  --upload ./openshell-op.json:/sandbox/.sportsclaw/operator/openshell-op.json \
  --detach
openshell sandbox exec sportsclaw-op -- node /app/dist/index.js operate --job openshell-op
```

The job config uses the first profile (`nim-local`: `http://host.openshell.internal:8000/v1`,
credentialless). `setup` prints the privacy boundary of every attached provider: the hosted one
authorizes inference egress to `integrate.api.nvidia.com`.

## Operator job config

```jsonc
{
  "provider": "openai",
  "model": "nvidia/nemotron-3-super-120b-a12b",
  "openshell": {
    "baseUrl": "https://integrate.api.nvidia.com/v1",  // provider-native URL
    "credentialEnv": "NVIDIA_API_KEY",                 // var declared by the attached profile
    "apiMode": "chat",                                 // or "responses" (OpenAI-style only)
    "timeoutMs": 300000
  }
}
```

Use `"credentialless": true` instead of `credentialEnv` for an unauthenticated local NIM
(`http://host.openshell.internal:8000/v1`, profile `openshell/providers/nim-local.yaml`).
`provider` may be `openai` (including OpenAI-compatible hosts) or `anthropic`, and must be set in
the job. Model roles with `route: "openshell"` take the same fields.

The job refuses to start outside an OpenShell sandbox (OpenShell sets `OPENSHELL_SANDBOX=1` in the
processes it launches) or when the sandbox did not set the credential env var. Copies of either
saved in `~/.sportsclaw/.env` or `config.json` are ignored. It never falls back to other provider
keys or a local Claude Code login, and never changes global provider env vars or the global HTTP
dispatcher. These checks are operational guards, not attestation: the environment
marker proves nothing on its own. Confirm enforcement with `openshell policy get <sandbox> --full`
and a real request from a new sandbox process.

## Changes from 0.1.6 to 0.1.10

From the release notes, not qualified here:

- **0.1.6**: a gateway refuses to start without OIDC, mTLS, operator auth or gateway JWTs
  (`allow_unauthenticated_users = true` is for trusted local use only); upgrade supervisor and sandbox
  runtime together; images without `USER` run as uid/gid 1000 on Docker and Podman.
- **0.1.8**: provider credentials resolve only in the `Authorization` header unless the profile
  declares a placement; re-import edited profiles. A filesystem policy path through a symlink inside a
  writable workspace stops the sandbox from launching.
- **0.1.9**: wildcard endpoints no longer reach private IPs without `allowed_ips`;
  `sandbox create --timeout <s>` (default 300).
- **0.1.10**: repository `ai-openshell/openshell`, images on `quay.io/ai-openshell`;
  `openshell policy lint <file>` checks a policy offline; workloads may set CPU affinity and rlimits;
  network events name the real process behind each connection. Upstream GPU E2E is turned off.

## Media stories in the sandbox

Written against OpenShell 0.1.10, **not run yet**. One sandbox created with `--gpu` runs the engine
and every media job; model servers stay on the host as `host.openshell.internal:<port>`, and hosted
roles use route `openshell` through the attached `nvidia-native` provider.

- `openshell/Dockerfile.media` builds the image from an `npm pack` tarball of the engine and a Python
  requirements file (build args `ENGINE_TGZ`, `REQUIREMENTS`, `SANDBOX_UID`, `SANDBOX_GID`). Weights
  are bind-mounted read-only, not baked in.
- `openshell/policy.media.yaml` has three placeholders to fill (`__WORKSPACE__`, `__EYES_PORT__`,
  `__SPEECH_PORT__`); lint the result with `openshell policy lint`.
- The gateway must allow driver config and bind mounts for the Docker driver, with resource
  admission off, and must be restarted after Docker CDI is set up.
- The workspace is bind-mounted at the same absolute path, so the operator config, sources and
  outputs keep their paths. `sandbox exec` does not pass the image's `ENV`: give jobs their weight
  caches with `sandbox create --env` and `media.jobEnv`.

The full recipe and open questions are in the
[runbook](https://github.com/machina-sports/sportsclaw/blob/main/openshell/README.md#media-stories-in-the-sandbox).

Full runbook, policies (connected TV, private Vault, Vault + ESPN, media) and troubleshooting:
[`openshell/README.md`](https://github.com/machina-sports/sportsclaw/blob/main/openshell/README.md).
