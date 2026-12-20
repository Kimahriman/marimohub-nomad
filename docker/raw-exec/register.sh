#!/bin/sh
set -eu

export NOMAD_ADDR="http://${NOMAD_HOST}:4646"

register() {
  nomad job run -detach -var "job_id=$1" -var "cpu=$2" -var "memory=$3" /jobs/sandbox.nomad.hcl
}

register small 500 1024
register medium 1000 2048
register large 2000 4096
nomad job run -detach -var "app_base_url=$MARIMOHUB_APP_BASE_URL" /jobs/hub.nomad.hcl
