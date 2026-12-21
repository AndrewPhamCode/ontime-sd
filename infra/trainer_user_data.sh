#!/usr/bin/env bash
# First and only boot of the weekly training host. It does one job and then ends
# itself: the launch template sets shutdown behaviour to "terminate".
#
# This file is only the bootstrap. The job itself is scripts/weekly-train-host.sh
# in the repo, so changing how a run works is a normal PR and does not require
# touching infrastructure.
set -euxo pipefail

APP_DIR=/opt/ontime-sd
MAX_RUNTIME="${max_runtime}"
export AWS_DEFAULT_REGION="${region}"
export HANDOFF_BUCKET="${bucket}"
export COLLECTOR_INSTANCE_ID="${collector}"

metric() {
  aws cloudwatch put-metric-data --namespace OnTimeSD --metric-name "$1" --value 1 || true
}

# Whatever happens, report it and then go away. A failed run that left the box
# running would bill until someone noticed.
finish() {
  status=$?
  if [ "$status" -eq 0 ]; then
    metric WeeklyTrainSucceeded
  else
    metric WeeklyTrainFailed
  fi
  shutdown -h now
}
trap finish EXIT

dnf -y install docker git jq postgresql16
systemctl enable --now docker

if [ ! -d "$APP_DIR/.git" ]; then
  git clone --depth 1 --branch "${repo_ref}" "${repo_url}" "$APP_DIR"
fi
cd "$APP_DIR"

curl -LsSf https://astral.sh/uv/install.sh | sh
export PATH="$HOME/.local/bin:/root/.local/bin:$PATH"

# A hard ceiling, so a hung run cannot sit on the box forever. Exit status 124
# from timeout is non-zero, so the EXIT trap reports it as a failure.
timeout "$MAX_RUNTIME" bash scripts/weekly-train-host.sh
