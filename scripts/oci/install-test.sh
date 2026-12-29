#!/usr/bin/env bash
# Install from the private staging directory on the OCI host.
set -euo pipefail
cd "$(dirname "$0")"
root=/opt/varavu-oci-test
image=$(awk '/docker.io\/library\/python:/ {print $1}' varavu-oci-test.service)
sudo docker image inspect "$image" >/dev/null 2>&1 || sudo docker pull "$image"
if sudo systemctl is-active --quiet varavu-oci-test.timer; then
  sudo systemctl stop varavu-oci-test.timer
fi
sudo install -d -m755 "$root"
sudo install -m644 check.py routes.txt receipt.png journey.py "$root/"
sudo install -m644 varavu-oci-test.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo test -s /etc/varavu-oci/seed || sudo sh -c 'umask 077; openssl rand -hex 32 >/etc/varavu-oci/seed'
for mode in registration registration-peer registration-second registration-third registration-extra; do
  marker=$mode
  if [[ $mode == registration ]]; then marker=registered; fi
  if sudo test -f "/etc/varavu-oci/$marker"; then continue; fi
  pid=$(sudo docker inspect -f '{{.State.Pid}}' edge-router)
  sudo nsenter -t "$pid" -n env CREDENTIALS_DIRECTORY=/etc/varavu-oci \
    /usr/bin/python3 -IB "$root/journey.py" "--$mode"
done
sudo systemctl start varavu-oci-test.service || { sudo journalctl -u varavu-oci-test.service -n 12 -o cat; exit 1; }
sudo touch /etc/varavu-oci/{registered,registration-peer,registration-second,registration-third,registration-extra}
sudo cat /var/lib/varavu-oci-test/result.json
sudo install -m644 sample.py /opt/varavu-oci/
sudo systemctl enable varavu-oci-test.timer
sudo systemctl restart varavu-oci-test.timer
sudo systemctl start varavu-oci.service
