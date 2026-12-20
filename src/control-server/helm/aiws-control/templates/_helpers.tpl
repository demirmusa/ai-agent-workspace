{{- define "aiws.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Every object is named after the release (aiws-control, aiws-payments, ...), unless fullnameOverride is set. */}}
{{- define "aiws.fullname" -}}
{{- default .Release.Name .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Labels the pods of one part of the release are selected by; called with (list $ "control") or (list $ "ui"). */}}
{{- define "aiws.componentSelectorLabels" -}}
{{- $ := index . 0 -}}
app.kubernetes.io/name: {{ include "aiws.name" $ }}
app.kubernetes.io/instance: {{ $.Release.Name }}
app.kubernetes.io/component: {{ index . 1 }}
{{- end -}}

{{/* Labels the control pod is selected by. */}}
{{- define "aiws.selectorLabels" -}}
{{ include "aiws.componentSelectorLabels" (list . "control") }}
{{- end -}}

{{/* Labels the UI pods of ui.mode=separate are selected by. */}}
{{- define "aiws.uiSelectorLabels" -}}
{{ include "aiws.componentSelectorLabels" (list . "ui") }}
{{- end -}}

{{/* The UI's Deployment and Service in ui.mode=separate. */}}
{{- define "aiws.uiFullname" -}}
{{- printf "%s-ui" (include "aiws.fullname" . | trunc 60 | trimSuffix "-") -}}
{{- end -}}

{{/* The Secret of the proxy secret the UI proves itself with (ui.mode=separate). */}}
{{- define "aiws.proxySecret" -}}
{{- default (printf "%s-ui-proxy" (include "aiws.fullname" .)) .Values.ui.proxySecret.existingSecret -}}
{{- end -}}

{{/* The UI's image: ui.image.repository, else the published UI image (<image.repository>-ui) with the service's tag. */}}
{{- define "aiws.uiImage" -}}
{{- $tag := default (default .Chart.AppVersion .Values.image.tag) .Values.ui.image.tag -}}
{{- printf "%s:%s" (default (printf "%s-ui" .Values.image.repository) .Values.ui.image.repository) $tag -}}
{{- end -}}

{{/* Labels of every object; called with (list $ "control") or (list $ "runs"), the part of the release it belongs to. */}}
{{- define "aiws.labels" -}}
{{- $ := index . 0 -}}
helm.sh/chart: {{ printf "%s-%s" $.Chart.Name $.Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/name: {{ include "aiws.name" $ }}
app.kubernetes.io/instance: {{ $.Release.Name }}
app.kubernetes.io/component: {{ index . 1 }}
app.kubernetes.io/version: {{ $.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ $.Release.Service }}
app.kubernetes.io/part-of: ai-agent-workspace
{{- if eq $.Values.mode "per-team" }}
aiws/team: {{ $.Values.team }}
{{- end }}
{{- end -}}

{{/* Namespace of the task Jobs: runs.namespace, else <release namespace>-runs. */}}
{{- define "aiws.runsNamespace" -}}
{{- default (printf "%s-runs" .Release.Namespace) .Values.runs.namespace | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "aiws.controlTokenSecret" -}}
{{- default (printf "%s-control-token" (include "aiws.fullname" .)) .Values.controlToken.existingSecret -}}
{{- end -}}

{{- define "aiws.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}

{{/* The default worker image: worker.image, else the published worker image with the service's tag. */}}
{{- define "aiws.workerImage" -}}
{{- default (printf "%s-worker:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag)) .Values.worker.image -}}
{{- end -}}

{{/* The address workers and the separate UI call the service at. */}}
{{- define "aiws.serviceUrl" -}}
{{- printf "http://%s.%s.svc.%s:%v" (include "aiws.fullname" .) .Release.Namespace .Values.clusterDomain .Values.service.port -}}
{{- end -}}

{{/*
AIWS_CONTROL_PUBLIC_URL, the address people open the UI at; sign-in builds its redirect addresses from it and the
service accepts its host name. env.AIWS_CONTROL_PUBLIC_URL when set (TLS ending before the Ingress, another address);
else the UI Ingress's host, https with ingress.tls.secretName (plain http only with ingress.allowInsecure); else nothing.
*/}}
{{- define "aiws.publicUrl" -}}
{{- $ingress := .Values.ingress -}}
{{- if hasKey .Values.env "AIWS_CONTROL_PUBLIC_URL" -}}
{{- .Values.env.AIWS_CONTROL_PUBLIC_URL | toString -}}
{{- else if and $ingress.enabled $ingress.host (not (hasPrefix "*" $ingress.host)) -}}
{{- include "aiws.ingressUrl" . -}}
{{- end -}}
{{- end -}}

{{/* The UI Ingress's address as written in values: https with ingress.tls.secretName, else http (ingress.allowInsecure). A wildcard host stays a pattern. */}}
{{- define "aiws.ingressUrl" -}}
{{- printf "%s://%s" (ternary "https" "http" (not (empty .Values.ingress.tls.secretName))) .Values.ingress.host -}}
{{- end -}}

{{/*
Whether a sign-in method is configured; without one the operator token is the only credential. The service turns
sign-in on when AIWS_AUTH_OIDC_ISSUER or AIWS_AUTH_CODE_HOST is not empty (signInOptionsFromEnv in
auth/authentication.ts), and it takes them from env, controlSecrets.values or a Secret of controlSecrets.existingSecrets.
"yes" when one of these sets one; "unknown" when not, but an existing Secret cannot be read at render time (helm
template, --dry-run=client, a Secret not created yet); empty when none sets one.
*/}}
{{- define "aiws.signIn" -}}
{{- $methods := list "AIWS_AUTH_OIDC_ISSUER" "AIWS_AUTH_CODE_HOST" -}}
{{- $state := "" -}}
{{- range $method := $methods -}}
{{- if or (index $.Values.env $method) (index $.Values.controlSecrets.values $method) -}}
{{- $state = "yes" -}}
{{- end -}}
{{- end -}}
{{- range $name := $.Values.controlSecrets.existingSecrets -}}
{{- $secret := lookup "v1" "Secret" $.Release.Namespace $name -}}
{{- if not $secret -}}
{{- if not $state -}}{{- $state = "unknown" -}}{{- end -}}
{{- else -}}
{{- range $method := $methods -}}
{{- if index ($secret.data | default dict) $method -}}{{- $state = "yes" -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $state -}}
{{- end -}}

{{/* Environment variables the chart sets itself; `env` may not set them. */}}
{{- define "aiws.ownedEnv" -}}
AIWS_CONTROLLER_ID AIWS_CONTROLLER_CLAIMS AIWS_CONTROL_TRUSTED_PROXIES AIWS_CONTROL_UI AIWS_CONTROL_PROXY_SECRET AIWS_CONTROL_HOST AIWS_CONTROL_PORT AIWS_CONTROL_DATA_DIR AIWS_CONTROL_TOKEN AIWS_CONTROL_TOKEN_FILE AIWS_CONTROL_EXECUTION_MODE AIWS_CONTROL_AGENT_URL AIWS_CONTROL_DOCKER_IMAGE AIWS_CONTROL_K8S_CONTEXT AIWS_CONTROL_K8S_NAMESPACE AIWS_CONTROL_K8S_PROVIDER_SECRET AIWS_CONTROL_K8S_TTL_SECONDS HOME
{{- end -}}

{{/* AIWS_CONTROLLER_CLAIMS: controllerClaims, else on in per-team mode (several controllers share organizations); empty leaves the service setting alone. */}}
{{- define "aiws.controllerClaims" -}}
{{- .Values.controllerClaims | default (ternary "on" "" (eq .Values.mode "per-team")) -}}
{{- end -}}

{{/* The Secret holding the webhook secret, or nothing when none is configured. */}}
{{- define "aiws.webhookSecret" -}}
{{- if .Values.webhook.secret.existingSecret -}}{{ .Values.webhook.secret.existingSecret }}{{- else if .Values.webhook.secret.value -}}{{ include "aiws.fullname" . }}-webhook{{- end -}}
{{- end -}}

{{/* The service's webhook path of the code host. */}}
{{- define "aiws.webhookPath" -}}
{{- printf "/api/code-hosts/%s/webhook" .Values.webhook.codeHost -}}
{{- end -}}

{{/* Refuses values that would deploy something broken or put a secret in plain sight. */}}
{{- define "aiws.validate" -}}
{{- if not (has .Values.mode (list "single-controller" "per-team")) -}}
{{- fail (printf "mode must be single-controller or per-team, not %q" .Values.mode) -}}
{{- end -}}
{{- if not (has .Values.ui.mode (list "combined" "separate" "none")) -}}
{{- fail (printf "ui.mode must be combined, separate or none, not %q" .Values.ui.mode) -}}
{{- end -}}
{{- if and (eq .Values.mode "per-team") (not .Values.team) -}}
{{- fail "per-team mode needs `team`: the team this release serves (a DNS label)" -}}
{{- end -}}
{{- if and .Values.team (not (regexMatch "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$" .Values.team)) -}}
{{- fail (printf "team must be a DNS label (lower-case letters, digits and -), not %q" .Values.team) -}}
{{- end -}}
{{- if eq (include "aiws.runsNamespace" .) .Release.Namespace -}}
{{- fail "runs.namespace must differ from the release namespace: worker pods are isolated per namespace" -}}
{{- end -}}
{{- if and .Values.ingress.enabled (not .Values.ingress.tls.secretName) (not .Values.ingress.allowInsecure) -}}
{{- fail "ingress.enabled needs ingress.tls.secretName: without TLS the operator token and session cookies cross the network in plain text. Set ingress.allowInsecure=true only on a local test cluster (minikube), or when TLS ends before the Ingress (then set env.AIWS_CONTROL_PUBLIC_URL to the https address)" -}}
{{- end -}}
{{- if not (regexMatch "^[a-z][a-z0-9-]{1,40}$" .Values.webhook.codeHost) -}}
{{- fail (printf "webhook.codeHost must be a code host id such as github, not %q" .Values.webhook.codeHost) -}}
{{- end -}}
{{- if and .Values.controllerId (not (regexMatch "^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}$" .Values.controllerId)) -}}
{{- fail (printf "controllerId must be 1-100 letters, digits or . _ : @ / - starting with a letter or digit, not %q" .Values.controllerId) -}}
{{- end -}}
{{- $owned := splitList " " (include "aiws.ownedEnv" .) -}}
{{- if (include "aiws.webhookSecret" .) -}}
{{- $owned = append $owned .Values.webhook.secretFileEnv -}}
{{- end -}}
{{- range $name, $value := .Values.env -}}
{{- if has $name $owned -}}
{{- fail (printf "env.%s is set by the chart; use the chart's own value for it" $name) -}}
{{- end -}}
{{- if regexMatch "(?i)(TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY)" $name -}}
{{- fail (printf "env.%s looks like a secret: put it in controlSecrets (or providerKeys for provider credentials), not in env" $name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
