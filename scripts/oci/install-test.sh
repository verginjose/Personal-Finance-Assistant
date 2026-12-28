#!/usr/bin/env bash
# Install from the private staging directory on the OCI host.
set -euo pipefail
cd "$(dirname "$0")"
root=/opt/varavu-oci-test
sudo install -d -m755 "$root"
sudo install -m644 check.py routes.txt journey.py "$root/"
sudo install -m644 varavu-oci-test.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo test -s /etc/varavu-oci/seed || sudo sh -c 'umask 077; openssl rand -hex 32 >/etc/varavu-oci/seed'
if ! sudo test -f /etc/varavu-oci/registered; then
  pid=$(sudo docker inspect -f '{{.State.Pid}}' edge-router)
  sudo nsenter -t "$pid" -n env CREDENTIALS_DIRECTORY=/etc/varavu-oci \
    /usr/bin/python3 -IB "$root/journey.py" --registration
fi
sudo systemctl start varavu-oci-test.service || { sudo journalctl -u varavu-oci-test.service -n 12 -o cat; exit 1; }
sudo touch /etc/varavu-oci/registered
sudo cat /var/lib/varavu-oci-test/result.json
sudo install -m644 sample.py /opt/varavu-oci/
sudo systemctl enable --now varavu-oci-test.timer
sudo systemctl start varavu-oci.service
