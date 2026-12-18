The Helm chart in `src/control-server/helm/aiws-control` runs the control service in a Kubernetes cluster, and every task turn as a Job of its own (see [Kubernetes workers](Configuration#kubernetes-workers) for how a Job works). One chart serves two ways of running it: **one controller for many teams**, or **one release per team**.

## What the chart creates

| Object | Where | Purpose |
|---|---|---|
| Deployment (1 replica, `Recreate`) | release namespace | The service. Never two at once, also not during an upgrade: one service owns the data and the runs |
| PersistentVolumeClaim `<release>-data` | release namespace | The data directory `/data`: database, settings, logs, cloned repositories and task worktrees. Kept when the release is uninstalled (`persistence.keepOnUninstall`) |
| Service `<release>` (port 4317) | release namespace | The UI, the API, and the address workers call (`AIWS_CONTROL_AGENT_URL`) |
| Ingress (optional) | release namespace | The UI and the API at `ingress.host`, over TLS, see [Expose the UI](#expose-the-ui) |
| ServiceAccount, Role and RoleBinding | Role and RoleBinding in the runs namespace | The service's only Kubernetes rights: the Role in [Kubernetes workers](Configuration#kubernetes-workers). No ClusterRole, no rights in its own namespace |
| Namespace `<release namespace>-runs` | cluster | The runs namespace (`runs.namespace`, `runs.createNamespace`), with Pod Security Admission `restricted` enforced |
| Secrets | see [Secrets](#secrets) | The operator token, the service's credentials, the provider keys |
| NetworkPolicies | both namespaces | Workers reach only this release's service inside the cluster, see [Network](#network) |
| ResourceQuota (optional) | runs namespace | A ceiling for everything the runs use together (`runs.resourceQuota`) |

The service runs as user 1000 with a read-only root file system, all capabilities dropped, no privilege escalation and the `RuntimeDefault` seccomp profile; `/tmp` and its home folder are `emptyDir` volumes. Only its pod mounts the service account token. Worker pods get no token at all.

The images default to the [published images](Docker-Deployment#published-images) with the chart's `appVersion` as their tag: `ghcr.io/demirmusa/aiws-control` and `ghcr.io/demirmusa/aiws-control-worker`. `image.repository`, `image.tag` and `worker.image` change them. `worker.image` becomes the global worker image (`AIWS_CONTROL_DOCKER_IMAGE`) at every start; projects can still name their own ([Worker image and resources](Configuration#worker-image-and-resources)). A private worker image needs an `imagePullSecret` on the runs namespace's `default` ServiceAccount, which worker pods use.

## Quick start on minikube

You need minikube, Helm 3.14 or newer (Helm 4 works), Docker and a GitHub token that can read and write the repository (`gh auth token`). minikube's default network plugin may not enforce NetworkPolicies; start it with one that does if you want to see them work.

1. Start a cluster and build the images from the repository root (or skip the build and the image settings below to pull the published images, once they are public):

   ```bash
   minikube start -p aiws --cni=calico
   docker build --target server -t aiws-control:local -f src/control-server/docker/Dockerfile.control .
   docker build --target worker -t aiws-control-worker:local -f src/control-server/docker/Dockerfile.control .
   minikube -p aiws image load aiws-control:local
   minikube -p aiws image load aiws-control-worker:local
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

In `kubernetes` execution mode the UI shows a **Workers** page below **Dashboard** to system administrators. It reads `GET /api/system/workers` every 3 seconds while it is open and shows, for each Job in the runs namespace, the task and project, the run, the Job and pod, the worker state with the pod phase and reason, the node, the start time, container restarts, the `download` and `agent` containers and the recent events of a pod that is not running cleanly. Jobs that no run follows carry a **Leftover Job** badge and have no delete action; `worker.jobTtlSeconds` removes them. A warning above the list names what the service could not read, such as events without the `events` rule in the runs Role (see [Upgrade](#upgrade)). When the service answers that its execution mode has no workers, the entry goes away.

Project members see the worker of an active run in the task's **Information** tab: a **Worker** line in the run summary with the pod, its state and phase and the last event (`GET /api/runs/:run/worker`). They get one generic sentence when part of it could not be read; the details stay on the Workers page and in the service log. See [Board and Tasks](Board-and-Tasks#workers).

## Connect the desktop app

The desktop app on your computer can show the service in the cluster; agents keep running as Jobs in the cluster. Add it in **Settings → General → Connections** (or the tray menu's **Connection** submenu to switch); the details and the rules are in [Installation](Installation#connect-the-desktop-app-to-another-service).

- **Port-forward** (minikube, or any cluster without an Ingress). Forward a free local port, then add a connection to `http://127.0.0.1:14317`. Plain http is fine here: the traffic stays on this computer and the `kubectl` tunnel.

  ```bash
  kubectl --context aiws -n aiws port-forward svc/aiws-control 14317:4317
  ```

  The token is the operator token from the `aiws-control-control-token` Secret (single-user), or your personal API token (multi-user sign-in). The connection works while the port-forward runs.
- **Ingress with TLS.** Add a connection to `https://<ingress.host>` with your personal API token. Sign-in with OIDC or a code host cannot run inside the app window: sign in once in a browser, create the token in the account menu (**API tokens**) and enter it in the connection. If the Ingress uses a self-signed certificate (a minikube test), **Test connection** offers to trust that certificate by its fingerprint.

`AIWS_CONTROL_URL` and `AIWS_CONTROL_TOKEN` set before the app starts still work and take precedence over the saved connections.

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
  without `trustedProxies` the [wrong-token limits](Security#exposing-the-service) count all clients as one: one
  client's wrong tokens refuse everyone, the break-glass token included, for up to fifteen minutes. Set `trustedProxies`
  to the pod address range of the ingress controller (`kubectl get pods -n ingress-nginx -o wide` shows its address);
  the chart passes it as `AIWS_CONTROL_TRUSTED_PROXIES`, and the service then counts each client by the address the
  controller adds to `X-Forwarded-For`. A pod at a listed address may name any client, so list the narrowest range
  that holds the controller. When that range also holds the workers, or `controlIngressFrom` is empty and so holds every
  pod, those pods can avoid the limit by naming other clients, one more reason to keep every token long and random.
  The chart has no default because it cannot know the controller's addresses; the install notes warn while the Ingress
  is on and `trustedProxies` is empty.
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
   `aiws-local.crt`. Sign in with the operator token (step 5 of the quick start), or set up sign-in as above. The
   desktop app does not accept a self-signed certificate; connect it through `kubectl port-forward` instead.

Plain HTTP instead of step 1's certificate: leave out `tls` and add `allowInsecure: true` under `ingress`; the UI is
then at `http://aiws.local/` and the token crosses the network unencrypted, so do this only on your own machine.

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
| `env` | empty | Other service settings that are not secret, such as `AIWS_CONTROL_PUBLIC_URL`, `AIWS_AUTH_ALLOWED`, `AIWS_AUTH_OIDC_ISSUER`, `AIWS_AUTH_OIDC_CLIENT_ID`, `AIWS_AUTH_CODE_HOST`, `AIWS_GIT_USER_NAME` ([Configuration](Configuration)) |
| `persistence.size`, `.storageClass`, `.existingClaim`, `.keepOnUninstall` | `20Gi`, cluster default, empty, `true` | The data volume |
| `ingress.enabled`, `.host`, `.className`, `.annotations`, `.tls.secretName`, `.allowInsecure` | off | The UI at `host`; TLS required unless `allowInsecure`, see [Expose the UI](#expose-the-ui) |
| `trustedProxies` | empty | Addresses or CIDR ranges of the proxies in front of the service, such as the ingress controller's pod range (`AIWS_CONTROL_TRUSTED_PROXIES`), see [Expose the UI](#expose-the-ui) |
| `webhook.secret.existingSecret`, `.key`, `.value` | empty, `secret`, empty | The webhook secret, mounted as a file, see [Webhook endpoint](#webhook-endpoint) |
| `webhook.ingress.enabled`, `.host`, `.path`, `.className`, `.annotations`, `.tls.secretName` | off | An Ingress for the webhook path only |
| `networkPolicy.enabled`, `.controlIngressFrom`, `.webhookIngressFrom`, `.dns`, `.workerEgress` | on, anyone, none, `kube-dns`, public IPv4 | See [Network](#network) |
| `resources` | 250m / 512Mi requested, 2 CPU / 4Gi limits | The service's own resources |

The chart sets the execution mode (`kubernetes`), the runs namespace, the provider Secret name, the agent URL, the data directory, the port, the token itself, `AIWS_CONTROLLER_ID`, `AIWS_CONTROLLER_CLAIMS`, `AIWS_CONTROL_TRUSTED_PROXIES` and the webhook secret file; `env` cannot override them. `AIWS_CONTROL_PUBLIC_URL` comes from the UI Ingress unless `env` sets it.

## Secrets

Credentials never go into `values.yaml` defaults, a ConfigMap or the `env` value: the chart refuses `env` names that look like secrets (`TOKEN`, `SECRET`, `PASSWORD`, `PRIVATE_KEY`, `API_KEY`).

- **Code host and sign-in credentials** (for GitHub `AIWS_GITHUB_TOKEN`, `AIWS_GITHUB_APP_ID`, `AIWS_GITHUB_APP_PRIVATE_KEY`, `AIWS_GITHUB_APP_INSTALLATIONS`; for sign-in `AIWS_AUTH_OIDC_CLIENT_SECRET`, `AIWS_GITHUB_OAUTH_CLIENT_SECRET`, `AIWS_AUTH_BREAK_GLASS_TOKEN`) go in Secrets of the release namespace listed in `controlSecrets.existingSecrets`. Every key becomes an environment variable of the service, so any code host plugin's variables work without a chart change.
- **Provider keys** (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ... as listed in [Kubernetes workers](Configuration#kubernetes-workers)) go in the Secret `providerKeys.secretName` of the runs namespace. Worker pods read them; the service never does.
- **The operator token** is generated at install into `<release>-control-token` and kept across upgrades, or taken from `controlToken.existingSecret`.

For production, create these Secrets yourself (or with an external secret operator) and only name them. For a quick start, `controlSecrets.values` and `providerKeys.values` make the chart create them; pass them from a values file you keep out of Git, or on standard input (`helm install ... -f -`), never in a committed file. Helm stores them in its release Secret.

The chart does not restart the service when a Secret you manage changes: run `kubectl -n <namespace> rollout restart deploy/<release>`.

## Network

With `networkPolicy.enabled` (the default) the chart adds two NetworkPolicies:

- **Workers** (every pod in the runs namespace): no incoming connections. Outgoing only to this release's service pods on port 4317, to the cluster DNS (`networkPolicy.dns`) on port 53, and to addresses outside the cluster (`networkPolicy.workerEgress`: all IPv4 except the private `10/8`, `172.16/12` and `192.168/16`, the link-local `169.254/16`, which includes cloud metadata services, and the shared `100.64/10` ranges). Workers therefore cannot reach the Kubernetes API, other teams' services, databases or anything else inside the cluster, but they can reach provider APIs and package registries. If your cluster's pod or service addresses are public, add them to the `except` list; for a dual-stack or IPv6 cluster add the public IPv6 range you allow.
- **The service**: only port 4317 is open, to the workers and to `networkPolicy.controlIngressFrom` (anyone when it is empty). Set it to your ingress controller's namespace to close the service to the rest of the cluster; with the [UI Ingress](#expose-the-ui) on it must include that controller; `networkPolicy.webhookIngressFrom` adds the controller of the [webhook Ingress](#webhook-endpoint) when it is another one. The service's own outgoing traffic (Kubernetes API, code host, sign-in provider) is not restricted.

NetworkPolicies take effect only with a network plugin that enforces them (Calico, Cilium and others).

The UI keeps a server-sent events stream open. Behind an Ingress, turn off response buffering and allow long reads; the examples do this for ingress-nginx (`proxy-buffering: "off"`, `proxy-read-timeout: "3600"`). The chart sets `AIWS_CONTROL_PUBLIC_URL` to the Ingress's address, and `trustedProxies` tells the service which addresses are the controller's ([Expose the UI](#expose-the-ui)).

## Upgrade

```bash
helm upgrade aiws-control src/control-server/helm/aiws-control -n aiws -f my-values.yaml
```

Pass the same values as before (`-f`), or `--reset-then-reuse-values` to keep them while taking the new chart's defaults; plain `--reuse-values` keeps old defaults too. The `Recreate` strategy stops the old service before the new one starts, so the service is away for a moment. Jobs keep working meanwhile: the new service finds every unfinished run's Job by its labels and follows it again ([Kubernetes workers](Configuration#kubernetes-workers)). A worker call in the first minute or two after the restart waits until the kubelet delivers the run's new token.

An upgrade from a chart without the `events` rule in the runs Role adds it; until then the workers list answers without events and with a warning.

A new image version may update the database when it starts. Back up first (below); to go back to an older version, restore the backup rather than only `helm rollback`.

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

To restore, do the same with the service stopped and unpack instead: `kubectl -n aiws exec -i aiws-backup -- tar -C /data -xzf - < aiws-data.tgz` (into an empty volume). A storage class with CSI snapshots can take a `VolumeSnapshot` of the claim instead, also with the service stopped.

## Production notes

- Use the published images with a fixed tag, or your own registry; do not use `latest`.
- Put the service behind TLS (Ingress with `ingress.tls.secretName`; the chart refuses an Ingress without it unless `ingress.allowInsecure`) and turn on [sign-in](Configuration#sign-in) with OpenID Connect or GitHub through `env` and `controlSecrets`. The operator token alone is for local test clusters.
- Keep `persistence.keepOnUninstall` on and back up the volume regularly. A `ReadWriteOnce` volume is enough; the service never runs twice.
- Turn on the runs quota and size it to the number of concurrent runs you allow. Kubernetes has no per-pod process limit, so set `podPidsLimit` on the kubelet.
- Set `networkPolicy.controlIngressFrom` to your ingress controller's namespace and `trustedProxies` to its pod range.
- Planning, drafting and the task queue organizer are not available in `kubernetes` execution mode ([Kubernetes workers](Configuration#kubernetes-workers)).

## Checks

`.github/workflows/helm-chart.yml` runs `helm lint --strict` on the defaults and both examples, renders both modes with `helm template` and validates them with kubeconform, then runs `control-server/tests/control-helm-chart.test.ts`. The test compares the rendered manifests with the server's Kubernetes settings, the published image names and the documented Role, and checks the secret, network and per-team isolation rules. Locally:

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
