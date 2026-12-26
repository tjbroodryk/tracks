#!/bin/sh
# Records the guided setup to demo/out/guide.mp4 and guide.gif. Needs only Docker.
set -e
cd "$(dirname "$0")/.."
mkdir -p demo/out
docker build --load --quiet --file demo/Dockerfile --tag tracks-demo . > /dev/null
docker run --rm --volume "$PWD/demo/out:/out" tracks-demo /guide.tape
