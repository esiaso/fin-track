{{- define "fintrack.name" -}}{{ .Release.Name }}{{- end -}}

{{- define "fintrack.labels" -}}
app.kubernetes.io/name: fintrack
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ include "fintrack.tag" . | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{- define "fintrack.selector" -}}
app.kubernetes.io/name: fintrack
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "fintrack.tag" -}}{{ .Values.image.tag | default .Chart.AppVersion }}{{- end -}}

{{- define "fintrack.image" -}}
{{ .root.Values.image.registry }}/fintrack-{{ .app }}:{{ include "fintrack.tag" .root }}
{{- end -}}

{{/* Pod security for every FinTrack container: non-root, read-only root filesystem, no privileges. */}}
{{- define "fintrack.podSecurity" -}}
automountServiceAccountToken: false
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  fsGroup: 1000
  seccompProfile: { type: RuntimeDefault }
{{- with .Values.imagePullSecrets }}
imagePullSecrets: {{ toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.nodeSelector }}
nodeSelector: {{ toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations: {{ toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.affinity }}
affinity: {{ toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{- define "fintrack.containerSecurity" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: [ALL] }
{{- end -}}

{{/* Settings shared by the API and the worker. */}}
{{- define "fintrack.env" -}}
envFrom:
  - secretRef: { name: {{ .Values.secrets.app }} }
  - configMapRef: { name: {{ include "fintrack.name" . }}-config }
{{- end -}}
