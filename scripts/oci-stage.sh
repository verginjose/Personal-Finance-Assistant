#!/usr/bin/env bash
# Run as the desktop user. sudo only reads the offline deployment on this host.
set -euo pipefail
cd "$(dirname "$0")/.."
ssh_cmd=(ssh -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -i "$HOME/.ssh/varavu-oci-dev" "ubuntu@${OCI_DEV_HOST:?Set OCI_DEV_HOST to the verified OCI VM address}")
"${ssh_cmd[@]}" 'set -e; test -d ~/varavu; test ! -e ~/varavu/incoming.tar.gz'
sudo -v
sudo /usr/bin/bash scripts/oci-export.sh | "${ssh_cmd[@]}" 'set -eu; umask 077; cd ~/varavu; cat > incoming.tar.gz.part; test -s incoming.tar.gz.part; tar tzf incoming.tar.gz.part >/dev/null'
"${ssh_cmd[@]}" 'cd ~/varavu && mv incoming.tar.gz.part incoming.tar.gz'
sudo /usr/bin/bash scripts/oci-integrations.sh | "${ssh_cmd[@]}" 'set -eu; umask 077; cd ~/varavu; cat > integrations.tar.gz.part; tar tzf integrations.tar.gz.part >/dev/null'
"${ssh_cmd[@]}" 'cd ~/varavu && mv integrations.tar.gz.part integrations.tar.gz'
echo 'Staged on OCI. Public traffic has not switched.'
