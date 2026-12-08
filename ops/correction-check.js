import {mkdir,writeFile,mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {build} from './build.js';
import {openChromium} from './browser.js';
import {collectPage} from './trace.js';
import {startMarket} from '../market/http.js';
import {businessDay} from '../market/contract.js';

const here = dirname(fileURLToPath(import.meta.url));
const reportsRoot = join(here,'..','reports');
const buildDir = join(reportsRoot,'correction-check-build');
const reportPath = join(reportsRoot,'correction-report.json');

const checks = [];
function check(name, condition, evidence) {
  assert.ok(condition, name+' 失败：'+JSON.stringify(evidence ?? null));
  checks.push({name,ok:true,...(evidence === undefined ? {} : {evidence})});
  console.log('  ✓ '+name);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

// 下载文件按 Node UTF-8 读取会保留 BOM，而 fetch().text() 会剥掉 BOM；
// 比较清单内容时统一去掉开头 BOM，比较的是业务文本而非传输编码。
function csvHash(text) {
  const withoutBom = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  return sha256(withoutBom);
}

async function seedOrder(server,{requestId,destination='expo',day=1,sku='corn',quantity=6}) {
  const pickup = {destination,day,lines:[{sku,quantity}]};
  const quoteResponse = await fetch(server.url+'/api/quote',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(pickup)});
  const quote = await quoteResponse.json();
  assert.ok(quote.ready,'种子报价应可承诺：'+JSON.stringify(quote).slice(0,300));
  const response = await fetch(server.url+'/api/orders',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({requestId,proof:quote.proof,pickup})});
  assert.equal(response.status,201,'种子单据应创建成功');
  return response.json();
}

function attachTraffic(page) {
  const traffic = [];
  page.on('request',request => {
    traffic.push({method:request.method(),path:new URL(request.url()).pathname,
      postData:request.postData() ?? null});
  });
  page.on('response',response => {
    traffic.push({method:response.request().method(),path:new URL(response.url()).pathname,
      status:response.status()});
  });
  return traffic;
}

async function downloadLink(page,selector) {
  const downloadPromise = page.waitForEvent('download');
  await page.locator(selector).click();
  const file = await downloadPromise;
  const text = await readFile(await file.path(),'utf8');
  return {filename:file.suggestedFilename(),text,sha256:sha256(text),bytes:Buffer.byteLength(text)};
}

async function jsonFetch(server,path,options) {
  const response = await fetch(server.url+path,options);
  let body = null;
  try { body = await response.json(); } catch {}
  return {status:response.status,body,headers:response.headers};
}

