// Run against a fresh temporary vault. Use the same script and Node version for both builds.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VaultManager } from "../dist/vault/layout.js";
import { VaultDb } from "../dist/storage/db.js";
import { copyAssetIntoPack } from "../dist/clean/ingest_plan.js";
import { VaultIndexer } from "../dist/indexers/indexer.js";
import { QueryService } from "../dist/mcp/query_service.js";
import { executeVaultQuery } from "../dist/mcp/server.js";
import { startPanelServer } from "../dist/panel/server.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vault-bench-"));
const vault = new VaultManager(tmp);
const db = new VaultDb(vault.dbPath);
const live = process.argv.includes("--pdf");
const n = 500;
const repeat = (count, f) => Array.from({ length: count }, (_, i) => f(i)).join("\n");
const timed = async (name, run, samples = 0) => {
  const times = [];
  let first;
  for (let i = 0; i <= samples; i++) {
    const start = performance.now();
    const item = await run(i);
    times.push(performance.now() - start);
    if (!i) first = item;
  }
  const cold = times.shift();
  const median = times.sort((a, b) => a - b)[Math.floor(samples / 2)];
  console.log(name, "first_ms", cold.toFixed(3), ...(samples ? ["median_ms", median.toFixed(3), "n", samples] : []));
  return first;
};
let panel;
try {
  vault.createSharedPack({kind:"chip", slug:"f407", name:"F407"});
  vault.createProject({slug:"demo", name:"Demo", uses:{chips:["f407"],components:[]}});
  const dir = category => vault.categoryDir("chip","f407",category);
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-bench-src-"));
  try {
    fs.mkdirSync(path.join(stageDir, "driver"), { recursive: true });
    for (let i = 0; i < n; i++) {
      fs.writeFileSync(
        path.join(stageDir, "driver", "hal_" + i + ".c"),
        repeat(30, j => "void Driver_" + i + "_" + j + "(void) { CommonProbe(); }") +
          (i === 0 ? "\nvoid HAL_SPI_Transfer(void) { SPI1->CR1 = 1; }" : ""),
      );
    }
    const imported = await timed("copy+index", () =>
      copyAssetIntoPack(vault, db, {
        kind: "chip",
        slug: "f407",
        entry: { source: path.join(stageDir, "driver"), category: "sdk", targetRel: "driver" },
      }),
    );
    assert.equal(imported.copied, n);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(dir("example"), "SPI"));
  fs.writeFileSync(path.join(dir("example"),"SPI/main.c"), "int main(void) { HAL_SPI_Transfer(); }");
  fs.writeFileSync(path.join(dir("svd"),"demo.svd"), "<device><name>Demo</name><peripherals>" +
    repeat(80, i => "<peripheral><name>SPI" + (i+1) + "</name><registers>" +
      repeat(50, j => "<register><name>CR" + (j+1) + "</name><addressOffset>" + j*4 + "</addressOffset></register>") +
      "</registers></peripheral>") + "</peripherals></device>");
  const indexer = new VaultIndexer(vault,db);
  await timed("rebuild", () => indexer.indexAll({force:true}));
  await timed("unchanged", () => indexer.indexAll(), 5);
  const stats = db.getStats();
  console.log(process.version, stats.assets, "assets", stats.symbols, "symbols", stats.registers, "registers");
  assert.equal(stats.registers,4000);
  assert.equal(stats.symbols,15002);
  const qs = new QueryService(vault,db,{project:"demo"});
  const query = args => executeVaultQuery(qs, args);
  const check = (name,args,needle,rounds=25) => timed(name, async i => {
    const result = await query(typeof args === "function" ? args(i) : args);
    assert.ok(result.text.includes(typeof needle === "function" ? needle(i) : needle),result.text.slice(0,300));
    return result;
  },rounds);
  await check("overview",{action:"overview"},"15002 symbols");
  await check("symbol",{action:"symbol",query:"Driver_23_3"},"Driver_23_3");
  await check("code-common",{action:"code",query:"CommonProbe",limit:5},"CommonProbe();");
  await check("code-rare",{action:"code",query:"HAL_SPI_Transfer"},"HAL_SPI_Transfer();");
  await check("related-distinct", i=>({action:"related",query:"Driver_"+i+"_3"}),i=>"hal_"+i+".c");
  await check("register-distinct", i=>({action:"related",query:"SPI"+(i+1)+".CR2"}),i=>"SPI"+(i+1)+".CR2 ·");
  const args = {action:"related",peripheral:"SPI1",register:"CR1"};
  await check("related",args,"SPI/main.c");
  panel = await startPanelServer({vault,port:0});
  const post = async (params = args) => {
    const result = await fetch(panel.url+"/api/query",{method:"POST", headers:{"content-type":"application/json"},
      body:JSON.stringify({tool:"vault_query",params:{...params,project:"demo"}})});
    assert.equal(result.status,200);
    const data = await result.json();
    if (params === args) assert.match(data.text,/SPI\/main.c/);
    return data.text;
  };
  await timed("panel-related",() => post(),15);
  if (live) {
    fs.copyFileSync(new URL("../tests/fixtures/manuals/RM9001_RevA.pdf",import.meta.url),path.join(dir("pdf"),"RM9001_RevA.pdf"));
    indexer.indexAll();
    let expected;
    await timed("panel-related-pdf",async () => {
      const text = await post();
      assert.match(text,/PDF 第 2 页/);
      assert.match(text,/4.2 SPI control register/);
      expected ??= text;
      assert.equal(text,expected);
    },5);
    await timed("panel-other-terms", async i => {
      const query = ["serial","interface","fictional","device"][i];
      const text = await post({action:"manual",query,limit:1});
      assert.match(text,/PDF 第 2 页/);
      assert.ok(text.includes("命中 "+query),text);
    },3);
  }
  await timed("source-short", i => {
    const result = qs.readSource({ ref: "hal_" + i + ".c:3-3" });
    assert.ok(result.text.includes("Driver_" + i + "_2("));
    assert.ok(!result.text.includes("Driver_" + i + "_3("));
  }, 25);
} finally {
  await panel?.close();
  db.close();
  fs.rmSync(tmp,{recursive:true,force:true});
}
