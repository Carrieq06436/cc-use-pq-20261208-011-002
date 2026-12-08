import {demand, exactKeys, identity, integer} from './contract.js';
import {eligibleLots, fingerprint} from './allocation.js';
import {endpointByLabel, evaluateDelivery} from './delivery.js';

// 场务登记的批次标签到期更正。更正只改变复核口径，不重写已确认凭据。
export function cleanCorrection(input) {
  exactKeys(input, ['id','lot','expiry','note'], '到期更正');
  const id = identity(input.id, '更正编号');
  const lot = identity(input.lot, '批次编号');
  const expiry = integer(input.expiry, 0, 120, '更正到期日');
  const note = input.note === undefined ? '' : input.note;
  demand(typeof note === 'string' && note.length <= 200, 400, 'INVALID_INPUT', '更正备注不可超过二百字');
  return {id,lot,expiry,note};
}

// 买手接受补配时只携带幂等编号与方案指纹，批次明细由服务端按当前账本重算。
export function cleanReplacement(input) {
  exactKeys(input, ['id','requestId','proof'], '补配确认');
  const id = identity(input.id, '补配编号');
  const requestId = identity(input.requestId, '确认编号');
  demand(typeof input.proof === 'string' && /^[0-9a-f]{64}$/.test(input.proof),
    400, 'INVALID_INPUT', '补配指纹无效');
  return {id,requestId,proof:input.proof};
}

// 多条更正按登记顺序生效，同一批次以最后一次更正为准。
export function effectiveExpiryMap(corrections) {
  const map = new Map();
  for (const correction of corrections) map.set(correction.lot, correction.expiry);
  return map;
}

function parcelReview(receipt, row, parcel, effective) {
  const labelExpiry = parcel.expiry;
  const effectiveExpiry = effective.has(parcel.id) ? effective.get(parcel.id) : labelExpiry;
  const requiredExpiry = receipt.day + row.life;
  const ok = effectiveExpiry - receipt.day >= row.life;
  return {
    lot: parcel.id, quantity: parcel.quantity,
    labelExpiry, effectiveExpiry, requiredExpiry,
    corrected: effectiveExpiry !== labelExpiry, ok,
  };
}

function lineProposal(catalog, inventory, row, slot, parcels, effective) {
  const needed = parcels.filter(parcel => !parcel.ok)
    .reduce((sum, parcel) => sum + parcel.quantity, 0);
  const lots = catalog.lots(row.sku).map(lot => ({
    ...lot,
    expiry: effective.has(lot.id) ? effective.get(lot.id) : lot.expiry,
  }));
  const {available, excluded} = eligibleLots(lots, slot, row.life, inventory);
  const availableQuantity = available.reduce((sum, lot) => sum + lot.quantity, 0);
  const candidates = available.map(lot => ({
    id: lot.id, quantity: lot.quantity, expiry: lot.expiry, ready: lot.ready,
  }));
  if (availableQuantity < needed) {
    return {feasible:false, needed, available:availableQuantity, excluded, candidates, allocation:[]};
  }
  let outstanding = needed;
  const allocation = [];
  for (const lot of available) {
    const take = Math.min(outstanding, lot.quantity);
    allocation.push({id:lot.id, quantity:take, expiry:lot.expiry});
    outstanding -= take;
    if (!outstanding) break;
  }
  return {feasible:true, needed, available:availableQuantity, excluded, candidates, allocation};
}

function publicReplacement(record) {
  return {
    id:record.id, requestId:record.requestId, number:record.number, proof:record.proof,
    seq:record.seq, lines:record.lines.map(line => ({
      sku:line.sku, name:line.name, unit:line.unit, quantity:line.quantity,
      originals:line.originals.map(item => ({...item})),
      allocations:line.allocations.map(item => ({...item})),
    })),
  };
}

