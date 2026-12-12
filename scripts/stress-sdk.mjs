// Read an installed ESP-IDF tree via a local binding. Never write to the SDK.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { VaultManager } from "../dist/vault/layout.js";
import { startPanelServer } from "../dist/panel/server.js";

const root = process.argv[2] || process.env.IDF_PATH;
if (!root) throw new Error("Pass an ESP-IDF root or set IDF_PATH.");
const sdk = path.resolve(root, "components");
const cmake = fs.readFileSync(path.resolve(root,"tools/cmake/version.cmake"), "utf8");
const version = ["MAJOR","MINOR","PATCH"].map(k => cmake.match(new RegExp("IDF_VERSION_"+k+" +([0-9]+)"))?.[1]).join(".");
assert.ok(fs.statSync(sdk).isDirectory());
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"vault-esp-test-"));
const vault = new VaultManager(tmp);
let panel;
const report = (name, data) => console.log(name,JSON.stringify(data));
const summary = values => {
  const sorted = values.slice().sort((a,b) => a-b);
  const percentile = p => +sorted[Math.ceil(sorted.length*p)-1].toFixed(2);
  return { samples:values.length, medianMs:percentile(.5), p95Ms:percentile(.95), maxMs:percentile(1) };
};
const request = async (route, payload) => {
  const res = await fetch(panel.url+"/api/"+route, payload && {method:"POST",
    headers:{"Content-Type":"application/json"}, body: JSON.stringify(payload)});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
};
try {
  vault.createProject({slug:"esp",name:"Test",localAssets:{sdk:[sdk]}});
  panel = await startPanelServer({vault,port:0});
  report("start",{version,node:process.version});
  const times = [];
  const t = performance.now();
  let done = false;
  let rss = 0;
  const probe = async () => {
    let nextReport = t + 30_000;
    while (!done) {
      const start = performance.now();
      const status = await request("index/status");
      if (status.active && !done) times.push(performance.now()-start);
      rss = Math.max(rss,process.memoryUsage.rss());
      if (performance.now() >= nextReport) {
        report("progress",{elapsedSeconds: Math.round((performance.now()-t)/1000), samples: times.length,
          rssMiB: Math.round(process.memoryUsage.rss()/1048576)});
        nextReport += 30_000;
      }
      await delay(200);
    }
  };
  const monitor = probe();
  const cold = await request("index",{}).finally(() => {done = true;});
  const coldMs = performance.now()-t;
  await monitor;
  report("cold",{coldMs, files:cold.totalIndexedAssets, warnings:cold.warnings.length,
    peakSampledRssMiB: Math.round(rss/1048576), status:times.length ? summary(times) : null});
  if (cold.warnings.length) report("warnings",cold.warnings.slice(0,3).map(w=>w.replaceAll(sdk,"<components>")));
  assert.ok(times.length);
  const overview = await request("overview");
  report("assets",overview.stats);
  const query = "spi_bus_initialize";
  const expected = new Map();
  for (const action of ["symbol","related","code"]) {
    const samples = [];
    for (let i=0;i<11;i++) {
      const start = performance.now();
      const data = await request("query",{tool:"vault_query",params:{project:"esp",action,query,limit:5}});
      samples.push(performance.now()-start);
      assert.ok(data.meta.resultCount > 0 && data.text.includes(query), data.text.slice(0,200));
      if (!i) expected.set(action,data.text);
      if (action === "related") {
        const link = data.meta.related.links.find(l=>l.line && l.ref.includes("spi_common.c:"));
        assert.ok(link, data.text.slice(0,600));
        if (!i) {
          const read = await request("query",{tool:"vault_read",params:{project:"esp",ref:link.ref}});
          assert.ok(read.text.includes(query),read.text);
          report("source",link.ref);
        }
      }
    }
    report(action,{firstMs:samples.shift(),...summary(samples)});
  }
  const start = performance.now();
  const again = await request("index",{});
  report("refresh",{ms:performance.now()-start,skipped:again.totalSkippedAssets,changed:again.totalIndexedAssets});
  assert.equal(again.totalSkippedAssets,cold.totalIndexedAssets);
  assert.equal(again.totalIndexedAssets,0);
  assert.equal(cold.warnings.length,0);
  await panel.close();
  panel = await startPanelServer({vaultDir:tmp,port:0});
  for (const [action,text] of expected) {
    const start = performance.now();
    const data = await request("query",{tool:"vault_query",params:{project:"esp",action,query,limit:5}});
    assert.equal(data.text,text);
    report("reopened-"+action,{ms:performance.now()-start});
  }
  const deep = await request("query",{tool:"vault_query",params:{project:"esp",action:"related",query,depth:3,limit:10}});
  assert.ok(deep.text.length<=4000 && deep.meta.resultCount>0);
  report("depth3",{results:deep.meta.resultCount, chars:deep.text.length, paths:deep.meta.related.links.filter(l=>l.via?.length).length});
} finally {
  await panel?.close();
  fs.rmSync(tmp,{recursive:true,force:true});
}
