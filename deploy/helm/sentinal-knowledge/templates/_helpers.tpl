{{/* Names */}}
{{- define "sk.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "sk.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "sk.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{ include "sk.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "sk.selectorLabels" -}}
app.kubernetes.io/name: {{ include "sk.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "sk.image" -}}
{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
{{- end -}}

{{- define "sk.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "sk.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* Secrets: the app Secret (existing or chart-made) and the bundled dev DB's. */}}
{{- define "sk.appSecretName" -}}
{{- default (include "sk.fullname" .) .Values.database.existingSecret -}}
{{- end -}}

{{- define "sk.devPgName" -}}
{{- printf "%s-postgres-dev" (include "sk.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "sk.bundled" -}}
{{- if .Values.postgresql.bundled.enabled }}true{{ end -}}
{{- end -}}

{{/* Fail fast on configuration that would break at runtime. */}}
{{- define "sk.validate" -}}
{{- $drainS := div (add (int .Values.server.drainMs) 999) 1000 -}}
{{- if le (int .Values.server.terminationGracePeriodSeconds) (add $drainS 15 | int) -}}
{{- fail (printf "server.terminationGracePeriodSeconds (%d) must be greater than server.drainMs/1000 + 15 (%d): the server force-exits DRAIN_MS + 15 s after SIGTERM" (int .Values.server.terminationGracePeriodSeconds) (add $drainS 15 | int)) -}}
{{- end -}}
{{- if and (not .Values.postgresql.bundled.enabled) (not .Values.database.existingSecret) (not .Values.database.url) -}}
{{- fail "set database.existingSecret (key database-url) or database.url, or enable postgresql.bundled (dev only)" -}}
{{- end -}}
{{- if and .Values.migrate.enabled (not .Values.postgresql.bundled.enabled) (not .Values.migrate.existingSecret) (not .Values.migrate.url) -}}
{{- fail "set migrate.existingSecret (key migrate-database-url) or migrate.url (the owner role), or migrate.enabled=false" -}}
{{- end -}}
{{- if and (contains "oidc" .Values.auth.modes) (or (not .Values.auth.oidc.issuer) (not .Values.auth.oidc.audience)) -}}
{{- fail "auth.modes includes oidc: set auth.oidc.issuer and auth.oidc.audience" -}}
{{- end -}}
{{- if and (or .Values.canary.enabled .Values.canary.inProcess.enabled) (not .Values.canary.targets) -}}
{{- fail "canary: set canary.targets (<tenant>/<projectId>)" -}}
{{- end -}}
{{- end -}}

{{/* The effective METRICS mode: a ServiceMonitor needs it reachable. */}}
{{- define "sk.metricsMode" -}}
{{- if and .Values.metrics.serviceMonitor.enabled (ne .Values.server.metrics "off") -}}
public
{{- else -}}
{{- .Values.server.metrics -}}
{{- end -}}
{{- end -}}

{{/*
App-role database env (DATABASE_URL) — shared by servers, init containers,
the namespaces Job and the canary. The bundled dev DB builds the URL from its
generated password via $(VAR) expansion.
*/}}
{{- define "sk.dbEnv" -}}
{{- if .Values.postgresql.bundled.enabled }}
- name: KNOWLEDGE_APP_DB_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "sk.devPgName" . }}
      key: app-password
- name: SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL
  value: "postgres://{{ .Values.database.appRole }}:$(KNOWLEDGE_APP_DB_PASSWORD)@{{ include "sk.devPgName" . }}:5432/sentinal"
{{- else }}
- name: SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ include "sk.appSecretName" . }}
      key: database-url
{{- end }}
- name: SENTINAL_KNOWLEDGE_SERVER_APP_ROLE
  value: {{ .Values.database.appRole | quote }}
{{- end -}}

{{/* Auth env for servers. */}}
{{- define "sk.authEnv" -}}
- name: SENTINAL_KNOWLEDGE_SERVER_AUTH
  value: {{ .Values.auth.modes | quote }}
{{- if contains "tokens" .Values.auth.modes }}
- name: SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE
  value: /etc/sentinal/secrets/tokens.json
{{- end }}
{{- if contains "oidc" .Values.auth.modes }}
- name: SENTINAL_KNOWLEDGE_SERVER_OIDC_ISSUER
  value: {{ .Values.auth.oidc.issuer | quote }}
- name: SENTINAL_KNOWLEDGE_SERVER_OIDC_AUDIENCE
  value: {{ .Values.auth.oidc.audience | quote }}
- name: SENTINAL_KNOWLEDGE_SERVER_OIDC_TENANT_CLAIM
  value: {{ .Values.auth.oidc.tenantClaim | quote }}
{{- if .Values.auth.oidc.introspectionClientId }}
- name: SENTINAL_KNOWLEDGE_SERVER_OIDC_INTROSPECTION_CLIENT_ID
  value: {{ .Values.auth.oidc.introspectionClientId | quote }}
- name: SENTINAL_KNOWLEDGE_SERVER_OIDC_INTROSPECTION_CLIENT_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ include "sk.appSecretName" . }}
      key: oidc-introspection-client-secret
{{- end }}
{{- if .Values.auth.oidc.subjectGrants }}
- name: SENTINAL_KNOWLEDGE_SERVER_OIDC_SUBJECT_GRANTS_FILE
  value: /etc/sentinal/secrets/subject-grants.json
{{- end }}
{{- end }}
{{- end -}}

{{/* Server env shared by api and embed. */}}
{{- define "sk.serverEnv" -}}
{{ include "sk.dbEnv" . }}
{{ include "sk.authEnv" . }}
- name: SENTINAL_KNOWLEDGE_SERVER_PORT
  value: {{ .Values.server.port | quote }}
- name: SENTINAL_KNOWLEDGE_SERVER_DRAIN_MS
  value: {{ .Values.server.drainMs | quote }}
- name: SENTINAL_KNOWLEDGE_SERVER_WRITE_TIMEOUT_MS
  value: {{ .Values.server.writeTimeoutMs | quote }}
- name: SENTINAL_KNOWLEDGE_SERVER_METRICS
  value: {{ include "sk.metricsMode" . | quote }}
- name: SENTINAL_KNOWLEDGE_SERVER_RATE_PER_MIN
  value: {{ .Values.server.ratePerMin | quote }}
- name: SENTINAL_KNOWLEDGE_SERVER_DB_MAX
  value: {{ .Values.server.dbMax | quote }}
{{- with .Values.server.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/* Volumes for servers: tmp + the auth files from the app Secret. */}}
{{- define "sk.secretFilesVolume" -}}
{{- $items := list -}}
{{- if contains "tokens" .Values.auth.modes -}}
{{- $items = append $items (dict "key" "tokens.json" "path" "tokens.json") -}}
{{- end -}}
{{- if and (contains "oidc" .Values.auth.modes) .Values.auth.oidc.subjectGrants -}}
{{- $items = append $items (dict "key" "subject-grants.json" "path" "subject-grants.json") -}}
{{- end -}}
{{- if $items }}
- name: auth-files
  secret:
    secretName: {{ include "sk.appSecretName" . }}
    defaultMode: 0440
    items:
{{ toYaml $items | indent 6 }}
{{- end }}
{{- end -}}

{{- define "sk.hasSecretFiles" -}}
{{- if or (contains "tokens" .Values.auth.modes) (and (contains "oidc" .Values.auth.modes) .Values.auth.oidc.subjectGrants) }}true{{ end -}}
{{- end -}}

{{/* Anti-affinity by node for one component. */}}
{{- define "sk.antiAffinity" -}}
{{- $mode := .mode -}}
{{- if ne $mode "none" }}
podAntiAffinity:
  {{- if eq $mode "hard" }}
  requiredDuringSchedulingIgnoredDuringExecution:
    - topologyKey: kubernetes.io/hostname
      labelSelector:
        matchLabels:
          {{- include "sk.selectorLabels" .ctx | nindent 10 }}
          app.kubernetes.io/component: {{ .component }}
  {{- else }}
  preferredDuringSchedulingIgnoredDuringExecution:
    - weight: 100
      podAffinityTerm:
        topologyKey: kubernetes.io/hostname
        labelSelector:
          matchLabels:
            {{- include "sk.selectorLabels" .ctx | nindent 12 }}
            app.kubernetes.io/component: {{ .component }}
  {{- end }}
{{- end }}
{{- end -}}

{{/* Init container: wait until migrations are applied (app role, read-only check). */}}
{{- define "sk.waitForMigrations" -}}
- name: wait-for-migrations
  image: {{ include "sk.image" . }}
  imagePullPolicy: {{ .Values.image.pullPolicy }}
  command: ["/bin/sh", "-c"]
  args:
    - >-
      timeout {{ .Values.migrate.waitTimeoutSeconds }} sh -c
      'until sentinal knowledge-server migrate --status; do sleep 3; done'
  env:
    {{- include "sk.dbEnv" . | nindent 4 }}
  securityContext:
    {{- toYaml .Values.securityContext | nindent 4 }}
  resources:
    requests:
      cpu: 50m
      memory: 128Mi
    limits:
      memory: 256Mi
  volumeMounts:
    - name: tmp
      mountPath: /tmp
{{- end -}}
