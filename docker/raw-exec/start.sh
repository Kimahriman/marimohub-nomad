#!/bin/sh
set -eu

export NOMAD_ADDR=http://127.0.0.1:4646
config=/etc/marimohub/raw-exec
data_dir=$(mktemp -d)
nomad agent -dev -config="$config/nomad.hcl" -data-dir="$data_dir" &
nomad_pid=$!

cleanup() {
  kill -TERM "$nomad_pid" 2>/dev/null || true
  wait "$nomad_pid" || true
  rm -rf "$data_dir"
}
trap cleanup EXIT
trap 'exit 0' INT TERM

attempts=0
until nomad node status -self -t '{{if eq .Status "ready"}}{{with index .Drivers "raw_exec"}}{{.Healthy}}{{end}}{{end}}' 2>/dev/null | grep -qx true; do
  attempts=$((attempts + 1))
  if [ "$attempts" -ge 60 ] || ! kill -0 "$nomad_pid" 2>/dev/null; then
    echo 'Nomad did not start a healthy raw_exec client' >&2
    exit 1
  fi
  sleep 1
done

register() {
  nomad job run -detach -var "job_id=$1" -var "cpu=$2" -var "memory=$3" "$config/sandbox.nomad.hcl"
}

register small 500 1024
register medium 1000 2048
register large 2000 4096
nomad job run -detach -var "app_base_url=$MARIMOHUB_APP_BASE_URL" "$config/hub.nomad.hcl"
wait "$nomad_pid"
