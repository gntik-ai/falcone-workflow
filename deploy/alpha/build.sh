#!/bin/sh
# NON-PRODUCTION ALPHA. Builds the engine and worker images from this checkout.
# Usage: NODE_IMAGE=docker.io/library/node:22-bookworm-slim@sha256:<digest> deploy/alpha/build.sh <registry/repository-prefix> <tag-for-local-use>
# Publishing is the administrator's: push, then record each image's repo@sha256 digest for the render check.
set -eu
case "${NODE_IMAGE:-}" in
  *@sha256:????????????????????????????????????????????????????????????????) ;;
  *) echo "NODE_IMAGE must be a base image reference by sha256 digest" >&2; exit 1 ;;
esac
[ $# -eq 2 ] || { echo "usage: $0 <repository-prefix> <local-tag>" >&2; exit 1; }
cd "$(dirname "$0")/../.."
for role in engine worker; do
  docker build --build-arg "NODE_IMAGE=${NODE_IMAGE}" -f "deploy/alpha/Dockerfile.${role}" -t "$1/falcone-workflow-alpha-${role}:$2" .
done
echo "Push both images, then pass their @sha256 digests (never the tags) to the render command." >&2