async function run() {
  await mkdir(reportsRoot,{recursive:true});
  const manifest = await build(buildDir,'split');
  const work = await mkdtemp(join(tmpdir(),'harvest-correction-check-'));
  const errors = [];
  const browser = await openChromium();
  const evidence = {
    generatedAt:new Date().toISOString(),
    browser:browser.version(),
    chromiumExecutable:process.env.HARVEST_CHROMIUM ?? '/ms-playwright/chromium-1194/chrome-linux/chrome',
    build:{id:manifest.id,entry:manifest.entry,correctionEntry:manifest.entries.correction,
      initial:manifest.initial},
    checks,
    cases:{},
  };
  try {
    // ── 情形 A：更正到第 3 日；第 0 日到货、售卖期 3 天，恰好仍满足 ──
    console.log('\n[情形 A] 仍满足保质期的更正（corn-early 标签到期 4 → 3，第 0 日到货）');
    const archiveA = join(work,'case-a','orders.json');
    const serverA = await startMarket(buildDir,{archive:archiveA});
    try {
      const seedA = await seedOrder(serverA,{requestId:'corn-ok-day0',day:0,quantity:6});
      assert.deepEqual(seedA.lines[0].lots.map(l => [l.id,l.quantity]),[['corn-early',6]]);
      const contextA = await browser.newContext({viewport:{width:1280,height:900},acceptDownloads:true});
      const pageA = await contextA.newPage();
      pageA.on('pageerror',error => errors.push('A 场务页：'+error.message));
      const trafficA = attachTraffic(pageA);

      await pageA.goto(serverA.url+'/corrections');
      await pageA.locator('body[data-correction-ready="true"]').waitFor();
      await pageA.locator('#correction-lot').waitFor();
      assert.equal(await pageA.locator('#correction-lot option[value="corn-early"]').count(),1);
      await pageA.locator('#correction-lot').selectOption('corn-early');
      await pageA.locator('#correction-expiry').fill('3');
      await pageA.locator('#correction-note').fill('发运前标签复核仍在售卖期内');
      const [correctionResponseA] = await Promise.all([
        pageA.waitForResponse(r => r.url().includes('/api/corrections') && r.request().method()==='POST'),
        pageA.locator('#correction-submit').click(),
      ]);
      const correctionA = await correctionResponseA.json();
      assert.equal(correctionResponseA.status(),201);
      await pageA.locator('[data-request-id="corn-ok-day0"][data-state="ORIGINAL_OK"]').waitFor();
      const impactAText = await pageA.locator('[data-request-id="corn-ok-day0"]').textContent();
      check('A 更正登记返回 201 且记录批次/新到期',correctionA.lot==='corn-early' && correctionA.expiry===3,
        {correction:correctionA});
      check('A 影响清单判定可照原安排履行',/可照原安排履行/.test(impactAText) &&
        impactAText.includes(businessDay(3)) && impactAText.includes('✓'),{impactExcerpt:impactAText.slice(0,600)});

      // 买手在普通订货台找回同一单据核对。
      await pageA.goto(serverA.url+'/');
      await pageA.locator('body[data-ready="true"] [data-sku="corn"]').waitFor();
      await pageA.locator('#cart-open').click();
      await pageA.locator('#order-key').waitFor();
      await pageA.locator('#order-key').fill('corn-ok-day0');
      await pageA.locator('#recover').click();
      await pageA.locator('#receipt[data-number="order-1"]').waitFor();
      await pageA.locator('#order-review[data-state="ORIGINAL_OK"]').waitFor();
      const reviewAText = await pageA.locator('#order-review').textContent();
      check('A 买手单据显示更正后仍满足售卖期',reviewAText.includes('仍满足') &&
        reviewAText.includes(businessDay(4)) && reviewAText.includes(businessDay(3)),
        {reviewExcerpt:reviewAText.slice(0,800)});
      check('A 无需补配按钮',await pageA.locator('#replacement-accept').count()===0);
      const packingA = await downloadLink(pageA,'#packing-download');
      check('A 原供货清单仍是当时的 corn-early 快照',
        packingA.filename==='order-1.csv' && packingA.text.includes('corn-early') &&
        packingA.text.includes(businessDay(4)) && !packingA.text.includes('corn-late'),
        packingA);
      const replacementA = await jsonFetch(serverA,'/api/replacement/corn-ok-day0');
      check('A 不存在补配结果',replacementA.status===200 && replacementA.body.results.length===0);
      const buyerReplacementCallsA = trafficA.filter(t => t.path.startsWith('/api/replacement'));
      check('A 买手核对过程未请求补配接口',buyerReplacementCallsA.length===0,buyerReplacementCallsA);
      evidence.cases.stillSatisfies = {
        archive:archiveA, seed:{number:seedA.number,requestId:seedA.requestId,lots:seedA.lines[0].lots},
        correction:correctionA, impactExcerpt:impactAText.slice(0,800),
        reviewExcerpt:reviewAText.slice(0,1000), packing:packingA,
        traffic:trafficA.filter(t => t.path.startsWith('/api/') || t.path.startsWith('/assets/')),
      };
      await contextA.close();
    } finally {
      await serverA.close();
    }

    // ── 情形 B：更正到第 3 日；第 1 日到货、售卖期 3 天，corn-early 确实失效 ──
    console.log('\n[情形 B] 确实失效的更正 + 买手核对并接受补配（corn-early 4 → 3，第 1 日到货）');
    const archiveB = join(work,'case-b','orders.json');
    let serverB = await startMarket(buildDir,{archive:archiveB});
    let beforePacking;
    let capturedAcceptPost;
    let acceptBody;
    let replacementDownload;
    try {
      const seedB = await seedOrder(serverB,{requestId:'corn-bad-day1',day:1,quantity:6});
      assert.deepEqual(seedB.lines[0].lots.map(l => [l.id,l.quantity]),[['corn-early',6]]);

      // 场务登记更正并核对影响与建议。
      const opsContext = await browser.newContext({viewport:{width:1280,height:900},acceptDownloads:true});
      const opsPage = await opsContext.newPage();
      opsPage.on('pageerror',error => errors.push('B 场务页：'+error.message));
      const opsTraffic = attachTraffic(opsPage);
      await opsPage.goto(serverB.url+'/corrections');
      await opsPage.locator('body[data-correction-ready="true"]').waitFor();
      await opsPage.locator('#correction-lot').selectOption('corn-early');
      await opsPage.locator('#correction-expiry').fill('3');
      const [correctionResponseB] = await Promise.all([
        opsPage.waitForResponse(r => r.url().includes('/api/corrections') && r.request().method()==='POST'),
        opsPage.locator('#correction-submit').click(),
      ]);
      const correctionB = await correctionResponseB.json();
      await opsPage.locator('[data-request-id="corn-bad-day1"][data-state="PENDING"]').waitFor();
      const impactBText = await opsPage.locator('[data-request-id="corn-bad-day1"]').textContent();
      check('B 影响清单判定受影响并给出 corn-late 补配建议',
        /受影响 6/.test(impactBText) && impactBText.includes('corn-late×6') &&
        impactBText.includes('11月18日'),{impactExcerpt:impactBText.slice(0,900)});
      await opsContext.close();

      // 买手侧：正式接受前的显示与下载。
      const buyerContext = await browser.newContext({viewport:{width:1280,height:900},acceptDownloads:true});
      const buyerPage = await buyerContext.newPage();
      buyerPage.on('pageerror',error => errors.push('B 买手页：'+error.message));
      const buyerTraffic = attachTraffic(buyerPage);
      await buyerPage.goto(serverB.url+'/');
      await buyerPage.locator('body[data-ready="true"] [data-sku="corn"]').waitFor();
      await buyerPage.locator('#cart-open').click();
      await buyerPage.locator('#order-key').fill('corn-bad-day1');
      await buyerPage.locator('#recover').click();
      await buyerPage.locator('#receipt[data-number="order-1"]').waitFor();
      await buyerPage.locator('#order-review[data-state="PENDING"]').waitFor();
      const beforeReview = await buyerPage.locator('#order-review').textContent();
      check('B 接受前显示失效核对与 corn-late 候选方案',
        beforeReview.includes('已不满足') && beforeReview.includes('corn-late') &&
        beforeReview.includes('选用'),
        {beforeReviewExcerpt:beforeReview.slice(0,1000)});
      check('B 接受前存在可用的接受按钮',await buyerPage.locator('#replacement-accept:not([disabled])').count()===1);

      beforePacking = await downloadLink(buyerPage,'#packing-download');
      check('B 接受前下载的原供货清单仍只含 corn-early',
        beforePacking.filename==='order-1.csv' && beforePacking.text.includes('corn-early') &&
        !beforePacking.text.includes('corn-late'),{packing:beforePacking});
      const missingSheet = await jsonFetch(serverB,'/api/replacement-sheet/corn-bad-day1');
      check('B 接受前补配清单不存在（404）',missingSheet.status===404 &&
        missingSheet.body.code==='REPLACEMENT_MISSING',missingSheet.body);

      // 正式接受补配。
      const [acceptResponse] = await Promise.all([
        buyerPage.waitForResponse(r => r.url().endsWith('/api/replacements') && r.request().method()==='POST'),
        buyerPage.locator('#replacement-accept').click(),
      ]);
      acceptBody = await acceptResponse.json();
      capturedAcceptPost = acceptResponse.request().postData();
      assert.equal(acceptResponse.status(),201);
      await buyerPage.locator('#replacement-result').waitFor();
      await buyerPage.locator('#order-review[data-state="REPLACED"]').waitFor();
      const afterReview = await buyerPage.locator('#order-review').textContent();
      const receiptText = await buyerPage.locator('#receipt').textContent();
      check('B 接受请求为 201 且返回 corn-late×6 补配结果',
        acceptBody.repeated===false && acceptBody.lines[0].allocations[0].id==='corn-late' &&
        acceptBody.lines[0].allocations[0].quantity===6 && /^repl-/.test(acceptBody.id),
        {request:JSON.parse(capturedAcceptPost),response:acceptBody});
      check('B 接受后显示补配结果且原确认批次仍保留',
        afterReview.includes('补配结果') && afterReview.includes('corn-late') &&
        receiptText.includes('corn-early × 6'),{afterReviewExcerpt:afterReview.slice(0,1200)});

      replacementDownload = await downloadLink(buyerPage,'#replacement-download');
      check('B 补配清单下载内容为 corn-late 且含原批次对照',
        replacementDownload.filename==='order-1-replacement.csv' &&
        replacementDownload.text.includes('补配供货确认') &&
        replacementDownload.text.includes('corn-late') && replacementDownload.text.includes('corn-early') &&
        replacementDownload.text.includes(businessDay(9)),replacementDownload);

      const afterPacking = await downloadLink(buyerPage,'#packing-download');
      check('B 接受后原供货清单字节不变（原凭据冻结）',afterPacking.sha256===beforePacking.sha256,
        {beforeSha:beforePacking.sha256,afterSha:afterPacking.sha256});

      // 重复提交同一接受请求：只返回原结果，不重复扣库存。
      const duplicate = await jsonFetch(serverB,'/api/replacements',{
        method:'POST',headers:{'content-type':'application/json'},body:capturedAcceptPost});
      check('B 同一补配请求重复提交返回 200 repeated',duplicate.status===200 &&
        duplicate.body.repeated===true && duplicate.body.id===acceptBody.id,duplicate.body);
      const stockAfter = await jsonFetch(serverB,'/api/product/corn');
      check('B 补配只扣一次：corn-early=0、corn-late=2',
        JSON.stringify(stockAfter.body.lots.map(l => l.quantity))==='[0,2]',
        stockAfter.body.lots);

      // 旧方案指纹在库存变化后不能按旧方案确认。
      const stale = await jsonFetch(serverB,'/api/replacements',{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({id:'repl-stale-check',requestId:'corn-bad-day1',
          proof:JSON.parse(capturedAcceptPost).proof})});
      check('B 旧方案指纹再次确认被 409 拒绝并返回新方案',stale.status===409 &&
        stale.body.code==='REPLACEMENT_CHANGED',{status:stale.status,code:stale.body.code});

      // 买手页面只加载订货台与采购功能，不触碰更正工具及其办理数据。
      const buyerApiPaths = buyerTraffic.filter(t => t.path.startsWith('/api/'));
      const buyerToolTraffic = buyerTraffic.filter(t =>
        t.path.includes('/corrections') || t.path.startsWith('/assets/correction-'));
      check('B 买手接受流程未下载更正工具或 /api/corrections 办理数据',
        buyerToolTraffic.length===0,buyerToolTraffic);
      const pageMeasure = await buyerPage.evaluate(collectPage);
      evidence.cases.expiredAndReplaced = {
        archive:archiveB, correction:correctionB,
        before:{reviewExcerpt:beforeReview.slice(0,1000),packing:beforePacking},
        accept:{request:JSON.parse(capturedAcceptPost),status:201,response:acceptBody},
        after:{reviewExcerpt:afterReview.slice(0,1200),replacement:replacementDownload,
          packingShaUnchanged:afterPacking.sha256===beforePacking.sha256},
        duplicate:{status:duplicate.status,body:duplicate.body},
        stale:{status:stale.status,code:stale.body.code},
        stock:stockAfter.body.lots,
        buyerTraffic:buyerTraffic,
        buyerResources:pageMeasure.assets.filter(a => a.path.startsWith('/assets/')).map(a => ({
          path:a.path,network:a.network,decoded:a.decoded})),
        opsTraffic:opsTraffic,
      };
      await buyerContext.close();
    } finally {
      await serverB.close();
    }

    // 重启同一档案：分别找回原供货清单与补配结果。
    console.log('\n[重启核对] 用同一归档重新启动服务');
    serverB = await startMarket(buildDir,{archive:archiveB});
    try {
      const restartCorrections = await jsonFetch(serverB,'/api/corrections');
      const restartOrder = await jsonFetch(serverB,'/api/order/corn-bad-day1');
      const restartReplacements = await jsonFetch(serverB,'/api/replacement/corn-bad-day1');
      const restartSheet = await jsonFetch(serverB,'/api/replacement-sheet/corn-bad-day1');
      const restartStock = await jsonFetch(serverB,'/api/product/corn');
      check('重启后更正记录仍在（expiry=3）',
        restartCorrections.body.corrections.length===1 &&
        restartCorrections.body.corrections[0].expiry===3,restartCorrections.body.corrections);
      check('重启后单据复核为 REPLACED 且补配批次为 corn-late×6',
        restartOrder.body.review.state==='REPLACED' &&
        restartOrder.body.review.replacement.lines[0].allocations[0].id==='corn-late',
        restartOrder.body.review.state);
      check('重启后可查到补配结果记录',restartReplacements.body.results.length===1 &&
        restartReplacements.body.results[0].id===acceptBody.id,restartReplacements.body);
      const restartPackingText = await (await fetch(serverB.url+'/api/packing/corn-bad-day1')).text();
      check('重启后原供货清单仍是 corn-early 快照且内容哈希一致',
        restartPackingText.includes('corn-early') && !restartPackingText.includes('corn-late') &&
        csvHash(restartPackingText)===csvHash(beforePacking.text),
        {restartSha:csvHash(restartPackingText),beforeSha:csvHash(beforePacking.text)});
      const restartSheetText = await (await fetch(serverB.url+'/api/replacement-sheet/corn-bad-day1')).text();
      check('重启后补配清单仍可下载且为 corn-late',
        restartSheet.status===200 && restartSheetText.includes('corn-late') &&
        restartSheetText.includes('补配供货确认'),{status:restartSheet.status});
      check('重启后库存扣减结果保持 [0,2]',
        JSON.stringify(restartStock.body.lots.map(l => l.quantity))==='[0,2]',restartStock.body.lots);
      evidence.cases.restart = {
        corrections:restartCorrections.body.corrections,
        reviewState:restartOrder.body.review.state,
        replacementIds:restartReplacements.body.results.map(r => r.id),
        packingCsvHash:csvHash(restartPackingText),
        stock:restartStock.body.lots,
      };
    } finally {
      await serverB.close();
    }

    // ── 情形 C：买手只浏览普通目录，不下载更正工具与办理数据 ──
    console.log('\n[情形 C] 普通目录浏览的零更正流量核对');
    const archiveC = join(work,'case-c','orders.json');
    const serverC = await startMarket(buildDir,{archive:archiveC});
    try {
      const contextC = await browser.newContext({viewport:{width:1280,height:900},
        acceptDownloads:true});
      const pageC = await contextC.newPage();
      pageC.on('pageerror',error => errors.push('C 目录页：'+error.message));
      const trafficC = attachTraffic(pageC);
      await pageC.goto(serverC.url+'/');
      await pageC.locator('body[data-ready="true"] [data-sku="corn"]').waitFor();
      await pageC.locator('#group').selectOption('fresh');
      await pageC.locator('#search-form button').click();
      await pageC.locator('[data-sku="oat"]').waitFor({state:'hidden'});
      await pageC.locator('[data-detail="corn"]').click();
      await pageC.locator('#batch-detail[data-ready="true"]').waitFor();
      assert.match(await pageC.locator('#batch-detail').textContent(),/corn-early.*corn-late/);
      await pageC.locator('#close-panel').click();
      await pageC.waitForTimeout(150);
      const measureC = await pageC.evaluate(collectPage);
      const paths = trafficC.map(t => t.path);
      const correctionRequests = paths.filter(p =>
        p==='/corrections' || p==='/correction' || p.startsWith('/corrections?') ||
        p.startsWith('/api/corrections') || p.startsWith('/api/replacement') ||
        p.startsWith('/assets/correction-'));
      check('普通目录浏览未请求更正页面/接口/更正工具脚本',correctionRequests.length===0,
        correctionRequests);
      const scriptAssets = measureC.assets.filter(a => a.path.startsWith('/assets/') && a.path.endsWith('.js'))
        .map(a => ({path:a.path,network:a.network,decoded:a.decoded}));
      const badScripts = scriptAssets.filter(a => a.path.includes('/correction-'));
      check('首屏与批次交互加载的脚本均不属于更正入口',badScripts.length===0,scriptAssets);
      const serverCorrectionTraffic = serverC.requests.filter(item =>
        item.path==='/corrections' || item.path.startsWith('/api/corrections') ||
        item.path.startsWith('/api/replacement') || item.path.startsWith('/assets/correction-'));
      check('服务端访问日志同样没有更正办理流量',serverCorrectionTraffic.length===0,
        serverCorrectionTraffic);
      const homeHtml = await (await fetch(serverC.url+'/')).text();
      check('首页 HTML 只引用订货台入口，不引用更正入口脚本',
        homeHtml.includes(manifest.entry) && !homeHtml.includes(manifest.entries.correction),
        {entry:manifest.entry,correctionEntry:manifest.entries.correction});
      evidence.cases.ordinaryBrowse = {paths:[...new Set(paths)],scriptAssets,
        correctionRequests,serverCorrectionTraffic,firstViewMark:measureC.marks['list-ready']};
      await contextC.close();
    } finally {
      await serverC.close();
    }

    assert.deepEqual(errors,[],'Chromium 页面出现脚本错误：'+errors.join(' | '));
    evidence.pageErrors = errors;
    evidence.summary = {
      checks:checks.length,
      allPassed:true,
      report:reportPath,
    };
    await writeFile(reportPath,JSON.stringify(evidence,null,2)+'\n');
    console.log('\n全部 Chromium 核对通过（'+checks.length+' 项断言）');
    console.log('详细显示/下载/请求证据：'+reportPath);
  } finally {
    await browser.close();
    await rm(work,{recursive:true,force:true}).catch(() => {});
  }
}

run().then(
  () => process.exit(0),
  error => {
    console.error('\n更正 Chromium 核对失败：');
    console.error(error);
    process.exit(1);
  },
);
