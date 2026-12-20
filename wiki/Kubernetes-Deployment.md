The Helm chart in `src/control-server/helm/aiws-control` runs the control service in a Kubernetes cluster, and every task turn as a Job of its own (see [Kubernetes workers](Configuration#kubernetes-workers) for how a Job works). One chart serves two ways of running it: **one controller for many teams**, or **one release per team**.

## What the chart creates

| Object | Where | Purpose |
|---|---|---|
| Deployment (1 replica, `Recreate`) | release namespace | The service. Never two at once, also not during an upgrade: one service owns the data and the runs |
| PersistentVolumeClaim `<release>-data` | release namespace | The data directory `/data`: database, settings, logs, cloned repositories and task worktrees. Kept when the release is uninstalled (`persistence.keepOnUninstall`) |
| Service `<release>` (port 4317) | release namespace | The UI (unless `ui.mode` says otherwise), the API, and the address workers call (`AIWS_CONTROL_AGENT_URL`) |
| Deployment and Service `<release>-ui` (port 4318, only with `ui.mode: separate`) | release namespace | The UI on its own, which forwards the API to the service, see [Separate UI](#separate-ui) |
| Ingress (optional) | release namespace | The UI and the API at `ingress.host`, over TLS, see [Expose the UI](#expose-the-ui) |
| ServiceAccount, Role and RoleBinding | Role and RoleBinding in the runs namespace | The service's only Kubernetes rights: the Role in [Kubernetes workers](Configuration#kubernetes-workers). No ClusterRole, no rights in its own namespace |
| Namespace `<release namespace>-runs` | cluster | The runs namespace (`runs.namespace`, `runs.createNamespace`), with Pod Security Admission `restricted` enforced |
| Secrets | see [Secrets](#secrets) | The operator token, the service's credentials, the provider keys |
| NetworkPolicies | both namespaces | Workers reach only this release's service inside the cluster, see [Network](#network) |
| ResourceQuota (optional) | runs namespace | A ceiling for everything the runs use together (`runs.resourceQuota`) |

The service runs as user 1000 with a read-only root file system, all capabilities dropped, no privilege escalation and the `RuntimeDefault` seccomp profile; `/tmp` and its home folder are `emptyDir` volumes. Only its pod mounts the service account token. Worker pods get no token at all.

The images default to the [published images](Docker-Deployment#published-images) with the chart's `appVersion` as their tag: `ghcr.io/demirmusa/aiws-control` and `ghcr.io/demirmusa/aiws-control-worker`. These are not published automatically for now, so the defaults may not pull; build the images and load them into the cluster as in the [quick start](#quick-start-on-minikube), or push them to your own registry. `image.repository`, `image.tag` and `worker.image` change them. `worker.image` becomes the global worker image (`AIWS_CONTROL_DOCKER_IMAGE`) at every start; projects can still name their own ([Worker image and resources](Configuration#worker-image-and-resources)). A private worker image needs an `imagePullSecret` on the runs namespace's `default` ServiceAccount, which worker pods use.

## Quick start on minikube

You need minikube, Helm 3.14 or newer (Helm 4 works), Docker and a GitHub token that can read and write the repository (`gh auth token`). minikube's default network plugin may not enforce NetworkPolicies; start it with one that does if you want to see them work.

1. Start a cluster and build the images from the repository root (or skip the build and the image settings below to pull the published images, once they have been published and made public):

   ```bash
   minikube start -p aiws --cni=calico
   docker build --target server -t aiws-control:local -f src/control-server/docker/Dockerfile.control .
   docker build --target worker -t aiws-control-worker:local -f src/control-server/docker/Dockerfile.control .
   minikube -p aiws image load aiws-control:local
   minikube -p aiws image load aiws-control-worker:local
   # Only for ui.mode=separate:
   docker build --target ui -t aiws-control-ui:local -f src/control-server/docker/Dockerfile.control .
   minikube -p aiws image load aiws-control-ui:local
   ```

2. Put the code host token in a Secret of the release namespace. Reading it from standard input keeps it out of your shell history:

   ```bash
   kubectl --context aiws create namespace aiws
   gh auth token | kubectl --context aiws -n aiws create secret generic aiws-control-env --from-file=AIWS_GITHUB_TOKEN=/dev/stdin
   ```

3. Install the chart:

   ```bash
   helm --kube-context aiws install aiws-control src/control-server/helm/aiws-control -n aiws \
     --set image.repository=aiws-control --set image.tag=local --set image.pullPolicy=Never \
     --set worker.image=aiws-control-worker:local \
     --set controlSecrets.existingSecrets='{aiws-control-env}' --wait
   ```

4. Give the workers a provider key, in the runs namespace the chart created:

   ```bash
   kubectl --context aiws -n aiws-runs create secret generic aiws-provider-keys --from-literal=ANTHROPIC_API_KEY=...
   ```

5. Open the UI. The operator token is in the Secret `aiws-control-control-token`. The local port 14317 keeps clear of
   an AI Agent Workspace running on this computer, which uses 4317:

   ```bash
   kubectl --context aiws -n aiws port-forward svc/aiws-control 14317:4317
   kubectl --context aiws -n aiws get secret aiws-control-control-token -o jsonpath='{.data.token}' | base64 -d
   ```

   Open `http://127.0.0.1:14317/` and sign in with the token. To use the desktop app instead of a browser, see [Connect the desktop app](#connect-the-desktop-app).

6. Connect a repository. The service clones it into its volume with the token from step 2:

   ```bash
   kubectl --context aiws -n aiws exec deploy/aiws-control -- aiws control plugins enable aiws.github
   kubectl --context aiws -n aiws exec deploy/aiws-control -- aiws control projects create "My app" --clone https://github.com/<owner>/<repo>.git
   ```

   The CLI inside the pod reaches the service on `127.0.0.1` with the operator token from its environment.

7. From issue to pull request: open an issue in the repository, then in the project's settings use **GitHub → Download all issues** (or [connect a board](GitHub-Integration)). Move the new task to **Ready**. Its turn runs as a Job:

   ```bash
   kubectl --context aiws -n aiws-runs get jobs,pods --watch
   ```

   The pod downloads the task branch from the service, runs the agent, and uploads the result. The service pushes the branch and opens the pull request (it says `Closes #<issue>`), then deletes the Job and its token Secret, so `get jobs` is empty again.

   The service lists the same workers itself, with the reason a pod waits and its recent events: on the **Workers** page of the UI (see [Workers screen](#workers-screen)), or with `kubectl --context aiws -n aiws exec deploy/aiws-control -- aiws control workers` (system administrators; one run: `aiws control runs worker <run id>`). See [Workers](HTTP-API#workers).

8. Clean up:

   ```bash
   helm --kube-context aiws uninstall aiws-control -n aiws
   kubectl --context aiws delete namespace aiws   # also the data volume, which uninstall keeps
   minikube stop -p aiws
   ```

   Uninstalling deletes the runs namespace with everything in it, including the provider key Secret.

## Workers screen

While a worker streams its log, the controller opens one [pod watch](https://kubernetes.io/docs/reference/using-api/api-concepts/#efficient-detection-of-changes)
for that Job from the pod list's resource version. A watch lasts at most 45 seconds on the API server.
The next check reads a fresh list after an event, timeout or log disconnect. The controller continues
polling during startup and final log collection, and when the Role permits listing but refuses watches.
Stopping or detaching the worker cancels the watch.

The service shows the Jobs and pods of the runs namespace itself: to system administrators on the **Workers** page of the UI, and to everyone who can view a project in the **Worker** line of its active run's summary. Both are described in [Board and Tasks](Board-and-Tasks#workers), the API in [Workers](HTTP-API#workers). The pods' events need the `events` rule in the runs Role; without it the Workers page shows a warning instead (see [Upgrade](#upgrade)).

## Connect the desktop app

The desktop app on your computer can show the service in the cluster; agents keep running as Jobs in the cluster. The app loads the UI from the address it connects to, so it needs a UI: with `ui.mode: separate` connect it to the UI (`svc/<release>-ui`, port 4318, or the Ingress), and with `ui.mode: none` it cannot connect (**Test connection** says the service runs without its UI). Add a connection in **Settings → General → Connections** as [Installation](Installation#connect-the-desktop-app-to-another-service) describes; that section also has the rules the app enforces and how `AIWS_CONTROL_URL` takes precedence. The token is your [personal API token](Security#api-tokens) when sign-in is on, otherwise the operator token from the `aiws-control-control-token` Secret. The address:

- **Port-forward** (minikube, or any cluster without an Ingress): `http://127.0.0.1:14317`, while the command below runs. Plain http is fine here: the traffic stays on this computer and the `kubectl` tunnel.

  ```bash
  kubectl --context aiws -n aiws port-forward svc/aiws-control 14317:4317
  # ui.mode: separate: the UI's Service instead
  kubectl --context aiws -n aiws port-forward svc/aiws-control-ui 14318:4318
  ```

- **Ingress with TLS:** `https://<ingress.host>`. A self-signed certificate, as in the [minikube recipe](#on-minikube), can be trusted by its fingerprint when you test the connection.

## One controller for many teams

`mode: single-controller` (the default). One release serves every team; teams, roles and sign-in live inside AI Agent Workspace ([Users, teams and roles](Security#users-teams-and-roles)). All teams' Jobs share one runs namespace; a worker accepts no connections, so workers of different tasks cannot reach each other. `examples/single-controller.yaml` shows a production setup with OIDC sign-in, an Ingress with TLS and a quota:

```bash
helm install aiws-control src/control-server/helm/aiws-control -n aiws --create-namespace \
  -f src/control-server/helm/aiws-control/examples/single-controller.yaml
```

Choose this mode when one group of administrators runs the service for everyone and teams may share repositories.

## Per-team mode

`mode: per-team` with `team: <name>` (a DNS label). Each team gets its own release in its own namespace: its own service, data volume, runs namespace (`<namespace>-runs`), service account, provider keys, network policies and quota. Every object is labelled `aiws/team: <name>`. Nothing is shared: one team's service has no rights in another team's runs namespace, and its workers can reach only their own service.

```bash
helm install aiws-payments src/control-server/helm/aiws-control -n aiws-payments --create-namespace \
  -f src/control-server/helm/aiws-control/examples/per-team.yaml --set team=payments --set ingress.host=payments.aiws.example.com
helm install aiws-search src/control-server/helm/aiws-control -n aiws-search --create-namespace \
  -f src/control-server/helm/aiws-control/examples/per-team.yaml --set team=search --set ingress.host=search.aiws.example.com
```

Choose this mode when teams must be separated at the cluster level (own credentials, quota and administrators). Every team's controller may see the whole organization; each works only on the repositories it claimed, see [Several controllers](#several-controllers): per-team mode turns repository claims on (`controllerClaims`). Set `controllerId` per team (for example `--set controllerId=prod-payments`) so GitHub shows which team owns a repository.

The chart refuses a runs namespace equal to the release namespace, so two releases cannot share one by accident; Helm also refuses to create a runs namespace another release owns.

## Several controllers

With repository claims on, two controllers never work on the same repository. Per-team mode turns them on
(`AIWS_CONTROLLER_CLAIMS=on`); single-controller mode leaves them to the service setting, off unless a system
administrator turns them on, and `controllerClaims: on` or `off` sets them in either mode. The code host credential then
needs write access to repository variables (GitHub: **Variables** read and write). When a project connects, its controller records
its id (`controllerId`, or one generated at first start and kept on the data volume) on the repository through the code
host plugin; for GitHub that is the repository variable `AIWS_CONTROLLER`, created atomically, so when two controllers
connect the same repository at once exactly one wins. A controller ignores repositories another controller claimed: it
does not poll or sync them, ignores their webhook deliveries and starts no run for them. A system administrator can
take a repository over, and disconnecting releases it. Details, permissions and limits:
[Several control centers](GitHub-Integration#several-control-centers).

All controllers can share one GitHub App: put the same App ID and private key in each team's
`controlSecrets.existingSecrets`. A GitHub App has a single webhook URL, so with several controllers either poll (the
default) or give each team an organization webhook on its own path, as below.

## Expose the UI

Without an Ingress the UI is reached with `kubectl port-forward` only. `ingress.enabled` publishes the whole UI and API
at `ingress.host` through your ingress controller:

- **TLS is required.** The chart refuses an Ingress without `ingress.tls.secretName`, because the operator token and
  the session cookies would cross the network in plain text. `ingress.allowInsecure: true` lifts this for a local test
  cluster such as minikube, or when TLS ends before the Ingress (a cloud load balancer that holds the certificate); in
  that case also set `env.AIWS_CONTROL_PUBLIC_URL` to the https address.
- **The public address comes from the Ingress.** The chart sets `AIWS_CONTROL_PUBLIC_URL` to `https://<ingress.host>`
  (`http://` with `allowInsecure` and no TLS Secret) unless `env` sets it. [Sign-in](Configuration#sign-in) builds its
  redirect addresses from it and makes the cookies `Secure` under https. The webhook Ingress never changes it.
- **Who may sign in.** Beyond a test cluster, turn on sign-in with OpenID Connect or GitHub: `AIWS_AUTH_*` in `env`,
  their secrets in `controlSecrets` (`examples/single-controller.yaml`; the redirect URI to register is
  `<public URL>/auth/callback/oidc` or `/auth/callback/github`). People then connect the CLI and the desktop app with a
  [personal API token](Security#api-tokens). Without sign-in, the operator token is the only credential and anyone who
  reaches the host can try it; keep that to a local test cluster. The install notes warn in both cases.
- **The network policy.** `networkPolicy.controlIngressFrom` empty lets every pod reach the service port, the ingress
  controller included. Set it to the ingress controller's namespace to let only it in; when it is set, it must include
  that controller, or the Ingress cannot reach the UI.
- **Tell the service its proxy.** Every request through the Ingress comes from the ingress controller's address, so
  without `trustedProxies` all clients share one wrong-token counter ([Exposing the service](Security#exposing-the-service)).
  Set `trustedProxies` to the pod address range of the ingress controller (`kubectl get pods -n ingress-nginx -o wide`
  shows its address); the chart passes it as `AIWS_CONTROL_TRUSTED_PROXIES`. A pod at a listed address may name any
  client, so list the narrowest range that holds the controller. When that range also holds the workers, or
  `controlIngressFrom` is empty and so holds every pod, those pods can avoid the limit by naming other clients, one more
  reason to keep every token long and random.
  The chart has no default because it cannot know the controller's addresses; the install notes warn while the Ingress
  is on and `trustedProxies` is empty. With the [separate UI](#separate-ui) the UI pods read the same value, and the
  service believes them through the proxy secret.
- **Server-sent events.** Turn off response buffering and allow long reads (see [Network](#network)).

### On minikube

On top of the [quick start](#quick-start-on-minikube), with a self-signed certificate:

1. Turn on the ingress addon (ingress-nginx, in the namespace `ingress-nginx`) and make a certificate for a local host
   name:

   ```bash
   minikube -p aiws addons enable ingress
   openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=aiws.local" -addext "subjectAltName=DNS:aiws.local" \
     -keyout aiws-local.key -out aiws-local.crt
   kubectl --context aiws -n aiws create secret tls aiws-tls --cert=aiws-local.crt --key=aiws-local.key
   ```

2. Save these values as `expose-minikube.yaml` and upgrade the release with them:

   ```yaml
   ingress:
     enabled: true
     className: nginx
     host: aiws.local
     annotations:
       nginx.ingress.kubernetes.io/proxy-buffering: "off"
       nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
     tls:
       secretName: aiws-tls
   networkPolicy:
     controlIngressFrom:
       - namespaceSelector:
           matchLabels:
             kubernetes.io/metadata.name: ingress-nginx
   trustedProxies: [10.244.0.0/16]
   ```

   `10.244.0.0/16` is minikube's pod range, which holds the ingress-nginx controller
   (`kubectl --context aiws -n ingress-nginx get pods -o wide` shows its address in it). It holds the workers too, which
   is acceptable on a test cluster (see [Tell the service its proxy](#expose-the-ui)).

   ```bash
   helm --kube-context aiws upgrade aiws-control src/control-server/helm/aiws-control -n aiws \
     --reset-then-reuse-values -f expose-minikube.yaml --wait
   ```

3. Point the host name at the cluster. With minikube's VM drivers that is its address:
   `echo "$(minikube -p aiws ip) aiws.local" | sudo tee -a /etc/hosts`. With the Docker driver on Windows or macOS that
   address is not reachable from the host: keep `minikube -p aiws tunnel` running and map `aiws.local` to `127.0.0.1`
   (on Windows in `C:\Windows\System32\drivers\etc\hosts`, as administrator).

4. Open `https://aiws.local/`. The browser warns about the self-signed certificate: accept it for this test, or trust
   `aiws-local.crt`. Sign in with the operator token (step 5 of the quick start), or set up sign-in as above. In
   the desktop app, add a connection to `https://aiws.local` ([Connect the desktop app](#connect-the-desktop-app)):
   **Test connection** shows the certificate, and **Trust this certificate** pins it. The pin is for the host
   `aiws.local` on every port, see the self-signed certificate rule in
   [Installation](Installation#connect-the-desktop-app-to-another-service).

Plain HTTP instead of step 1's certificate: leave out `tls` and add `allowInsecure: true` under `ingress`; the UI is
then at `http://aiws.local/` and the token crosses the network unencrypted, so do this only on your own machine.

## Separate UI

By default the service serves the UI itself. `ui.mode` chooses otherwise:

| `ui.mode` | What runs |
|---|---|
| `combined` (default) | One pod: the service with its API and UI. |
| `separate` | The service without its UI (`AIWS_CONTROL_UI=off`), and the UI in a Deployment of its own, `<release>-ui`, that runs `aiws control ui`. |
| `none` | The service alone, without any UI: only its API, for the CLI, webhooks and automation. The desktop app shows the service's UI, so it needs `combined` or `separate`. |

In `separate` mode the UI pods serve the UI's files and forward the API, the sign-in pages (`/auth/`), plugin files
(`/plugins/`) and the voice WebSocket to the service's cluster address. The browser sees one origin, so the operator
token, API tokens, session cookies, the CSRF token and the event stream work exactly as with the combined service, and
no CORS is needed. The UI keeps no state and opens no data volume: scale it with `ui.replicas`, restart it or switch it
off (`ui.mode: none`) while the service and its runs go on. When the service is away, the UI still loads and its API
calls answer 502 with the service's address until the service is back. The UI gives up on a new connection to the
service after 5 seconds, so a service without pods (whose Service drops the connection attempt) answers 502 promptly;
open connections, such as the event stream and the voice WebSocket, are not timed.

- **The Ingress points at the UI.** With `ingress.enabled` the UI Ingress sends everything to `<release>-ui`; the
  webhook Ingress stays on the service. `AIWS_CONTROL_PUBLIC_URL` is still the Ingress's address.
- **Clients are counted one by one.** The service believes the client a UI pod names in `X-Forwarded-For` only when
  the request carries the shared proxy secret (`AIWS_CONTROL_PROXY_SECRET`), whatever address the pod has. The chart
  generates it into `<release>-ui-proxy` at install and keeps it across upgrades, or reads it from
  `ui.proxySecret.existingSecret` (key `secret`, at least 32 characters). The UI pods resolve their own clients with
  `trustedProxies`, the ingress controller's range, so set it as in [Expose the UI](#expose-the-ui); without it every
  browser counts as the ingress controller.
- **Images.** The UI pods run the UI image, `<image.repository>-ui` with the service's tag
  (`ghcr.io/demirmusa/aiws-control-ui`): the static native `aiws` binary and the UI's files, nothing else. They run
  `/app/native/bin/aiws control ui`; the service's image holds the binary at the same path, so `ui.image.repository`
  and `ui.image.tag` may name it or another image. They mount no service account token and run as user 1000 with a
  read-only root file system and no writable folder. The native server stays at about 6.5 to 10 MB resident, so the
  defaults request 16Mi and limit the pods to 64Mi.
  Upgrading from chart 0.2.x: the UI pods no longer run the service's image. If `image.repository` names a mirror or
  your own build, push the UI image next to it as `<image.repository>-ui`, or set `ui.image.repository`.
- **Network.** The service's NetworkPolicy lets the UI pods in; the UI's own policy opens only its port 4318, to
  `networkPolicy.controlIngressFrom` (anyone when it is empty).

Without an Ingress, reach the UI with `kubectl -n <namespace> port-forward svc/<release>-ui 14318:4318` and open
`http://127.0.0.1:14318/`. On minikube, add `--set ui.mode=separate` to the install of the
[quick start](#quick-start-on-minikube), with the images loaded as there.

## Webhook endpoint

The [webhook](GitHub-Integration#webhooks) endpoint (`POST /api/code-hosts/github/webhook`) must be reachable from
GitHub while the rest of the API can stay internal. `webhook.ingress` adds a separate Ingress `<release>-webhook` that
routes exactly this one path (`pathType: Exact`) to the service and nothing else, so it can sit on a public ingress
controller while `ingress` stays on an internal one. The chart mounts the webhook secret as a file and points the
plugin at it; the secret never becomes an environment variable.

```yaml
webhook:
  secret:
    existingSecret: aiws-webhook      # kubectl -n aiws create secret generic aiws-webhook --from-literal=secret=$(openssl rand -hex 32)
  ingress:
    enabled: true
    className: nginx-public
    host: hooks.aiws.example.com
    tls:
      secretName: hooks-tls
networkPolicy:
  controlIngressFrom:                 # the internal ingress controller
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ingress-nginx } }
  webhookIngressFrom:                 # the public one, allowed to the service port too
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ingress-nginx-public } }
env:
  AIWS_CONTROL_PUBLIC_URL: https://hooks.aiws.example.com
```

The secret is mounted read-only at `/run/secrets/aiws-webhook/secret` and `AIWS_GITHUB_WEBHOOK_SECRET_FILE` names that
file (`webhook.secretFileEnv` and `webhook.codeHost` change it for another code host plugin). Then turn webhooks on in
the service (`aiws control settings set --change-detection webhook`) and add the webhook on GitHub with the URL
`https://hooks.aiws.example.com/api/code-hosts/github/webhook` and the same secret.

`AIWS_CONTROL_PUBLIC_URL` in this example only makes settings show the full webhook address. When the UI has its own
Ingress, leave it out: the chart then sets it to the UI's address, which sign-in needs, and the address GitHub gets is
still the one on the webhook host.

**Per team.** Each team's release has its own secret and its own path. Teams can share one public host: give each a
path such as `/payments/github/webhook` in `webhook.ingress.path` and let the ingress controller rewrite it to the
service's path (`examples/per-team.yaml` does this for ingress-nginx with
`nginx.ingress.kubernetes.io/rewrite-target`). Each team adds an organization webhook with its URL and secret; every
team's controller then receives the organization's deliveries and acts only on the repositories it claimed.

## Values

The full list with comments is `values.yaml`; `values.schema.json` rejects unknown keys and wrong types. The most used:

| Value | Default | Meaning |
|---|---|---|
| `mode`, `team` | `single-controller`, empty | Deployment mode; `team` is required in `per-team` |
| `controllerId` | empty (generated) | This controller's id in repository claims (`AIWS_CONTROLLER_ID`), see [Several controllers](#several-controllers) |
| `controllerClaims` | empty | Repository claims (`AIWS_CONTROLLER_CLAIMS`): `on`, `off`, or empty for the mode's default (on in per-team mode; in single-controller mode the service setting, off by default) |
| `image.repository`, `image.tag`, `worker.image` | published images, chart `appVersion` | Service and default worker images |
| `worker.jobTtlSeconds` | `600` | How long a finished Job the service could not delete stays |
| `runs.namespace`, `runs.createNamespace`, `runs.podSecurity` | `<namespace>-runs`, `true`, `restricted` | The runs namespace |
| `runs.resourceQuota.enabled`, `.hard` | `false`, 10 pods, 4 CPU / 8Gi requested, 16 CPU / 32Gi limits, 20 Jobs | Quota for the runs namespace. Each worker requests 250m CPU and 512Mi and is limited to 2 CPUs and 4Gi unless the project says otherwise, so the defaults allow about four runs at full limits |
| `providerKeys.secretName`, `.values` | `aiws-provider-keys`, empty | Provider key Secret in the runs namespace |
| `controlSecrets.existingSecrets`, `.values` | empty | The service's credentials, see [Secrets](#secrets) |
| `controlToken.existingSecret` | empty (generated) | Secret with the key `token` for `AIWS_CONTROL_TOKEN` |
| `env` | `NODE_OPTIONS=--max-old-space-size=768 --max-semi-space-size=4` | Other service settings that are not secret, such as `AIWS_CONTROL_PUBLIC_URL`, `AIWS_AUTH_ALLOWED`, `AIWS_AUTH_OIDC_ISSUER`, `AIWS_AUTH_OIDC_CLIENT_ID`, `AIWS_AUTH_CODE_HOST`, `AIWS_GIT_USER_NAME` ([Configuration](Configuration)) |
| `persistence.size`, `.storageClass`, `.existingClaim`, `.keepOnUninstall` | `20Gi`, cluster default, empty, `true` | The data volume |
| `ui.mode` | `combined` | Where the UI runs: in the service, in its own Deployment (`separate`) or nowhere (`none`), see [Separate UI](#separate-ui) |
| `ui.replicas`, `ui.image.repository`, `ui.image.tag`, `ui.service.type`, `ui.service.port`, `ui.resources`, `ui.podAnnotations` | 1, `<image.repository>-ui` with the service's tag, `ClusterIP`, 4318, 25m / 16Mi requested, 1 CPU / 64Mi limits | The separate UI's pods and Service |
| `ui.proxySecret.existingSecret` | empty (generated) | Secret with the key `secret` for `AIWS_CONTROL_PROXY_SECRET`, shared by the service and the separate UI |
| `ingress.enabled`, `.host`, `.className`, `.annotations`, `.tls.secretName`, `.allowInsecure` | off | The UI at `host`; TLS required unless `allowInsecure`, see [Expose the UI](#expose-the-ui) |
| `trustedProxies` | empty | Addresses or CIDR ranges of the proxies in front of the service, such as the ingress controller's pod range (`AIWS_CONTROL_TRUSTED_PROXIES`), see [Expose the UI](#expose-the-ui) |
| `webhook.secret.existingSecret`, `.key`, `.value` | empty, `secret`, empty | The webhook secret, mounted as a file, see [Webhook endpoint](#webhook-endpoint) |
| `webhook.ingress.enabled`, `.host`, `.path`, `.className`, `.annotations`, `.tls.secretName` | off | An Ingress for the webhook path only |
| `networkPolicy.enabled`, `.controlIngressFrom`, `.webhookIngressFrom`, `.dns`, `.workerEgress` | on, anyone, none, `kube-dns`, public IPv4 | See [Network](#network) |
| `resources` | 100m / 192Mi requested, 2 CPU / 1536Mi limits | The service's own resources |

The chart sets the execution mode (`kubernetes`), the runs namespace, the provider Secret name, the agent URL, the data directory, the port, the token itself, `AIWS_CONTROLLER_ID`, `AIWS_CONTROLLER_CLAIMS`, `AIWS_CONTROL_TRUSTED_PROXIES`, `AIWS_CONTROL_UI`, `AIWS_CONTROL_PROXY_SECRET` and the webhook secret file; `env` cannot override them. `AIWS_CONTROL_PUBLIC_URL` comes from the UI Ingress unless `env` sets it.

## Secrets

Credentials never go into `values.yaml` defaults, a ConfigMap or the `env` value: the chart refuses `env` names that look like secrets (`TOKEN`, `SECRET`, `PASSWORD`, `PRIVATE_KEY`, `API_KEY`).

- **Code host and sign-in credentials** (for GitHub `AIWS_GITHUB_TOKEN`, `AIWS_GITHUB_APP_ID`, `AIWS_GITHUB_APP_PRIVATE_KEY`, `AIWS_GITHUB_APP_INSTALLATIONS`; for sign-in `AIWS_AUTH_OIDC_CLIENT_SECRET`, `AIWS_GITHUB_OAUTH_CLIENT_SECRET`, `AIWS_AUTH_BREAK_GLASS_TOKEN`) go in Secrets of the release namespace listed in `controlSecrets.existingSecrets`. Every key becomes an environment variable of the service, so any code host plugin's variables work without a chart change.
- **Provider keys** (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ... as listed in [Kubernetes workers](Configuration#kubernetes-workers)) go in the Secret `providerKeys.secretName` of the runs namespace. Worker pods read them; the service never does.
- **The operator token** is generated at install into `<release>-control-token` and kept across upgrades, or taken from `controlToken.existingSecret`.
- **The proxy secret** of the [separate UI](#separate-ui) is generated into `<release>-ui-proxy` the same way, or taken from `ui.proxySecret.existingSecret`. It lets a UI pod name the browser's address to the service; it grants no access to the API.

For production, create these Secrets yourself (or with an external secret operator) and only name them. For a quick start, `controlSecrets.values` and `providerKeys.values` make the chart create them; pass them from a values file you keep out of Git, or on standard input (`helm install ... -f -`), never in a committed file. Helm stores them in its release Secret.

The chart does not restart the service when a Secret you manage changes: run `kubectl -n <namespace> rollout restart deploy/<release>` (and `deploy/<release>-ui` for the proxy secret).

## Network

With `networkPolicy.enabled` (the default) the chart adds two NetworkPolicies, and a third with the [separate UI](#separate-ui):

- **Workers** (every pod in the runs namespace): no incoming connections. Outgoing only to this release's service pods on port 4317, to the cluster DNS (`networkPolicy.dns`) on port 53, and to addresses outside the cluster (`networkPolicy.workerEgress`: all IPv4 except the private `10/8`, `172.16/12` and `192.168/16`, the link-local `169.254/16`, which includes cloud metadata services, and the shared `100.64/10` ranges). Workers therefore cannot reach the Kubernetes API, other teams' services, databases or anything else inside the cluster, but they can reach provider APIs and package registries. If your cluster's pod or service addresses are public, add them to the `except` list; for a dual-stack or IPv6 cluster add the public IPv6 range you allow.
- **The service**: only port 4317 is open, to the workers and to `networkPolicy.controlIngressFrom` (anyone when it is empty). Set it to your ingress controller's namespace to close the service to the rest of the cluster; with the [UI Ingress](#expose-the-ui) on it must include that controller; `networkPolicy.webhookIngressFrom` adds the controller of the [webhook Ingress](#webhook-endpoint) when it is another one. The service's own outgoing traffic (Kubernetes API, code host, sign-in provider) is not restricted. With `ui.mode: separate` the UI pods may reach port 4317 too.
- **The separate UI**: only port 4318 is open, to `networkPolicy.controlIngressFrom` (anyone when it is empty). Workers cannot reach it: their own policy lets them reach only the service.

NetworkPolicies take effect only with a network plugin that enforces them (Calico, Cilium and others).

The UI keeps a server-sent events stream open. Behind an Ingress, turn off response buffering and allow long reads; the examples do this for ingress-nginx (`proxy-buffering: "off"`, `proxy-read-timeout: "3600"`).

## Controller memory

The controller requests 100m CPU and 192 MiB. Its 1536 MiB limit leaves room above the 768 MiB V8 old-space
budget for SQLite, Git, buffers and archive work. Each semi-space is capped at 4 MiB. The native UI requests
25m CPU and 16 MiB with a 64 MiB limit. Worker budgets depend on the provider and repository build.

These defaults were checked in isolated Linux/amd64 containers with two CPUs, Node 22, one live task
and 100 or 20,000 synthetic tasks, runs, questions, messages and events each. A five-second idle sample
after warmup on the final images used 5.33m CPU and 112.4 MiB RSS at 100 rows per collection, and
6.48m CPU and 114.2 MiB RSS at 20,000. At the larger size the in-process HTTP client and server peaked at
322.2 MiB for a 29.7 MB full state response. Docker reported 1.39 MiB for the separate UI at idle and
1.78 MiB after serving a page, JavaScript, CSS, terminal library and editor loader. These figures
describe the test workloads. Size for concurrent exports, long replays, local builds and real provider loads.
For a larger installation, keep the previous 4 GiB limit during upgrade and monitor peak memory.
The December 2026 comparison used Linux/amd64 builds on the same local Docker 27.3.1 engine.
The table uses `docker image inspect` with `{{.Size}}`, in decimal MB. Layer sharing, extraction
and the image store affect actual disk use. The UI target already contained only the static
files, native executable and distroless base. All four provider CLIs passed offline version checks
in the worker. No provider job or Kubernetes cluster was used for these measurements.

| Image | Baseline `1d894bc` | Revised `5e3e81f` |
|---|---:|---:|
| Control server | 180.47 | 150.16 |
| Worker | 585.50 | 523.72 |
| Separate UI | 10.53 | 10.57 |

Set both `resources.limits.memory` and `env.NODE_OPTIONS` when raising the budget. For example, use
`4Gi` with `--max-old-space-size=2048 --max-semi-space-size=4` so V8 can use more than 768 MiB.

After migration, small installations can try the following values on a copy of the data. Check peak memory under
typical load and concurrent `/api/state?all=1` requests before applying them. The container needs room for SQLite,
buffers and Git in addition to the JavaScript heap.

```yaml
resources:
  limits:
    memory: 1Gi
env:
  NODE_OPTIONS: "--max-old-space-size=512 --max-semi-space-size=4"
```

## Upgrade

```bash
helm upgrade aiws-control src/control-server/helm/aiws-control -n aiws -f my-values.yaml
```

Pass the same values as before (`-f`), or `--reset-then-reuse-values` to keep them while taking the new chart's defaults; plain `--reuse-values` keeps old defaults too. The `Recreate` strategy stops the old service before the new one starts, so the service is away for a moment. Jobs keep working meanwhile: the new service finds every unfinished run's Job by its labels and follows it again ([Kubernetes workers](Configuration#kubernetes-workers)). A worker call in the first minute or two after the restart waits until the kubelet delivers the run's new token.

An upgrade from a chart without the `events` rule in the runs Role adds it; until then the workers list answers without events and with a warning.

Back up the volume first (below). The [one-way v1 upgrade](Configuration#upgrading-to-the-relational-storage)
requires free space on the PVC for `control.db.pre-v2` and the new tables. Check the [controller memory](#controller-memory)
budget before starting. For a large database, time a trial upgrade on a copy. The startup probe allows about five
minutes (60 attempts at five-second intervals) before Kubernetes restarts the container. If the migration takes
longer, increase the probe's `failureThreshold` in the Deployment template before upgrading.
To go back to an older version, restore the backup as well as rolling back the chart.

## Backup and restore

The data volume holds everything: the database, settings, plugins, cloned repositories, task worktrees and the `runs/` folder. Back it up while the service is stopped, so the database is consistent; finish or stop running tasks first, because a worker that finishes while the service is down cannot upload its result.

```bash
kubectl -n aiws scale deploy/aiws-control --replicas=0
kubectl -n aiws apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: aiws-backup
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: backup
      image: ghcr.io/demirmusa/aiws-control:0.2.0
      command: ["sleep", "3600"]
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: data, mountPath: /data }]
  volumes:
    - name: data
      persistentVolumeClaim: { claimName: aiws-control-data }
EOF
kubectl -n aiws wait --for=condition=Ready pod/aiws-backup
kubectl -n aiws exec aiws-backup -- tar -C /data -czf - . > aiws-data.tgz
kubectl -n aiws delete pod aiws-backup
kubectl -n aiws scale deploy/aiws-control --replicas=1
```

To restore, do the same with the service stopped and unpack instead: `kubectl -n aiws exec -i aiws-backup -- tar -C /data --strip-components=1 -xzf - < aiws-data.tgz` (into an empty volume). `--strip-components=1` skips the archive's first entry, the volume's root folder itself (`./`), and unpacks everything below it: the backup pod's user 1000 may not change the mode and time of a root folder another user owns, so without the option `tar` restores every file and still exits with status 2. A storage class with CSI snapshots can take a `VolumeSnapshot` of the claim instead, also with the service stopped.

## Production notes

- Use images with a fixed tag from your own registry, or the published images once they are published; do not use `latest`.
- Put the service behind TLS (Ingress with `ingress.tls.secretName`; the chart refuses an Ingress without it unless `ingress.allowInsecure`) and turn on [sign-in](Configuration#sign-in) with OpenID Connect or GitHub through `env` and `controlSecrets`. The operator token alone is for local test clusters.
- Keep `persistence.keepOnUninstall` on and back up the volume regularly. A `ReadWriteOnce` volume is enough; the service never runs twice.
- Turn on the runs quota and size it to the number of concurrent runs you allow. Kubernetes has no per-pod process limit, so set `podPidsLimit` on the kubelet.
- Set `networkPolicy.controlIngressFrom` to your ingress controller's namespace and `trustedProxies` to its pod range.
- Planning, drafting and the task queue organizer are not available in `kubernetes` execution mode ([Kubernetes workers](Configuration#kubernetes-workers)).

## Checks

`.github/workflows/helm-chart.yml` runs `helm lint --strict` on the defaults and both examples, renders both modes (the single-controller example with the separate UI) and `ui.mode=none` with `helm template` and validates them with kubeconform, then runs `control-server/tests/control-helm-chart.test.ts`. The test compares the rendered manifests with the server's Kubernetes settings, the published image names and the documented Role, and checks the secret, network and per-team isolation rules. Locally:

```bash
helm lint --strict src/control-server/helm/aiws-control
helm template aiws-control src/control-server/helm/aiws-control -n aiws -f src/control-server/helm/aiws-control/examples/per-team.yaml
cd src && npx vitest run control-server/tests/control-helm-chart.test.ts
```

The rendering tests are skipped when `helm` is not on `PATH`.

## Related pages

- [Configuration](Configuration#kubernetes-workers)
- [Docker Deployment](Docker-Deployment)
- [Security](Security#kubernetes)
- [GitHub Integration](GitHub-Integration)
