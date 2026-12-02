import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { redactSensitiveText } from "./retrieval.js";

export type ExecutionCheck = {
  id: "archive" | "dependency-install" | "build" | "test";
  status: "passed" | "failed" | "skipped" | "blocked";
  detail: string; exitCode?: number; durationMs?: number; output?: string;
};
export type ExecutionResult = {
  worker: "lima-gvisor"; startedAt: string; finishedAt: string; snapshot: string;
  checks: ExecutionCheck[];
  sandbox: { runtime: "runsc"; network: "none"; user: "node"; readOnlyRoot: true; memory: "768m"; cpu: 1; processLimit: 128 };
};
const image = "node@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c";
const instance = () => process.env.HARDENED_WORKER_INSTANCE || "coderevive-worker";

function invoke(binary: string, args: string[], timeoutMs = 30_000) {
  return new Promise<{exitCode:number; output:string; durationMs:number; timedOut:boolean}>((resolve, reject) => {
    const start = Date.now();
    const child = spawn(binary, args, { stdio:["ignore","pipe","pipe"] });
    let output = "", timedOut = false;
    const collect = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_384); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => {
      clearTimeout(timer);
      resolve({exitCode:code ?? 1, output:redactSensitiveText(output), durationMs:Date.now()-start, timedOut});
    });
  });
}
const guest = (...args:string[]) => invoke("limactl", ["shell","--workdir=/tmp",instance(),...args], 75_000);
async function requireSuccess(result: ReturnType<typeof invoke>, message: string) {
  const completed = await result;
  if (completed.timedOut || completed.exitCode !== 0) throw new Error(message);
}
export async function localHardenedWorkerReady() {
  try {
    const result = await invoke("limactl", ["shell","--workdir=/tmp",instance(),"sudo","docker","info","--format","{{.Runtimes.runsc.Path}}"], 5000);
    return !result.exitCode && result.output.trim().endsWith("runsc");
  } catch { return false; }
}
async function packageRoot(workspace:string) {
  let current = workspace;
  for (let depth=0; depth<8; depth++) {
    const entries = await readdir(current, {withFileTypes:true});
    if (entries.some(entry => entry.isFile() && entry.name === "package.json")) return current;
    const dirs = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "__MACOSX");
    if (dirs.length !== 1) break;
    current = join(current, dirs[0].name);
  }
  throw new Error("No unambiguous npm package root was found in the project.");
}
export async function runHardenedExecution(workspace:string):Promise<ExecutionResult> {
  const packageDir = await packageRoot(workspace);
  const pkg = JSON.parse(await readFile(join(packageDir,"package.json"),"utf8"));
  const local = await mkdtemp(join(tmpdir(),"coderevive-snapshot-"));
  const name = "coderevive-" + randomUUID();
  const dir = "/tmp/" + name;
  const archive = join(local,"source.tar.gz");
  const startedAt = new Date().toISOString();
  const checks:ExecutionCheck[] = [];
  try {
    await requireSuccess(invoke("tar",["-czf",archive,"--exclude=.git","--exclude=node_modules","--exclude=.env*","--exclude=.npmrc","--exclude=*.pem","--exclude=*.key","-C",packageDir,"."]), "Could not snapshot the current project.");
    if ((await stat(archive)).size > 64*1024*1024) throw new Error("Worker archive exceeds 64 MiB.");
    const snapshot = createHash("sha256").update(await readFile(archive)).digest("hex");
    await requireSuccess(guest("mkdir","-m","700",dir), "Could not prepare the worker directory.");
    await requireSuccess(invoke("limactl",["copy","--backend=scp",archive,instance()+":"+dir+"/source.tgz"],60_000), "Could not transfer the snapshot.");
    // The guest directory stays private. Only the archive is mounted in the container.
    await requireSuccess(guest("chmod","0444",dir+"/source.tgz"), "Could not set snapshot permissions.");
    await requireSuccess(guest("sudo","docker","run","-d","--rm","--pull=never","--name",name,"--runtime=runsc","--network=none","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges","--pids-limit=128","--memory=768m","--cpus=1","--log-driver=none","--user=node:node","--tmpfs","/workspace:rw,nosuid,nodev,size=384m,uid=1000,gid=1000,mode=0700","--tmpfs","/tmp:rw,nosuid,nodev,size=64m","--env","HOME=/tmp","--mount","type=bind,src="+dir+"/source.tgz,dst=/source.tgz,readonly","--workdir=/workspace",image,"sleep","180"),"Could not start the isolated Node container.");
    const execute = (...args:string[]) => guest("sudo","docker","exec",name,...args);
    await requireSuccess(execute("tar","-xzf","/source.tgz"),"Could not unpack the snapshot into the bounded workspace.");
    checks.push({id:"archive",status:"passed",detail:"Current working copy unpacked inside gVisor."});
    const dependencies = ["dependencies","devDependencies","optionalDependencies"].some(key=>Object.keys(pkg[key] ?? {}).length);
    checks.push({id:"dependency-install",status:dependencies?"blocked":"skipped",detail:dependencies?"Offline worker has no dependency cache.":"No dependencies declared."});
    for (const id of ["build","test"] as const) {
      if (typeof pkg.scripts?.[id] !== "string" || !pkg.scripts[id].trim()) {
        checks.push({id,status:"skipped",detail:"No "+id+" script declared."});
        continue;
      }
      const result = await execute("timeout","60","npm","run",id);
      const passed = !result.timedOut && result.exitCode === 0;
      checks.push({id,status:passed?"passed":"failed",detail:"npm run "+id+" exited with "+result.exitCode+".",exitCode:result.exitCode,durationMs:result.durationMs,output:result.output});
      if (result.timedOut || result.exitCode===124) break;
    }
    return {worker:"lima-gvisor",snapshot,startedAt,finishedAt:new Date().toISOString(),checks,sandbox:{runtime:"runsc",network:"none",user:"node",readOnlyRoot:true,memory:"768m",cpu:1,processLimit:128}};
  } finally {
    await guest("sudo","docker","rm","-f",name).catch(()=>undefined);
    await guest("rm","-rf","--",dir).catch(()=>undefined);
    await rm(local,{recursive:true,force:true});
  }
}
