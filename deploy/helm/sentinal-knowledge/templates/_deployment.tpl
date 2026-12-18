{{/*
One server Deployment. Called with (dict "ctx" $ "component" "api"|"embed").
*/}}
{{- define "sk.deployment" -}}
{{- $ := .ctx -}}
{{- $c := .component -}}
{{- $v := index $.Values $c -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "sk.fullname" $ }}-{{ $c }}
  labels:
    {{- include "sk.labels" $ | nindent 4 }}
    app.kubernetes.io/component: {{ $c }}
spec:
  {{- if not $v.autoscaling.enabled }}
  replicas: {{ $v.replicaCount }}
  {{- end }}
  revisionHistoryLimit: 5
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  selector:
    matchLabels:
      {{- include "sk.selectorLabels" $ | nindent 6 }}
      app.kubernetes.io/component: {{ $c }}
  template:
    metadata:
      labels:
        {{- include "sk.selectorLabels" $ | nindent 8 }}
        app.kubernetes.io/component: {{ $c }}
        {{- with $.Values.server.podLabels }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      annotations:
        # Roll the pods when the chart-made Secret changes.
        checksum/secret: {{ include (print $.Template.BasePath "/secret.yaml") $ | sha256sum }}
        {{- with $.Values.server.podAnnotations }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
    spec:
      serviceAccountName: {{ include "sk.serviceAccountName" $ }}
      automountServiceAccountToken: false
      {{- with $.Values.imagePullSecrets }}
      imagePullSecrets:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      securityContext:
        {{- toYaml $.Values.podSecurityContext | nindent 8 }}
      # Must exceed DRAIN_MS + 15 s, the server's own force-exit (checked).
      terminationGracePeriodSeconds: {{ $.Values.server.terminationGracePeriodSeconds }}
      affinity:
        {{- include "sk.antiAffinity" (dict "ctx" $ "component" $c "mode" $v.antiAffinity) | nindent 8 }}
      {{- with $v.topologySpreadConstraints }}
      topologySpreadConstraints:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $v.nodeSelector }}
      nodeSelector:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $v.tolerations }}
      tolerations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- if $.Values.migrate.enabled }}
      initContainers:
        {{- include "sk.waitForMigrations" $ | nindent 8 }}
      {{- end }}
      containers:
        - name: server
          image: {{ include "sk.image" $ }}
          imagePullPolicy: {{ $.Values.image.pullPolicy }}
          args: ["serve", "--role", {{ $c | quote }}]
          ports:
            - name: http
              containerPort: {{ $.Values.server.port }}
          env:
            {{- include "sk.serverEnv" $ | nindent 12 }}
            {{- if eq $c "embed" }}
            - name: SENTINAL_KNOWLEDGE_SERVER_EMBED_THREADS
              value: {{ $v.threads | quote }}
            - name: SENTINAL_KNOWLEDGE_SERVER_EMBED_POLL_MS
              value: {{ $v.pollMs | quote }}
            {{- if $.Values.canary.inProcess.enabled }}
            - name: SENTINAL_KNOWLEDGE_SERVER_CANARY_INTERVAL_MS
              value: {{ $.Values.canary.inProcess.intervalMs | quote }}
            - name: SENTINAL_KNOWLEDGE_SERVER_CANARY_TARGETS
              value: {{ join "," $.Values.canary.targets | quote }}
            {{- end }}
            {{- end }}
          startupProbe:
            httpGet:
              path: /healthz
              port: http
            periodSeconds: 2
            failureThreshold: 60
          livenessProbe:
            httpGet:
              path: /healthz
              port: http
            periodSeconds: 10
            timeoutSeconds: 3
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /readyz
              port: http
            periodSeconds: 5
            timeoutSeconds: 3
            failureThreshold: 2
          securityContext:
            {{- toYaml $.Values.securityContext | nindent 12 }}
          resources:
            {{- toYaml $v.resources | nindent 12 }}
          volumeMounts:
            - name: tmp
              mountPath: /tmp
            {{- if include "sk.hasSecretFiles" $ }}
            - name: auth-files
              mountPath: /etc/sentinal/secrets
              readOnly: true
            {{- end }}
      volumes:
        - name: tmp
          emptyDir:
            sizeLimit: 256Mi
        {{- include "sk.secretFilesVolume" $ | nindent 8 }}
{{- end -}}
