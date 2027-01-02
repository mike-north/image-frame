#!/bin/bash
# Follows guides/cloud-server.md on a clean Debian 13 virtual machine with 1 GB of memory, made-up frames, and
# Pebble (Let's Encrypt's own test server) in place of Let's Encrypt. Runs on a GitHub runner with KVM.
set -exo pipefail; cd "$(dirname "$0")"; W=$PWD; G=$W/../guides/cloud-server.md; REV=${1:?commit}
sudo apt-get update -qq; sudo apt-get install -y -qq qemu-system-x86 qemu-utils cloud-image-utils >/dev/null
curl -sSLo d.qcow2 https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2; qemu-img resize d.qcow2 10G
ssh-keygen -q -t ed25519 -N '' -f key
printf '#cloud-config\nusers:\n  - name: admin\n    sudo: ALL=(ALL) NOPASSWD:ALL\n    shell: /bin/bash\n    ssh_authorized_keys: ["%s"]\n' "$(cat key.pub)" > ud; cloud-localds seed.img ud
echo '127.0.0.2 relay.example.com' | sudo tee -a /etc/hosts
sudo sh -c "nohup qemu-system-x86_64 -enable-kvm -cpu host -smp 1 -m 1024 -nographic -drive file=d.qcow2,if=virtio -drive file=seed.img,if=virtio,format=raw -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.2:2222-:22,hostfwd=tcp:127.0.0.2:80-:80,hostfwd=tcp:127.0.0.2:443-:443 > qemu.log 2>&1 &"
cat > Caddyfile <<'X'
{
  skip_install_trust
  http_port 8880
  default_bind 127.0.0.1
}
acme-v02.api.letsencrypt.org {
  tls internal
  rewrite /directory /dir
  reverse_proxy https://127.0.0.1:14000 {
    header_up Host {host}
    transport http {
      tls_insecure_skip_verify
    }
  }
}
X
openssl req -x509 -newkey rsa:2048 -nodes -keyout p.key -out p.crt -days 9 -subj /CN=pebble 2>/dev/null; chmod 644 p.key
echo '{"pebble":{"listenAddress":"127.0.0.1:14000","managementListenAddress":"127.0.0.1:15000","certificate":"/p/p.crt","privateKey":"/p/p.key","httpPort":80,"tlsPort":443,"ocspResponderURL":"","externalAccountBindingRequired":false}}' > pebble.json
docker run -d --name pebble --network host -e PEBBLE_VA_NOSLEEP=1 -v $W:/p:ro ghcr.io/letsencrypt/pebble:latest -config /p/pebble.json
docker run -d --name acme --network host -v $W/Caddyfile:/etc/caddy/Caddyfile:ro caddy:2
for i in $(seq 20); do docker exec acme cat /data/caddy/pki/authorities/local/root.crt > ca.crt && break; sleep 1; done
mkdir out; ACME=10.0.2.2 CA_PATH=/home/admin/out/ca.crt python3 steps.py $G out $REV; cp ca.crt out/
S="ssh -p 2222 -i key -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 admin@relay.example.com"
up() { set +x; pgrep qemu-system >/dev/null || { cat qemu.log; exit 1; }; for i in $(seq 60); do $S true 2>/dev/null && { set -x; return; }; sleep 2; done; docker logs pebble; tail -30 qemu.log; exit 1; }
up; $S cloud-init status --wait || true
scp -q -P 2222 -i key -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -r out admin@relay.example.com:
$S 'free -m; df -h /; docker --version || echo "no Docker yet"; command -v curl nano ping git || true'
time $S bash out/step3.sh > step3.log 2>&1 || { tail -40 step3.log; exit 1; }
$S 'docker --version; docker compose version; docker buildx version; free -m; cat /etc/apt/apt.conf.d/20auto-upgrades; systemctl is-enabled unattended-upgrades docker'
$S bash out/step4.sh; $S 'cp out/compose.yaml image-frame/; cp out/override.yaml image-frame/compose.override.yaml; ls -la image-frame'
time $S 'cd image-frame && bash ../out/step5.sh' > step5.log 2>&1 || { tail -60 step5.log; $S 'cd image-frame; sudo docker compose logs; sudo dmesg | tail -20'; exit 1; }; tail -5 step5.log
$S 'sudo docker compose -f image-frame/compose.yaml ps; free -m; df -h /'
curl -sk https://127.0.0.1:15000/roots/0 > root.pem
health() { for i in $(seq 40); do curl -sS --cacert root.pem https://relay.example.com/health && echo && return; sleep 3; done; $S 'cd image-frame; sudo docker compose logs'; exit 1; }
health
npm i --silent --prefix "$W" playwright-core; ls node_modules; export PW=$W/node_modules/playwright-core CHANNEL=chrome GUIDE=$G CA=$W/root.pem IP=127.0.0.2
PASS=$($S cat image-frame/passphrase.txt) node person.cjs | cut -c1-400 & P=$!
# While the picture waits, the server restarts, as one does for updates.
sleep 45; $S sudo reboot || true; sleep 15; up; $S uptime; health
wait $P
