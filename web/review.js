import {businessDay} from '../market/contract.js';
import {action,element,request,table} from './client.js';

const STATE_TEXT = {
  ORIGINAL_OK:'更正后仍满足原到货与售卖期承诺，本单可照原安排履行',
  PENDING:'原承诺继续保留 · 存在待处理的受影响行',
  REPLACED:'已接受补配，按补配结果履行',
};

function badge(text,kind) {
  return element('span',text,{class:'review-badge review-badge-'+kind});
}

function parcelTable(line) {
  return table(['承诺批次','数量','标签到期','更正后到期','要求不早于','保质期核对'],
    line.parcels.map(parcel => [
      parcel.lot,
      parcel.quantity+' '+line.unit,
      businessDay(parcel.labelExpiry),
      businessDay(parcel.effectiveExpiry),
      businessDay(parcel.requiredExpiry),
      parcel.ok ? badge('仍满足','ok') : badge('已不满足','bad'),
    ]));
}

function candidateTable(proposalLine) {
  if (!proposalLine) return null;
  const rows = proposalLine.allocation.length
    ? proposalLine.allocation.map(item => [
        item.id, item.quantity+' '+proposalLine.unit,
        businessDay(item.expiry), badge('选用','ok'),
      ])
    : proposalLine.candidates.map(lot => [
        lot.id, lot.quantity+' '+proposalLine.unit, businessDay(lot.expiry), '可选',
      ]);
  return table(['补配批次','可补数量','到期','方案'],rows);
}

function replacementBlock(replacement) {
  const block = element('div','',{id:'replacement-result','data-replacement-id':replacement.id});
  block.append(element('h4','补配结果 · '+replacement.id));
  block.append(element('p','补配登记号 '+replacement.id+'；原供货清单与确认凭据保持不变。'));
  for (const line of replacement.lines) {
    block.append(element('p',line.name+' · 补配 '+line.quantity+' '+line.unit,{class:'review-line-title'}));
    block.append(table(['补配批次','补配数量','补配到期'],
      line.allocations.map(item => [item.id,item.quantity+' '+line.unit,businessDay(item.expiry)])));
  }
  block.append(element('a','下载补配供货清单',{
    href:'/api/replacement-sheet/'+encodeURIComponent(replacement.requestId),
    id:'replacement-download',download:'',
  }));
  return block;
}

export function createReviewSection(review,{signal,onChanged} = {}) {
  const section = element('section','',{
    id:'order-review', 'data-state':review.state,
    'data-request-id':review.requestId, 'aria-label':'批次到期更正复核',
  });
  const status = element('p','',{id:'review-status',role:'status'});
  section.append(element('h3','批次到期更正复核'));
  section.append(element('p',STATE_TEXT[review.state] ?? review.state),
    badge(STATE_TEXT[review.state] ?? review.state,
      review.state === 'ORIGINAL_OK' ? 'ok' : review.state === 'REPLACED' ? 'ok' : 'pending'));

  for (const line of review.lines) {
    const card = element('div','',{class:'review-line','data-line-sku':line.sku,'data-line-status':line.status});
    card.append(element('h4',line.name+' · '+line.quantity+' '+line.unit),
      element('p','到货日 '+businessDay(line.day)+'，到货后需保留 '+line.life+' 天售卖期；受影响数量 '+
        line.affectedQuantity+' '+line.unit+'.'));
    card.append(parcelTable(line));
    if (line.status === 'AFFECTED' && line.proposal) {
      const proposalLine = review.proposal?.lines.find(item => item.sku === line.sku) ?? line.proposal;
      if (line.proposal.feasible) {
        card.append(element('p','核对建议：按到期先后选用以下替代批次，仍满足原到货日与售卖期承诺。'));
        card.append(candidateTable(proposalLine));
      } else {
        const reasons = [];
        if (line.proposal.excluded?.shelfLife) reasons.push('保质期不足 '+line.proposal.excluded.shelfLife);
        if (line.proposal.excluded?.notReady) reasons.push('未到可发货日 '+line.proposal.excluded.notReady);
        if (line.proposal.excluded?.depleted) reasons.push('批次耗尽 '+line.proposal.excluded.depleted);
        card.append(element('p','暂无满足原承诺的替代批次（可用 '+line.proposal.available+
          ' '+line.unit+(reasons.length ? '；'+reasons.join('，') : '')+'）。单据保留原承诺，标记待处理。',
          {class:'review-pending'}));
      }
    }
    section.append(card);
  }

  if (review.replacement) section.append(replacementBlock(review.replacement));

  if (review.state === 'PENDING' && review.proposal?.feasible && review.proposal.proof) {
    const acceptStatus = element('p','',{id:'replacement-status',role:'status'});
    const accept = action('核对并接受补配',async () => {
      accept.disabled = true;
      acceptStatus.textContent = '正在按当前库存确认补配方案';
      const payload = {
        id:'repl-'+crypto.randomUUID(),
        requestId:review.requestId,
        proof:review.proposal.proof,
      };
      try {
        const result = await request('/api/replacements',{data:payload,signal});
        acceptStatus.textContent = result.repeated ? '已找回原补配结果' : '补配已确认，替代批次库存已扣减';
        onChanged?.({accepted:true,result});
      } catch (error) {
        acceptStatus.textContent = error.message;
        accept.disabled = false;
        if (error.code === 'REPLACEMENT_CHANGED') onChanged?.({changed:true,detail:error.detail});
      }
    },{id:'replacement-accept',class:'primary'});
    section.append(accept,acceptStatus);
  } else if (review.state === 'PENDING') {
    section.append(element('p','没有可接受的补配方案；请等待场务处理或新批次入库。重复提交不会改变原承诺。',
      {class:'review-pending'}));
  }
  section.append(status);
  return section;
}
