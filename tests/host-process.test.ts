import { onTestFinished, test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { HerdrHost } from "../src/backend/index.ts";

// A real child process speaking the framed hc protocol: no installed hc, no
// network, no SSH, and no machine state is touched.
const script = `#!/usr/bin/env node
const fs=require('fs');
const log=o=>{if(process.env.FAKE_HC_LOG)fs.appendFileSync(process.env.FAKE_HC_LOG,JSON.stringify(o)+'\\n')};
const argv=process.argv.slice(2);
if(argv[0]==='--version'){process.stdout.write('hc 0.1.22\\n');process.exit(0)}
if(argv[0]!=='connect'){
  log({argv});
  if(argv[0]==='machine'&&argv[1]==='ls')process.stdout.write(JSON.stringify({machines:[{name:'remote',state:'online',version:'0.1.22',target:'me@h',host:'h'}]}));
  else if(argv[0]==='exec')process.stdout.write(JSON.stringify({code:0,stdout:Buffer.from('herdr-check-complete\\nherdr-has:claude\\n').toString('base64'),stderr:''}));
  else if(argv[0]==='machine'&&argv[1]==='add')process.stdout.write(JSON.stringify({name:'remote'}));
  else if(argv[0]==='machine'&&(argv[1]==='rename'||argv[1]==='rm'||argv[1]==='update'))process.stdout.write(JSON.stringify({ok:true}));
  else process.stdout.write(JSON.stringify({ok:true}));
  process.exit(0);
}
let buf=Buffer.alloc(0),framed=false;
const out=(buf)=>process.stdout.write(buf);
const frame=(channel,kind,body)=>{const p=Buffer.from(body),h=Buffer.alloc(9);h.writeUInt32LE(channel,0);h[4]=kind;h.writeUInt32LE(p.length,5);out(Buffer.concat([h,p]))};
const reply=(id,result)=>frame(0,0,JSON.stringify({jsonrpc:'2.0',id,result}));
const hello={generation:1,version:'0.1.22',methods:['terminal.run','terminal.list','terminal.kill','terminal.label','terminal.attach','terminal.keep','doc.get','doc.set','events.subscribe'],features:['automatic_input'],core:{name:'local',id:'c-local'}};
function handle(id,kind,p){
  if(id!==0||kind!==0){log({clientFrame:{id,kind,bytes:p.length}});return}
  const req=JSON.parse(p.toString());log({request:req.method,params:req.params});
  switch(req.method){
    case 'terminal.run': return reply(req.id,{address:'t9'});
    case 'terminal.list': return reply(req.id,{terminals:[{address:'t9',state:'live',labels:{}}]});
    case 'terminal.get': return reply(req.id,{address:'t9',state:'live',labels:{},created_ms:Date.now()-50,finished_ms:0});
    case 'terminal.label': case 'terminal.keep': case 'terminal.kill': return reply(req.id,{ok:true});
    case 'doc.get': return reply(req.id,{version:1,value:{spaces:[]}});
    case 'doc.set': return reply(req.id,{version:req.params.version+1});
    case 'server.status': return reply(req.id,{version:'hc 0.1.22'});
    case 'terminal.attach':{reply(req.id,{channel:1,terminal:req.params.terminal,automatic_input:true});frame(1,0,Buffer.from('\\u001b[31mhi\\u001b[0m'));return}
    case 'events.subscribe':{reply(req.id,{channel:2,seq:1,terminals:[{address:'t9',state:'live',labels:{}}]});setTimeout(()=>frame(2,0,JSON.stringify({jsonrpc:'2.0',method:'event',params:{seq:2,type:'title',terminal:'t9',data:{title:'fake'}}})+'\\n'),5);return}
    default: return reply(req.id,{ok:true});
  }
}
process.stdin.on('data',d=>{
  buf=Buffer.concat([buf,d]);
  if(!framed){const i=buf.indexOf(10);if(i<0)return;const line=buf.subarray(0,i).toString();buf=buf.subarray(i+1);log({hello:JSON.parse(line)});out(Buffer.from(JSON.stringify({jsonrpc:'2.0',id:0,result:hello})+'\\n'));framed=true}
  while(buf.length>=9){const id=buf.readUInt32LE(0),kind=buf[4],n=buf.readUInt32LE(5);if(buf.length<9+n)return;const p=buf.subarray(9,9+n);buf=buf.subarray(9+n);handle(id,kind,p)}
});
process.stdin.on('end',()=>process.exit(0));
`;

async function fakeHc() {
  const dir = await mkdtemp(join(tmpdir(), "herdr-fake-hc-"));
  const exe = join(dir, "hc"),
    log = join(dir, "log.jsonl");
  await writeFile(exe, script);
  await chmod(exe, 0o755);
  const probe = await new Promise<{ e: boolean; out: string; err: string }>((res) =>
    execFile(exe, ["--version"], (error, stdout, stderr) =>
      res({ e: !!error, out: stdout, err: stderr }),
    ),
  );
  if (probe.e || probe.out.trim() !== "hc 0.1.22")
    throw Error("fake hc is not executable: " + JSON.stringify(probe));
  const previous = process.env.FAKE_HC_LOG;
  process.env.FAKE_HC_LOG = log;
  onTestFinished(async () => {
    if (previous === undefined) delete process.env.FAKE_HC_LOG;
    else process.env.FAKE_HC_LOG = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return {
    exe,
    read: async () => {
      try {
        return (await readFile(log, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
  };
}
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test("a spawned fake hc is driven over the real wire: hello, events, attach, doc, run, kill, machines, probes", async () => {
  const { exe, read } = await fakeHc();
  const host = new HerdrHost({ hcPath: exe });
  onTestFinished(() => host.dispose());
  const hello = await host.hello();
  assert.equal(hello.version, "0.1.22");
  const life = new AbortController(),
    it = host.watch(life.signal);
  const baseline = (await it.next()).value;
  assert.deepEqual(
    baseline!.terminals.map((v: any) => v.address),
    ["t9"],
  );
  assert.equal(baseline.docs, true);
  await tick();
  const change = (await it.next()).value;
  assert.equal(change!.terminals[0].title, "fake");
  life.abort();
  await it.return(undefined);

  const ac = new AbortController();
  const link = await host.attach(
    {
      terminal: "t9",
      cols: 80,
      rows: 24,
      display: { fg: "#ffffff", bg: "#000000", cursor: "#ffffff", cell: [8, 16] },
    },
    ac.signal,
  );
  const down = link.output[Symbol.asyncIterator]();
  const first = await down.next();
  assert.equal(first.value.kind, "data");
  assert.equal(Buffer.from(first.value.bytes).toString(), "\u001b[31mhi\u001b[0m");
  link.input(Buffer.from("x"), false);
  link.input(Buffer.from("a"), true);
  link.resize(100, 30);
  link.focus(true);
  link.facts({ fg: "#ffffff", bg: "#000000", cursor: "#ff0000", cell: [9, 18] });
  await tick(60);
  const client = await read();
  assert.deepEqual(
    client
      .filter((r) => r.clientFrame)
      .map((r) => r.clientFrame.kind)
      .filter((k) => [0, 3, 4, 5, 6].includes(k)),
    [0, 6, 3, 4, 5],
  );
  const attach = client.find((r) => r.request === "terminal.attach");
  assert.deepEqual(attach.params.display.cell, [8, 16]);
  ac.abort();
  link.detach();
  await down.return?.(undefined);

  assert.deepEqual(await host.docGet(""), { version: 1, value: { spaces: [] } });
  assert.deepEqual(await host.docSet("", 1, { spaces: [] }), {
    version: 2,
    value: { spaces: [] },
    conflict: false,
  });
  assert.equal(
    await host.run({
      machine: "",
      space: "s1",
      tab: "t1",
      argv: ["claude", "--model", "x"],
      task: "do it",
      cwd: "/tmp/x",
      follow: true,
    }),
    "t9",
  );
  const run = (await read()).filter((r) => r.request === "terminal.run").at(-1);
  assert.deepEqual(run.params.argv.at(-1), "do it");
  assert.equal(run.params.labels["herdr.space"], "s1");
  assert.equal(run.params.cwd, "/tmp/x");
  assert.equal(run.params.keep, true);
  assert.deepEqual(
    await host
      .machines()
      .then((v: { machines: any[] }) => v.machines.map((m) => [m.name, m.state])),
    [["remote", "online"]],
  );
  assert.deepEqual(await host.installedAgents("", ["claude", "codex"]), ["claude"]);
  await host.label("t9", { "herdr.pinned": "1" });
  assert.deepEqual(await host.kill("t9"), { terminals: ["t9"] });
  const log = await read();
  assert.ok(
    log.some((r) => r.request === "terminal.label" && r.params.labels["herdr.pinned"] === "1"),
  );
  assert.ok(log.some((r) => r.request === "terminal.kill" && r.params.terminal === "t9"));
  assert.ok(log.some((r) => r.argv?.[0] === "machine" && r.argv?.[1] === "ls"));
  assert.ok(log.some((r) => r.argv?.[0] === "exec"));
});

test("a fake core that never greets fails the hello with a bounded timeout and reaps the child", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-fake-hc-silent-"));
  const exe = join(dir, "hc");
  await writeFile(
    exe,
    '#!/usr/bin/env node\nif(process.argv[2]==="--version"){process.stdout.write("hc 0.1.22\\n");process.exit(0)}\nprocess.stdin.resume();setTimeout(()=>process.exit(0),10000)\n',
  );
  await chmod(exe, 0o755);
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const host = new HerdrHost({ hcPath: exe, timeoutMs: 150 });
  onTestFinished(() => host.dispose());
  await assert.rejects(host.hello(), /timed out|hello/i);
  await tick(100);
});

test("selecting between two verified fake hc binaries routes hello to the chosen candidate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-fake-hc-pick-"));
  const makeFake = async (name: string, ver: string) => {
    const exe = join(dir, name);
    await writeFile(
      exe,
      `#!/usr/bin/env node
const argv=process.argv.slice(2);
if(argv[0]==='--version'){process.stdout.write('hc ${ver}\\n');process.exit(0)}
let buf=Buffer.alloc(0);
process.stdin.on('data',d=>{
  buf=Buffer.concat([buf,d]);
  const i=buf.indexOf(10);
  if(i<0)return;
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:0,result:{generation:1,version:'${ver}',methods:['terminal.run','terminal.list','terminal.kill','terminal.label','terminal.attach','terminal.keep','doc.get','doc.set','events.subscribe'],features:[],core:{name:'local',id:'c-${ver}'}}})+'\\n');
});
process.stdin.on('end',()=>process.exit(0));
`,
    );
    await chmod(exe, 0o755);
    return exe;
  };
  const a = await makeFake("hc-a", "0.1.21");
  const b = await makeFake("hc-b", "0.1.22");
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const host = new HerdrHost({
    discoverCandidates: async () => ({
      configuredError: null,
      candidates: [
        {
          path: a,
          resolvedPath: a,
          version: "0.1.21",
          source: "path",
          origin: "custom",
          aliases: [],
        },
        {
          path: b,
          resolvedPath: b,
          version: "0.1.22",
          source: "usual",
          origin: "local-bin",
          aliases: [],
        },
      ],
    }),
  });
  onTestFinished(() => host.dispose());
  const list = await host.coreCandidates();
  assert.equal(list.selectedPath, a);
  await host.selectCore(b);
  const hello = await host.hello();
  assert.equal(hello.version, "0.1.22");
});
