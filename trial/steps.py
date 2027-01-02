# Takes the guide's own commands and files out of it.
import re,sys,os
ACME=os.environ.get("ACME","172.30.0.12"); CA=os.environ.get("CA_PATH","/t/ca.crt")
g=open(sys.argv[1]).read(); out=sys.argv[2]; rev=sys.argv[3]
def sect(a,b): return g[g.index(a):g.index(b)]
four=sect("## 4. ","## 5. "); y=re.search(r"```yaml\n(.*?)```",four,re.S)[1]
sh="set -e\n"+"".join(re.findall(r"```sh\n(.*?)```",four,re.S))
y=y.replace('      # DEMO_FRAMES','      DEMO_FRAMES')
if rev=="image": y=y.replace("build: https://github.com/mike-north/image-frame.git#v0.4.0","image: relay:lab")
else: y=y.replace("#v0.4.0","#"+rev)
open(out+"/step3.sh","w").write("set -e\n"+"".join(re.findall(r"```sh\n(.*?)```",sect("## 3. ","## 4. "),re.S)))
open(out+"/step4.sh","w").write(sh); open(out+"/compose.yaml","w").write(y)
open(out+"/step5.sh","w").write("".join(re.findall(r"```sh\n(.*?)```",sect("## 5. ","## 6. "),re.S)))
# Only for the trial: where the certificate authority is, and that Caddy trusts it.
open(out+"/override.yaml","w").write('services:\n  caddy:\n    extra_hosts: ["acme-v02.api.letsencrypt.org:'+ACME+'"]\n    volumes: ["'+CA+':/etc/ssl/certs/ca-certificates.crt:ro"]\n')
