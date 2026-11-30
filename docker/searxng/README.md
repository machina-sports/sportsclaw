# SearXNG for SportsClaw web search

The engine's `web_search` tool tries a chain of open-source backends:

1. **SearXNG** at `SPORTSCLAW_SEARXNG_URL`: self-hosted metasearch over Google, Bing, Yahoo, Qwant, Mojeek and Startpage (see `k8s/settings.yml`).
2. **DuckDuckGo's HTML endpoint**: the fallback when SearXNG is unset, down or empty.

Wikipedia search runs alongside both and its hits are merged in.

`web_fetch` reads pages locally. If `SPORTSCLAW_READER_URL` is set, it uses a self-hosted Jina Reader instead.

SearXNG must stay **internal only**. Open instances get abused, and the upstream engines then rate-limit or block them.

## Kubernetes (sportsclaw namespace)

The relay runs the engine as a child process that inherits the relay pod's environment. So the only engine-side change is one variable in the relay overlay.

1. Create the secret file:

   ```bash
   cp docker/searxng/k8s/secrets.env.example docker/searxng/k8s/secrets.env
   ```

   Then set `SEARXNG_SECRET` in it, e.g. to the output of `openssl rand -hex 32`. The file is gitignored.
2. Apply SearXNG:

   ```bash
   kubectl apply -k docker/searxng/k8s
   ```

   This creates a Deployment, a ClusterIP Service `searxng` on port 80, and a NetworkPolicy that admits only `app: sportsclaw-relay` pods.
3. In the relay overlay's `config.env`, set `SPORTSCLAW_SEARXNG_URL=http://searxng.sportsclaw.svc`.
4. Re-apply the relay overlay.
5. Check it from a relay pod:

   ```bash
   kubectl -n sportsclaw exec deploy/<relay> -- curl -s 'http://searxng.sportsclaw.svc/search?q=test&format=json'
   ```

To turn web tools off for a deployment, set `SPORTSCLAW_WEB_SEARCH=off`.

## Local (development)

```bash
SEARXNG_SECRET=$(openssl rand -hex 32) docker compose -f docker/searxng/docker-compose.yml up -d
```

```bash
export SPORTSCLAW_SEARXNG_URL=http://127.0.0.1:8888
```

## Image

The image is `searxng/searxng`, pinned by tag and digest in both `k8s/deployment.yaml` and `docker-compose.yml`. Bump both together.
