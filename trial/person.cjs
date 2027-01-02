// Does steps 6 and 7 of the guide as a person would, in a real browser and with the guide's curl commands.
const {chromium}=require(process.env.PW||"playwright"),{execFileSync}=require("child_process"),fs=require("fs");
const A=process.env.RELAY_ADDRESS||"https://relay.example.com", IP=process.env.IP||"172.30.0.10", pass=process.env.PASS;
const sh=(c,e)=>execFileSync("bash",["-c",c],{encoding:"utf8",env:{...process.env,...e,NO_PROXY:"*",no_proxy:"*"}});
(async()=>{const b=await chromium.launch({channel:process.env.CHANNEL,args:[`--host-resolver-rules=MAP relay.example.com ${IP}`]});
 const p=await (await b.newContext({ignoreHTTPSErrors:true})).newPage(); const t=async()=>(await p.innerText("body")).replace(/\n+/g," | ").slice(0,700);
 const sign=async()=>{await p.goto(A+"/owner"); await p.locator("input[type=password]").first().fill(pass)};
 await sign(); await p.getByRole("button",{name:"Connect my frames"}).click(); await p.waitForLoadState(); console.log("FORM",await t());
 const f=p.locator("form").first(); const i=f.locator("input:not([type=hidden])"); await i.nth(0).fill("fake-token"); await i.nth(1).fill("fake-secret");
 await f.getByRole("button",{name:"Connect"}).click(); await p.waitForTimeout(3000); console.log("CONNECTED",await t());
 await sign(); await p.getByRole("button",{name:"API keys"}).click(); await p.waitForLoadState();
 await p.locator("input[type=text],input:not([type])").first().fill("my script"); await p.locator("input[type=password]").last().fill(pass);
 await p.getByRole("button",{name:"Make a key"}).click(); await p.waitForTimeout(1000); const h=await p.content(); const body=await p.innerText("body");
 const key=await p.evaluate(()=>[...document.querySelectorAll("input,code,pre,output")].map(e=>e.value||e.textContent).find(x=>/^\S{24,}$/.test(x.trim()))); if(!key){console.log("NOKEY",body);process.exit(1)}
 await b.close();
 const g=fs.readFileSync(process.env.GUIDE,"utf8"), s=g.slice(g.indexOf("**With a program:**"),g.indexOf("**Done.**")); const c=[...s.matchAll(/```sh\n([\s\S]*?)```/g)].map(m=>m[1].replace(/^ {3}/gm,""));
 const pre=`curl(){ command curl -s --cacert ${process.env.CA} --resolve relay.example.com:443:${IP} "$@"; }\n`; const set=c[0].split("\n").slice(0,2).join("\n").replace("<key>",key.trim())+"\n";
 console.log("LIST",sh(pre+c[0].replace("<key>",key.trim()))); const sent=sh(pre+set+c[1]); console.log("SEND",sent); const id=JSON.parse(sent).task_id;
 const t0=Date.now(); let r; do{ try{ r=JSON.parse(sh(pre+set+c[2].replace("<task>",id))); console.log(Math.round((Date.now()-t0)/1000)+"s",r.state,r.message); }catch{ console.log("away"); r={}; await new Promise(x=>setTimeout(x,5000)); } }while(!r.finished&&Date.now()-t0<12*60e3);
 console.log("END",r.state);
})().catch(e=>{console.error(e);process.exit(1)});
