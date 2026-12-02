import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const api = "http://localhost:3001/api";
const directory = await mkdtemp(join(tmpdir(), "coderevive-worker-test-"));
const password = randomUUID();
let token;
async function request(path, options = {}) {
  const headers = { ...(token && { Authorization: "Bearer " + token }), ...options.headers };
  const response = await fetch(api + path, { ...options, headers });
  if (!response.ok) throw new Error(path + " returned " + response.status + ": " + (await response.text()).slice(0, 300));
  return response;
}
function json(method, body) {
  return { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } };
}
try {
  const registration = await request("/auth/register", json("POST", { email: randomUUID()+"@example.test", password }));
  token = (await registration.json()).token;
  const nested = join(directory,"project");
  await mkdir(nested);
  for (const fail of [false,true]) {
    const scripts = { build: "node build.cjs", test: "node test.cjs" };
    if (fail) delete scripts.build;
    await writeFile(join(nested,"package.json"), JSON.stringify({ name:"worker-verification",version:"1.0.0",scripts }), {mode:0o600});
    await writeFile(join(nested,"build.cjs"), 'require("fs").writeFileSync("result.txt","42");');
    await writeFile(join(nested,"test.cjs"), fail ? 'console.log("CR_TEST_EXIT=0");process.exit(7)' : 'require("assert").equal(require("fs").readFileSync("result.txt","utf8"),"42")');
    const zip = fail ? "fail.zip" : "pass.zip";
    execFileSync("zip",["-qr",zip,"project"],{cwd:directory});
    const form = new FormData();
    form.append("archive",new Blob([await readFile(join(directory,zip))]),zip);
    const project = await (await request("/projects/intake/archive",{method:"POST",body:form})).json();
    const job = await (await request("/projects/"+project.projectId+"/scans",json("POST",{mode:"dynamic"}))).json();
    let scan;
    for (let i=0;i<180;i++) {
      scan=await (await request("/scans/"+job.scanId)).json();
      if (["completed","failed"].includes(scan.status)) break;
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    assert.equal(scan.status,"completed",scan.error);
    const checks=scan.result.checks;
    assert.equal(checks.find(c=>c.id==="build")?.status,fail?"skipped":"passed",JSON.stringify(checks));
    assert.equal(checks.find(c=>c.id==="test")?.exitCode,fail?7:0,JSON.stringify(checks));
    const report=await (await request("/projects/"+project.projectId+"/report.json")).json();
    assert.equal(report.scope.executionPerformed,true);
    assert.deepEqual(report.manifest.execution.lastRun.checks,checks);
    console.log(fail?"Missing build skipped and failing test exit 7 recorded.":"Private nested package built and its artifact passed the project test.");
  }
} finally {
  try { if (token) await request("/account",json("DELETE",{password})); }
  finally { await rm(directory,{recursive:true,force:true}); }
}
