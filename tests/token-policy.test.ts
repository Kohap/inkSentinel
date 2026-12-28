import { describe, expect, test } from "bun:test";
import { TOKEN_PROPOSAL, checkPolicyBalance, genesisMatchesProposal, reviewPolicy, wholeToBaseUnits } from "../functions/_lib/token-policy";
import { PENDING_TOKEN_RECORD, publicTokenView, validateRecord } from "../functions/_lib/token-staging";
const samples=(n:number)=>Array(30).fill(BigInt(n));
describe("token policy revision 3 proposal",()=>{
 test("pending rev3, proposal separate, all switches off",()=>{
  expect(PENDING_TOKEN_RECORD.revision).toBe(3);
  expect(TOKEN_PROPOSAL).toMatchObject({includedReportsPerWindow:1,windowSeconds:2592000,orderMaxSeconds:600});
  expect(PENDING_TOKEN_RECORD.reportMode).toBe("off");
  expect(PENDING_TOKEN_RECORD.reportContract).toBeNull();
  expect(PENDING_TOKEN_RECORD.proposal).toEqual(TOKEN_PROPOSAL);
  expect(PENDING_TOKEN_RECORD.minimumBaseUnits).toBeNull();
  expect(Object.values(PENDING_TOKEN_RECORD.switches).every(x=>x===false)).toBe(true);
  expect(validateRecord(PENDING_TOKEN_RECORD)).toEqual([]);
  expect(publicTokenView(PENDING_TOKEN_RECORD).minimumBaseUnits).toBeNull();
 });
 test("boundaries 24999/25000/25249/25250 and 30000=20",()=>{
  expect(checkPolicyBalance(24999n,0).meetsMinimum).toBe(false);
  expect(checkPolicyBalance(24999n,0).shortfallBaseUnits).toBe(1n);
  expect(checkPolicyBalance(25000n,0).meetsMinimum).toBe(true);
  expect(checkPolicyBalance(25249n,0).enoughForOne).toBe(false);
  expect(checkPolicyBalance(25249n,0).shortfallForOneBurnBaseUnits).toBe(1n);
  expect(checkPolicyBalance(25250n,0).enoughForOne).toBe(true);
  expect(checkPolicyBalance(30000n,0).maxReports).toBe(20n);
  for(const d of [6,18]){const h=wholeToBaseUnits(25000n,d),b=wholeToBaseUnits(250n,d);
   expect(checkPolicyBalance(h-1n,d).meetsMinimum).toBe(false);
   expect(checkPolicyBalance(h+b,d).enoughForOne).toBe(true);}
 });
 test("genesis mismatch blocks",()=>{
  expect(TOKEN_PROPOSAL.extraHookTaxBps).toBe(200);
  expect(genesisMatchesProposal({supplyWholeTokens:1000000000n,teamBps:0,devBuyWholeTokens:0n,extraHookTaxBps:200})).toBe(true);
  expect(genesisMatchesProposal({supplyWholeTokens:1000000000n,teamBps:0,devBuyWholeTokens:0n,extraHookTaxBps:0})).toBe(false);
  expect(genesisMatchesProposal({supplyWholeTokens:999999999n,teamBps:0,devBuyWholeTokens:0n,extraHookTaxBps:200})).toBe(false);
  expect(genesisMatchesProposal({supplyWholeTokens:1000000000n,teamBps:0,devBuyWholeTokens:1n,extraHookTaxBps:200})).toBe(false);
 });
 test("30d review reduce-only, bad data holds, no zero",()=>{
  expect(reviewPolicy(samples(1000000),true).status).toBe("hold");
  const r=reviewPolicy(samples(5000000),true);
  expect(r).toMatchObject({status:"propose",hold:5000n,burn:50n,autoApply:false,noticeDays:7});
  expect(reviewPolicy(samples(5000000),false).status).toBe("hold");
  expect(reviewPolicy(samples(5000000).slice(1),true).status).toBe("hold");
  expect(reviewPolicy(samples(250000001),true).reason).toBe("manual review required");
  const cur={hold:1000n,burn:10n}; expect(reviewPolicy(samples(1000000),true,cur).hold).toBe(1000n);
 });
});
