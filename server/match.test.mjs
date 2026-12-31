import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("./match.ts", import.meta.url), "utf8");
const {identify, intervals} = await import("data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(source)));

const dev = {host:"devbox",serverId:"remote",project:"demo",agent:"a"};
const row = (start, seconds, data) => ({timestamp:new Date(start).toISOString(),duration:seconds,data});
const w = row(0,100,{app:"Paseo.exe",title:"Task"});
const active = (start, seconds) => row(start,seconds,{status:"not-afk"});
test("remote foreground, clipped to window, cursor, idle and watermark",()=>{
  const index = new Map();
  identify(index,"Task",dev);
  assert.deepEqual(intervals([w,w],[active(50000,80),row(20000,30,{status:"afk"}),active(0,20)],5000,80000,index),
    [{left:5000,right:20000,data:dev},{left:50000,right:80000,data:dev}]);
});
test("same title across hosts stays ambiguous and no title is stored",()=>{
  const index = new Map();
  identify(index,"Task",dev);
  identify(index,"Task",{...dev,host:"local",serverId:"local"});
  const [e] = intervals([w],[active(0,110)],0,110000,index);
  assert.equal(e.data.reason,"ambiguous");
  assert.equal(e.right,100000);
  assert.ok(!JSON.stringify(e).includes("Task"));
});
test("ignore other windows and unknown AFK periods",()=>{
  assert.deepEqual(intervals([w],[],0,1000,new Map()),[]);
  assert.deepEqual(intervals([row(0,10,{app:"other"})],[active(0,10)],0,1000,new Map()),[]);
  assert.equal(intervals([w],[active(0,1)],0,1000,new Map())[0].data.reason,"unmatched");
});
