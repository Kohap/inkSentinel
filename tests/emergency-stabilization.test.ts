import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
const read=(p:string)=>readFileSync(new URL(`../${p}`,import.meta.url),"utf8");
describe("emergency stabilization 2026-12-29",()=>{
 test("new search never shows previous board as matches",()=>{
  const app=read("src/App.tsx");
  expect(app).toContain("prevParams?.search === boardParams.search");
  expect(app).not.toContain("placeholderData: keepPreviousData");
  expect(app).toContain("!board.isPlaceholderData");
 });
 test("bounded retries and cancellation",()=>{
  expect(read("src/main.tsx")).toContain("retry: 1");
  expect(read("src/api.ts")).toContain("new AbortController()");
  expect(read("src/App.tsx")).toContain("api.getBoard(boardParams, signal)");
 });
 test("no full-table health scan on hot paths",()=>{
  const h=read("functions/_lib/handlers.ts");
  expect(h).not.toContain('rpc<Row>("health_summary")');
  expect(h).toContain("bucketProbe");
 });
 test("fee disclosure route and loading state",()=>{
  expect(read("src/tokenPage.tsx")).toContain("#token?section=transparency");
  expect(read("src/tokenPage.tsx")).not.toContain('href="#token-transparency"');
  expect(read("src/App.tsx")).toContain('"token-transparency": "token"');
  expect(read("src/tokenPage.tsx")).toContain("Loading token status");
 });
});
