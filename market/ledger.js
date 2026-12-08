import {readFile, mkdir, open, rename, rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {dirname, resolve} from 'node:path';
import {cleanPurchase,demand} from './contract.js';
import {fingerprint,pricePickup} from './allocation.js';
import {buildReview,cleanCorrection,cleanReplacement,planReplacement} from './correction.js';

async function saveAtomic(filename, value) {
  const temporary = filename+'.'+randomUUID();
  let handle;
  try {
    handle = await open(temporary,'wx',0o600);
    await handle.writeFile(JSON.stringify(value)+'\n','utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary,filename);
  } finally {
    if (handle) await handle.close();
    await rm(temporary,{force:true});
  }
}

function units(row, inventory, catalog) {
  for (const lot of row.lots) {
    const current = inventory.get(lot.id) ?? -1;
    demand(catalog.lot(lot.id)?.sku === row.sku && Number.isSafeInteger(lot.quantity) &&
      lot.quantity > 0 && current >= lot.quantity, 500,'STOCK_INTEGRITY','批次账本与库存不一致');
    inventory.set(lot.id,current-lot.quantity);
  }
}

function deductAllocations(lines, inventory, catalog) {
  for (const line of lines) {
    for (const alloc of line.allocations) {
      const current = inventory.get(alloc.id) ?? -1;
      demand(catalog.lot(alloc.id)?.sku === line.sku && Number.isSafeInteger(alloc.quantity) &&
        alloc.quantity > 0 && current >= alloc.quantity,
        500,'STOCK_INTEGRITY','补配批次账本与库存不一致');
      inventory.set(alloc.id,current-alloc.quantity);
    }
  }
}

function replay(catalog, records) {
  const inventory = catalog.inventory();
  const orders = new Map();
  let counter = 0;
  for (const record of records) {
    const request = cleanPurchase(record.request);
    const quote = pricePickup(catalog,inventory,request.pickup);
    demand(record.receipt.number === 'order-'+(++counter) && !orders.has(request.requestId) &&
      quote.proof === request.proof && quote.ready &&
      fingerprint(receiptFor(record.receipt.number,request,quote)) === fingerprint(record.receipt),
      500,'ARCHIVE_INTEGRITY','承诺存档不能按相同业务规则重放');
    for (const row of quote.lines) units(row,inventory,catalog);
    orders.set(request.requestId,record);
  }
  return {inventory,orders};
}

function receiptFor(number, request, quote) {
  return {
    number, requestId:request.requestId, destination:quote.destination, day:request.pickup.day,
    proof:quote.proof, lines:quote.lines.map(({available,...row}) => row),
    freight:quote.freight, consignments:quote.consignments, subtotal:quote.subtotal, total:quote.total,
  };
}

const MAX_RECORDS = 1000;

export async function openLedger(catalog,{file, persist} = {}) {
  const filename = file ? resolve(file) : null;
  const foundation = fingerprint(catalog.definition());
  let entries = [];
  let corrections = [];
  let replacements = [];
  if (filename) {
    await mkdir(dirname(filename),{recursive:true});
    try {
      const document = JSON.parse(await readFile(filename,'utf8'));
      if (document.schema === 1) {
        demand(document.foundation === foundation && Array.isArray(document.entries) &&
          document.entries.length <= MAX_RECORDS && fingerprint(document.entries) === document.digest,
          500,'ARCHIVE_INTEGRITY','承诺存档的目录或摘要不匹配');
        entries = document.entries;
      } else {
        demand(document.schema === 2 && document.foundation === foundation &&
          Array.isArray(document.entries) && Array.isArray(document.corrections) &&
          Array.isArray(document.replacements) &&
          document.entries.length <= MAX_RECORDS && document.corrections.length <= MAX_RECORDS &&
          document.replacements.length <= MAX_RECORDS &&
          fingerprint({entries:document.entries,corrections:document.corrections,
            replacements:document.replacements}) === document.digest,
          500,'ARCHIVE_INTEGRITY','更正存档的目录或摘要不匹配');
        entries = document.entries;
        corrections = document.corrections;
        replacements = document.replacements;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  let {inventory,orders} = replay(catalog,entries);

  // 补配结果按登记顺序重放扣减；原订单承诺的扣减已在 replay 中完成。
  const correctionById = new Map(corrections.map(record => [record.id,record]));
  const replacementById = new Map();
  const replacementsByOrder = new Map();
  for (const record of replacements) {
    const order = orders.get(record.requestId);
    demand(order && record.number === order.receipt.number && !replacementById.has(record.id) &&
      Array.isArray(record.lines), 500,'ARCHIVE_INTEGRITY','补配记录与原承诺存档不一致');
    const nextInventory = new Map(inventory);
    deductAllocations(record.lines,nextInventory,catalog);
    inventory = nextInventory;
    replacementById.set(record.id,record);
    const list = replacementsByOrder.get(record.requestId) ?? [];
    list.push(record);
    replacementsByOrder.set(record.requestId,list);
  }

  let queue = Promise.resolve();
  function enqueue(task) {
    const result = queue.then(task);
    queue = result.then(() => {},() => {});
    return result;
  }

  async function writeDocument(nextEntries,nextCorrections,nextReplacements) {
    const document = {
      schema:2, foundation,
      entries:nextEntries, corrections:nextCorrections, replacements:nextReplacements,
      digest:fingerprint({entries:nextEntries,corrections:nextCorrections,
        replacements:nextReplacements}),
    };
    try {
      if (persist) await persist(document);
      else if (filename) await saveAtomic(filename,document);
    } catch (error) {
      throw new Error('承诺存档写入失败', {cause:error});
    }
  }

  function lookup(id) {
    const current = orders.get(id);
    demand(current,404,'ORDER_MISSING','没有查到这笔订货承诺');
    return structuredClone(current.receipt);
  }

  function orderView(id) {
    const receipt = lookup(id);
    const review = buildReview(catalog,inventory,receipt,corrections,replacementsByOrder);
    return {...receipt, review};
  }

  function correctionBoard() {
    const batches = catalog.definition().lots.map(lot => {
      const product = catalog.get(lot.sku);
      const corrected = corrections.filter(item => item.lot === lot.id).at(-1);
      return {
        id:lot.id, sku:lot.sku, skuName:product.name, band:product.band, unit:product.unit,
        ready:lot.ready, labelExpiry:lot.expiry,
        effectiveExpiry:corrected ? corrected.expiry : lot.expiry,
        corrected:Boolean(corrected), quantity:inventory.get(lot.id) ?? 0,
      };
    });
    const impact = [...orders.values()].map(record =>
      buildReview(catalog,inventory,record.receipt,corrections,replacementsByOrder));
    return {
      corrections:structuredClone(corrections),
      batches,
      orders:impact,
    };
  }

  function addCorrection(input) {
    const clean = cleanCorrection(input);
    return enqueue(async () => {
      const claimed = correctionById.get(clean.id);
      if (claimed) {
        demand(claimed.lot === clean.lot && claimed.expiry === clean.expiry &&
          claimed.note === clean.note, 409,'CORRECTION_REUSED','更正编号已用于另一条更正');
        return {...structuredClone(claimed),repeated:true};
      }
      demand(catalog.lot(clean.lot),404,'LOT_MISSING','找不到该批次，无法登记更正');
      demand(corrections.length < MAX_RECORDS,507,'FULL_LEDGER','更正存档容量已满');
      const record = {id:clean.id,lot:clean.lot,expiry:clean.expiry,note:clean.note,
        seq:corrections.length+1};
      const nextCorrections = [...corrections,record];
      await writeDocument(entries,nextCorrections,replacements);
      corrections = nextCorrections;
      correctionById.set(record.id,record);
      return {...structuredClone(record),repeated:false};
    });
  }

  function confirm(input) {
    const request = cleanPurchase(input);
    return enqueue(async () => {
      const claimed = orders.get(request.requestId);
      if (claimed) {
        demand(fingerprint(claimed.request) === fingerprint(request),
          409,'REQUEST_REUSED','确认编号已用于另一份订单');
        return {...structuredClone(claimed.receipt),repeated:true};
      }
      demand(entries.length < MAX_RECORDS,507,'FULL_LEDGER','承诺存档容量已满');
      const quote = pricePickup(catalog,inventory,request.pickup);
      demand(quote.ready && request.proof === quote.proof,
        409,'QUOTE_CHANGED','库存或批次已经变化，请检查新的报价',quote);
      const number = 'order-'+(entries.length+1);
      const receipt = receiptFor(number,request,quote);
      const record = {request,receipt};
      const nextEntries = [...entries,record];
      const nextInventory = new Map(inventory);
      for (const row of quote.lines) units(row,nextInventory,catalog);
      await writeDocument(nextEntries,corrections,replacements);
      inventory = nextInventory;
      entries = nextEntries;
      orders.set(request.requestId,record);
      return {...structuredClone(receipt),repeated:false};
    });
  }

  function acceptReplacement(input) {
    const clean = cleanReplacement(input);
    return enqueue(async () => {
      const claimed = replacementById.get(clean.id);
      if (claimed) {
        demand(claimed.requestId === clean.requestId && claimed.proof === clean.proof,
          409,'REPLACEMENT_REUSED','补配编号已用于另一次接受');
        return {...structuredClone(claimed),repeated:true};
      }
      const order = orders.get(clean.requestId);
      demand(order,404,'ORDER_MISSING','没有查到这笔订货承诺');
      demand(replacements.length < MAX_RECORDS,507,'FULL_LEDGER','补配存档容量已满');
      // 按当前库存与最新更正口径重算方案；候选被别单占用时指纹必然对不上。
      const planned = planReplacement(catalog,inventory,order.receipt,corrections,clean);
      const record = {
        id:clean.id, requestId:order.receipt.requestId, number:order.receipt.number,
        proof:planned.proof, correctionIds:planned.correctionIds,
        lines:planned.lines, seq:replacements.length+1,
      };
      const nextReplacements = [...replacements,record];
      const nextInventory = new Map(inventory);
      deductAllocations(record.lines,nextInventory,catalog);
      await writeDocument(entries,corrections,nextReplacements);
      inventory = nextInventory;
      replacements = nextReplacements;
      replacementById.set(record.id,record);
      const list = replacementsByOrder.get(record.requestId) ?? [];
      list.push(record);
      replacementsByOrder.set(record.requestId,list);
      return {...structuredClone(record),repeated:false};
    });
  }

  function replacementsFor(requestId) {
    const receipt = lookup(requestId);
    return {requestId, number:receipt.number,
      results:structuredClone(replacementsByOrder.get(requestId) ?? [])};
  }

  function latestReplacement(requestId) {
    lookup(requestId);
    const list = replacementsByOrder.get(requestId) ?? [];
    return list.length ? structuredClone(list[list.length-1]) : null;
  }

  return {
    confirm,lookup,orderView,correctionBoard,addCorrection,acceptReplacement,
    replacementsFor,latestReplacement,
    price(input) {
      return pricePickup(catalog,inventory,input);
    },
    inspect(sku) {
      const {name,unit,description,life,min,sku:key,band} = catalog.get(sku);
      return {sku:key,name,unit,band,description,life,min,lots:catalog.lots(sku).map(lot => ({
        id:lot.id, quantity:inventory.get(lot.id), expiry:lot.expiry, ready:lot.ready,
      }))};
    },
    state() {
      return {orders:orders.size};
    },
  };
}
