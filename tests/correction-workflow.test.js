import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {catalogueWithExtra} from '../market/catalog.js';
import {fingerprint} from '../market/allocation.js';
import {openLedger} from '../market/ledger.js';
import {dispatchSheet,replacementSheet} from '../market/manifest.js';
import {build,initialChunks} from '../ops/build.js';
import {startMarket} from '../market/http.js';

const cornPickup = (day, quantity=6, destination='expo') =>
  ({destination,day,lines:[{sku:'corn',quantity}]});

function command(ledger, requestId, pickup) {
  return {requestId,pickup,proof:ledger.price(pickup).proof};
}

async function workFile(t, name='orders.json') {
  const folder = await mkdtemp(join(tmpdir(),'harvest-correction-tests-'));
  t.after(() => rm(folder,{recursive:true,force:true}));
  return join(folder,name);
}

async function project(t) {
  const root = await mkdtemp(join(tmpdir(),'harvest-correction-http-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const manifest = await build(root);
  const archive = join(root,'data','orders.json');
  const server = await startMarket(root,{archive});
  t.after(() => server.close());
  return {server,manifest,root,archive};
}

function post(server,path,data) {
  return fetch(server.url+path,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify(data)});
}

test('更正后到期日仍满足到货售卖期时，订货行保持可履行且不产生补配',async () => {
  const store = await openLedger(catalogueWithExtra(0));
  const input = command(store,'corn-ok-day0',cornPickup(0,6));
  const receipt = await store.confirm(input);
  assert.deepEqual(receipt.lines[0].lots.map(l => [l.id,l.quantity]),[['corn-early',6]]);
  await store.addCorrection({id:'corr-ok',lot:'corn-early',expiry:3,note:'标签复核'});
  const view = store.orderView('corn-ok-day0').review;
  assert.equal(view.state,'ORIGINAL_OK');
  const line = view.lines[0];
  assert.equal(line.status,'OK');
  assert.equal(line.affectedQuantity,0);
  assert.deepEqual(line.parcels[0],{
    lot:'corn-early',quantity:6,labelExpiry:4,effectiveExpiry:3,requiredExpiry:3,
    corrected:true,ok:true,
  });
  assert.equal(view.proposal,null);
  assert.deepEqual((await store.replacementsFor('corn-ok-day0')).results,[]);
  const board = store.correctionBoard();
  assert.equal(board.batches.find(b => b.id==='corn-early').effectiveExpiry,3);
  assert.equal(board.orders[0].state,'ORIGINAL_OK');
});

test('更正确实失效时给出合格补配方案，接受后扣减候选库存且重试不重复扣',async () => {
  const store = await openLedger(catalogueWithExtra(0));
  const input = command(store,'corn-bad-day1',cornPickup(1,6));
  await store.confirm(input);
  await store.addCorrection({id:'corr-bad',lot:'corn-early',expiry:3,note:''});
  const view = store.orderView('corn-bad-day1').review;
  assert.equal(view.state,'PENDING');
  const line = view.lines[0];
  assert.equal(line.status,'AFFECTED');
  assert.equal(line.affectedQuantity,6);
  assert.equal(line.parcels[0].ok,false);
  assert.equal(line.parcels[0].requiredExpiry,4);
  assert.equal(view.proposal.feasible,true);
  assert.match(view.proposal.proof,/^[0-9a-f]{64}$/);
  assert.deepEqual(view.proposal.lines[0].allocation,[
    {id:'corn-late',quantity:6,expiry:9},
  ]);
  assert.ok(view.proposal.lines[0].candidates.some(c => c.id==='corn-late' && c.quantity===8));

  const payload = {id:'repl-1',requestId:'corn-bad-day1',proof:view.proposal.proof};
  const accepted = await store.acceptReplacement(payload);
  assert.equal(accepted.repeated,false);
  assert.equal(accepted.number,'order-1');
  assert.deepEqual(accepted.lines[0].allocations,[{id:'corn-late',quantity:6,expiry:9}]);
  assert.deepEqual(accepted.correctionIds,['corr-bad']);
  assert.deepEqual(store.inspect('corn').lots.map(row => row.quantity),[0,2]);

  const repeat = await store.acceptReplacement(payload);
  assert.equal(repeat.repeated,true);
  assert.equal(repeat.id,'repl-1');
  assert.deepEqual(store.inspect('corn').lots.map(row => row.quantity),[0,2]);

  await assert.rejects(store.acceptReplacement({...payload,proof:'0'.repeat(64)}),
    error => {
      assert.equal(error.status,409);
      assert.equal(error.code,'REPLACEMENT_REUSED');
      return true;
    });
  const again = await store.acceptReplacement({id:'repl-1',requestId:'corn-bad-day1',
    proof:view.proposal.proof});
  assert.equal(again.repeated,true);

  const after = store.orderView('corn-bad-day1').review;
  assert.equal(after.state,'REPLACED');
  assert.equal(after.replacement.id,'repl-1');
  assert.equal(after.replacement.lines[0].allocations[0].id,'corn-late');
  // 原确认凭据与原供货批次不被改写。
  assert.equal(store.lookup('corn-bad-day1').lines[0].lots[0].id,'corn-early');
  const originalSheet = dispatchSheet(store.lookup('corn-bad-day1'));
  assert.match(originalSheet,/corn-early/);
  assert.doesNotMatch(originalSheet,/corn-late/);
  const sheet = replacementSheet(store.lookup('corn-bad-day1'),store.latestReplacement('corn-bad-day1'));
  assert.match(sheet,/补配供货确认/);
  assert.match(sheet,/corn-late/);
  assert.match(sheet,/corn-early/);
});

test('候选批次被别单耗尽后旧方案指纹被拒，重算无方案则单据保持待处理',async () => {
  const store = await openLedger(catalogueWithExtra(0));
  await store.confirm(command(store,'bad-a',cornPickup(1,6)));
  await store.addCorrection({id:'corr-a',lot:'corn-early',expiry:3,note:''});
  const proposal = store.orderView('bad-a').review.proposal;
  assert.deepEqual(proposal.lines[0].allocation,[{id:'corn-late',quantity:6,expiry:9}]);

  // 别单把 corn-late 整批占用。
  await store.confirm(command(store,'other-b',cornPickup(1,8)));
  assert.deepEqual(store.inspect('corn').lots.map(row => row.quantity),[0,0]);

  await assert.rejects(store.acceptReplacement({id:'repl-stale',requestId:'bad-a',
    proof:proposal.proof}),error => {
    assert.equal(error.status,409);
    assert.equal(error.code,'REPLACEMENT_CHANGED');
    assert.equal(error.detail.feasible,false);
    assert.equal(error.detail.lines[0].available,0);
    return true;
  });
  assert.deepEqual(store.inspect('corn').lots.map(row => row.quantity),[0,0]);
  const view = store.orderView('bad-a').review;
  assert.equal(view.state,'PENDING');
  assert.equal(view.proposal.feasible,false);
  assert.equal(view.proposal.proof,null);
  assert.deepEqual((await store.replacementsFor('bad-a')).results,[]);
  assert.equal(store.lookup('bad-a').number,'order-1');
});

test('别单部分占用候选后，按当前库存重算的同量方案仍可接受并准确扣减',async () => {
  const store = await openLedger(catalogueWithExtra(0));
  await store.confirm(command(store,'bad-c',cornPickup(1,6)));
  await store.addCorrection({id:'corr-c',lot:'corn-early',expiry:3,note:''});
  const proof = store.orderView('bad-c').review.proposal.proof;
  // 别单先取走 2 盒 corn-late，剩余 6 盒仍恰好覆盖补配量。
  await store.confirm(command(store,'other-c',cornPickup(1,2)));
  assert.deepEqual(store.inspect('corn').lots.map(row => row.quantity),[0,6]);
  const accepted = await store.acceptReplacement({id:'repl-c',requestId:'bad-c',proof});
  assert.equal(accepted.repeated,false);
  assert.deepEqual(store.inspect('corn').lots.map(row => row.quantity),[0,0]);
});

test('更正覆盖整个冷藏温层时所有冷藏行受影响，常温行仍照原安排',async () => {
  const store = await openLedger(catalogueWithExtra(0));
  await store.confirm(command(store,'cold-corn',cornPickup(1,4)));
  const white = {destination:'expo',day:2,lines:[{sku:'white-corn',quantity:3}]};
  await store.confirm(command(store,'cold-white',white));
  const oat = {destination:'expo',day:1,lines:[{sku:'oat',quantity:2}]};
  await store.confirm(command(store,'warm-oat',oat));
  for (const [id,lot,expiry] of [
    ['corr-e','corn-early',1],['corr-l','corn-late',1],['corr-w','white-new',2],
  ]) {
    await store.addCorrection({id,lot,expiry,note:'温层复核'});
  }
  const board = store.correctionBoard();
  const byId = Object.fromEntries(board.orders.map(order => [order.requestId,order]));
  assert.equal(byId['cold-corn'].state,'PENDING');
  assert.equal(byId['cold-corn'].lines[0].proposal.feasible,false);
  assert.equal(byId['cold-white'].state,'PENDING');
  assert.equal(byId['cold-white'].lines[0].proposal.feasible,false);
  assert.equal(byId['warm-oat'].state,'ORIGINAL_OK');
  assert.equal(byId['warm-oat'].lines[0].parcels[0].lot,'oat-early');
  // 三个更正都在记录中，批次看板反映最新有效到期日。
  assert.equal(board.corrections.length,3);
  assert.equal(board.batches.find(b => b.id==='white-new').effectiveExpiry,2);
});

test('重启后更正记录、原供货清单与补配结果分别可查，重复接受不写盘',async t => {
  const file = await workFile(t);
  const first = await openLedger(catalogueWithExtra(0),{file});
  await first.confirm(command(first,'persist-bad',cornPickup(1,6)));
  await first.addCorrection({id:'corr-p',lot:'corn-early',expiry:3,note:''});
  const proof = first.orderView('persist-bad').review.proposal.proof;
  const accepted = await first.acceptReplacement({id:'repl-p',requestId:'persist-bad',proof});
  const raw = await readFile(file,'utf8');
  const document = JSON.parse(raw);
  assert.equal(document.schema,2);
  assert.equal(document.entries.length,1);
  assert.equal(document.corrections.length,1);
  assert.equal(document.replacements.length,1);
  assert.equal(document.digest,
    fingerprint({entries:document.entries,corrections:document.corrections,
      replacements:document.replacements}));

  const restarted = await openLedger(catalogueWithExtra(0),{file});
  assert.equal(restarted.correctionBoard().corrections[0].expiry,3);
  const view = restarted.orderView('persist-bad').review;
  assert.equal(view.state,'REPLACED');
  assert.deepEqual(view.replacement.lines[0].allocations,accepted.lines[0].allocations);
  assert.deepEqual(restarted.inspect('corn').lots.map(row => row.quantity),[0,2]);
  const recovered = await restarted.replacementsFor('persist-bad');
  assert.equal(recovered.results.length,1);
  assert.equal(recovered.results[0].id,'repl-p');
  const original = dispatchSheet(restarted.lookup('persist-bad'));
  assert.match(original,/corn-early/);
  assert.doesNotMatch(original,/corn-late/);
  const supplement = replacementSheet(restarted.lookup('persist-bad'),
    restarted.latestReplacement('persist-bad'));
  assert.match(supplement,/corn-late/);

  const retry = await restarted.acceptReplacement({id:'repl-p',requestId:'persist-bad',proof});
  assert.equal(retry.repeated,true);
  assert.equal(await readFile(file,'utf8'),raw);
});

test('schema 1 旧存档可迁移回放，原有确认凭据不失效',async t => {
  const file = await workFile(t,'legacy.json');
  const seed = await openLedger(catalogueWithExtra(0),{file});
  await seed.confirm(command(seed,'legacy-order',cornPickup(0,2)));
  const document = JSON.parse(await readFile(file,'utf8'));
  const legacy = {schema:1,foundation:document.foundation,entries:document.entries,
    digest:fingerprint(document.entries)};
  await writeFile(file,JSON.stringify(legacy)+'\n');
  const restored = await openLedger(catalogueWithExtra(0),{file});
  assert.equal(restored.lookup('legacy-order').number,'order-1');
  assert.deepEqual(restored.inspect('corn').lots.map(row => row.quantity),[4,8]);
  assert.equal(restored.correctionBoard().corrections.length,0);
});

test('HTTP 更正台、影响数据、补配接受与两类下载清单端到端一致',async t => {
  const {server,manifest} = await project(t);
  const home = await fetch(server.url+'/');
  const homeHtml = await home.text();
  assert.match(homeHtml,/<h1>农品订货台/);
  assert.ok(homeHtml.includes('href="/corrections"'));
  assert.ok(homeHtml.includes(manifest.entry));
  assert.ok(!homeHtml.includes(manifest.entries.correction));

  const page = await fetch(server.url+'/corrections');
  assert.equal(page.status,200);
  assert.match(page.headers.get('content-type'),/text\/html/);
  const consoleHtml = await page.text();
  assert.match(consoleHtml,/<title>场务批次到期更正台<\/title>/);
  assert.ok(consoleHtml.includes(manifest.entries.correction));
  assert.ok(!consoleHtml.includes(manifest.entry));
  const toolAsset = await fetch(server.url+'/assets/'+manifest.entries.correction);
  assert.equal(toolAsset.status,200);
  assert.match(toolAsset.headers.get('content-type'),/text\/javascript/);

  const pickup = cornPickup(1,6);
  const quote = await (await post(server,'/api/quote',pickup)).json();
  assert.equal(quote.ready,true);
  const created = await post(server,'/api/orders',{requestId:'http-corn',proof:quote.proof,pickup});
  assert.equal(created.status,201);

  const board0 = await (await fetch(server.url+'/api/corrections')).json();
  assert.equal(board0.corrections.length,0);
  assert.equal(board0.batches.length,8);
  assert.equal(board0.orders.length,1);

  const badExpiry = await post(server,'/api/corrections',{id:'corr-bad-http',lot:'corn-early',expiry:999});
  assert.equal(badExpiry.status,400);
  assert.equal((await badExpiry.json()).code,'INVALID_INPUT');

  const correction = await post(server,'/api/corrections',
    {id:'corr-http',lot:'corn-early',expiry:3,note:'发运前复核'});
  assert.equal(correction.status,201);
  assert.equal((await correction.json()).id,'corr-http');
  const correctionRetry = await post(server,'/api/corrections',
    {id:'corr-http',lot:'corn-early',expiry:3,note:'发运前复核'});
  assert.equal(correctionRetry.status,200);
  assert.equal((await correctionRetry.json()).repeated,true);

  const orderResponse = await fetch(server.url+'/api/order/http-corn');
  const orderView = await orderResponse.json();
  assert.equal(orderView.review.state,'PENDING');
  assert.equal(orderView.review.proposal.feasible,true);

  const missingSheet = await fetch(server.url+'/api/replacement-sheet/http-corn');
  assert.equal(missingSheet.status,404);
  assert.equal((await missingSheet.json()).code,'REPLACEMENT_MISSING');

  const accept = await post(server,'/api/replacements',{id:'repl-http',requestId:'http-corn',
    proof:orderView.review.proposal.proof});
  assert.equal(accept.status,201);
  const acceptedBody = await accept.json();
  assert.equal(acceptedBody.repeated,false);
  const acceptRetry = await post(server,'/api/replacements',{id:'repl-http',requestId:'http-corn',
    proof:orderView.review.proposal.proof});
  assert.equal(acceptRetry.status,200);
  assert.equal((await acceptRetry.json()).repeated,true);

  const results = await (await fetch(server.url+'/api/replacement/http-corn')).json();
  assert.equal(results.results.length,1);
  assert.equal(results.results[0].id,'repl-http');

  const replacementSheetResponse = await fetch(server.url+'/api/replacement-sheet/http-corn');
  assert.equal(replacementSheetResponse.status,200);
  assert.equal(replacementSheetResponse.headers.get('content-disposition'),
    'attachment; filename="order-1-replacement.csv"');
  const replacementCsv = await replacementSheetResponse.text();
  assert.match(replacementCsv,/补配供货确认/);
  assert.match(replacementCsv,/corn-late/);
  assert.match(replacementCsv,/corn-early/);

  const packing = await fetch(server.url+'/api/packing/http-corn');
  assert.equal(packing.headers.get('content-disposition'),'attachment; filename="order-1.csv"');
  const packingCsv = await packing.text();
  assert.match(packingCsv,/corn-early/);
  assert.doesNotMatch(packingCsv,/corn-late/);

  // 旧指纹在补配扣减后不能再次确认。
  const stale = await post(server,'/api/replacements',{id:'repl-stale-http',requestId:'http-corn',
    proof:orderView.review.proposal.proof});
  assert.equal(stale.status,409);
  assert.equal((await stale.json()).code,'REPLACEMENT_CHANGED');

  assert.deepEqual(server.ledger.state(),{orders:1});
});

test('单复数与补配别名路由指向同一办理能力',async t => {
  const {server} = await project(t);
  const pickup = cornPickup(1,6);
  const quote = await (await post(server,'/api/quote',pickup)).json();
  await post(server,'/api/orders',{requestId:'alias-corn',proof:quote.proof,pickup});

  const board = await fetch(server.url+'/api/correction');
  assert.equal(board.status,200);
  assert.equal((await board.json()).corrections.length,0);

  const correction = await post(server,'/api/correction',
    {id:'corr-alias',lot:'corn-early',expiry:3,note:''});
  assert.equal(correction.status,201);

  const review = (await (await fetch(server.url+'/api/order/alias-corn')).json()).review;
  assert.equal(review.state,'PENDING');
  const accept = await post(server,'/api/replacement',
    {id:'repl-alias',requestId:'alias-corn',proof:review.proposal.proof});
  assert.equal(accept.status,201);

  const supplements = await fetch(server.url+'/api/supplement/alias-corn');
  assert.equal(supplements.status,200);
  assert.equal((await supplements.json()).results[0].id,'repl-alias');

  const sheet = await fetch(server.url+'/api/supplement-sheet/alias-corn');
  assert.equal(sheet.status,200);
  assert.match(sheet.headers.get('content-disposition'),/order-1-replacement\.csv/);
  assert.match(await sheet.text(),/corn-late/);
});

test('拆包发布把更正工具列为独立入口，且不在订货台首屏闭包中',async t => {
  const root = await mkdtemp(join(tmpdir(),'harvest-correction-build-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const split = await build(join(root,'split'),'split');
  assert.ok(split.entries.correction);
  assert.ok(split.assets[split.entries.correction].feature.includes('correction.js'));
  const closure = initialChunks(split);
  assert.ok(!closure.includes(split.entries.correction));
  for (const name of closure) {
    assert.ok(!split.assets[name].feature.includes('correction.js'));
  }
  assert.ok(split.assets[split.entry].dynamic.some(name =>
    split.assets[name].feature.includes('purchase.js')));
  assert.ok(!split.assets[split.entry].dynamic.some(name =>
    split.assets[name].feature.includes('correction.js')));

  const full = await build(join(root,'full'),'full');
  assert.equal(full.entries.correction,undefined);
  assert.ok(full.assets[full.entry].feature.includes('purchase.js'));
  assert.ok(full.assets[full.entry].feature.includes('review.js'));
  assert.ok(!full.assets[full.entry].feature.includes('correction.js'));
});