// 依据当前更正口径与库存，为整份单据的所有受影响行生成一份补配方案与指纹。
export function buildOrderProposal(catalog, inventory, receipt, effective, lineReviews) {
  const affected = lineReviews.filter(line => line.status === 'AFFECTED');
  if (affected.length === 0) return null;
  const lines = affected.map(line => {
    const proposal = line.proposal;
    return {
      sku:line.sku, name:line.name, unit:line.unit, needed:line.affectedQuantity,
      feasible:proposal.feasible, candidates:proposal.candidates,
      available:proposal.available, excluded:proposal.excluded,
      allocation:proposal.allocation,
    };
  });
  const feasible = lines.every(line => line.feasible);
  const proof = feasible ? fingerprint({
    requestId:receipt.requestId, number:receipt.number, day:receipt.day,
    destinationId:endpointByLabel(receipt.destination).id,
    lines:lines.map(line => ({
      sku:line.sku, needed:line.needed,
      allocation:line.allocation.map(item => ({...item})),
    })),
  }) : null;
  return {feasible, proof, lines};
}

export function buildReview(catalog, inventory, receipt, corrections, replacementsByOrder) {
  const effective = effectiveExpiryMap(corrections);
  const destinationId = endpointByLabel(receipt.destination).id;
  const lines = receipt.lines.map(row => {
    const slot = evaluateDelivery(destinationId, receipt.day, row.band);
    const parcels = row.lots.map(parcel => parcelReview(receipt, row, parcel, effective));
    const affectedQuantity = parcels.filter(parcel => !parcel.ok)
      .reduce((sum, parcel) => sum + parcel.quantity, 0);
    const status = affectedQuantity > 0 ? 'AFFECTED' : 'OK';
    const proposal = status === 'AFFECTED'
      ? lineProposal(catalog, inventory, row, slot, parcels, effective)
      : null;
    return {
      sku:row.sku, name:row.name, band:row.band, unit:row.unit, life:row.life,
      day:receipt.day, quantity:row.quantity, dispatch:row.dispatch, arrival:row.arrival,
      status, affectedQuantity, parcels, proposal,
    };
  });
  const proposal = buildOrderProposal(catalog, inventory, receipt, effective, lines);
  const prior = replacementsByOrder.get(receipt.requestId) ?? [];
  const latest = prior.length ? prior[prior.length-1] : null;
  const replacedSkus = new Set(latest ? latest.lines.map(line => line.sku) : []);
  const affectedLines = lines.filter(line => line.status === 'AFFECTED');
  const state = affectedLines.length === 0 ? 'ORIGINAL_OK'
    : affectedLines.every(line => replacedSkus.has(line.sku)) ? 'REPLACED' : 'PENDING';
  return {
    number:receipt.number, requestId:receipt.requestId,
    destinationId, destinationLabel:receipt.destination, day:receipt.day,
    state, lines, proposal,
    replacement: latest ? publicReplacement(latest) : null,
    replacementCount: prior.length,
  };
}

// 接受补配时重算方案并生成待持久化记录；调用方负责串行化、扣库存与存档。
export function planReplacement(catalog, inventory, receipt, corrections, clean) {
  const review = buildReview(catalog, inventory, receipt, corrections, new Map());
  const proposal = review.proposal;
  demand(proposal && proposal.feasible && proposal.proof === clean.proof,
    409, 'REPLACEMENT_CHANGED', '补配候选或保质期条件已变化，请核对最新方案', proposal);
  // 只保留真正落在本单批次上的更正编号，便于事后追溯。
  const orderLotIds = new Set(receipt.lines.flatMap(row => row.lots.map(lot => lot.id)));
  const touchedCorrectionIds = corrections
    .filter(correction => orderLotIds.has(correction.lot))
    .map(correction => correction.id);
  const lines = proposal.lines.map(line => {
    const reviewLine = review.lines.find(item => item.sku === line.sku);
    const originals = reviewLine.parcels
      .filter(parcel => !parcel.ok)
      .map(parcel => ({id:parcel.lot, quantity:parcel.quantity, expiry:parcel.labelExpiry}));
    return {
      sku:line.sku, name:line.name, unit:line.unit, quantity:line.needed,
      originals, allocations:line.allocation.map(item => ({...item})),
    };
  });
  return {lines, correctionIds:touchedCorrectionIds, proof:proposal.proof};
}
