import {e as element,b as businessDay,a as action,r as request,t as table,l as labelled,m as money,c as totals}from'./client-194a71b8.js';const STATE_TEXT = {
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

function createReviewSection(review,{signal,onChanged} = {}) {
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
}const recoveryKey = 'harvest-receipt-v1';

const issues = {
  MINIMUM:'未到起订数量',DAY_UNAVAILABLE:'所选日无法到货',
  BAND_UNAVAILABLE:'线路无法承运该温层',UNAVAILABLE:'符合发运日及保质期的库存不足',
};

function shipment(item) {
  return [
    item.band === 'chilled' ? '冷藏' : '常温',businessDay(item.dispatch),
    businessDay(item.arrival),item.units,money(item.charge),
  ];
}

function displayQuote(quote) {
  const container = element('div','',{id:'quote-result','data-feasible':quote.ready});
  const rows = quote.lines.map(row => {
    let detail;
    if (row.issue) {
      const amount = row.available !== undefined ? ' · 可用 '+row.available+' '+row.unit : '';
      detail = issues[row.issue]+amount;
    } else {
      detail = row.lots.map(lot => lot.id+' × '+lot.quantity+'（'+businessDay(lot.expiry)+'到期）').join('，');
    }
    return [row.name,row.quantity+' '+row.unit,detail,row.issue ? '不可报' : money(row.value)];
  });
  container.append(element('h3',quote.ready ? '报价明细' : '部分商品暂无法承诺'),
    table(['展品','采购量','批次或原因','商品金额'],rows),
    table(['温层','发货','到货','数量','运费'],quote.consignments.map(shipment)),
    totals(quote.subtotal,quote.freight,quote.total));
  return container;
}

function displayReceipt(receipt,{onReviewChanged,signal} = {}) {
  const section = element('section','',{id:'receipt','data-number':receipt.number});
  section.append(element('h3','已确认 · '+receipt.number),
    element('p',receipt.destination+' · '+businessDay(receipt.day)),
    element('p','确认编号 '+receipt.requestId,{id:'receipt-key'}),
    table(['展品','数量','确认批次'],receipt.lines.map(row => [
      row.name,row.quantity+' '+row.unit,row.lots.map(lot => lot.id+' × '+lot.quantity).join('，'),
    ])),
    totals(receipt.subtotal,receipt.freight,receipt.total),
    element('a','下载供货确认清单',{
      href:'/api/packing/'+encodeURIComponent(receipt.requestId),id:'packing-download',download:'',
    }));
  const review = receipt.review;
  const touched = review?.lines?.some(line => line.parcels.some(parcel => parcel.corrected));
  if (review && touched) {
    section.append(createReviewSection(review,{
      signal,
      onChanged:() => onReviewChanged?.(),
    }));
  }
  return section;
}

function mount(host, cart) {
  const destination = element('select','',{id:'destination',required:''});
  const day = element('select','',{id:'delivery-day'});
  for (let i=0;i<=6;i++) day.append(element('option',businessDay(i),{value:i}));
  const selection = element('div','',{id:'cart-lines'});
  const status = element('p','正在准备配送选项',{id:'quote-status',role:'status'});
  const result = element('div');
  const place = action('确认承诺',confirm,{id:'confirm',class:'primary'});
  const quote = action('核算报价',refresh,{id:'quote',class:'primary'});
  const restore = element('input','',{id:'order-key',placeholder:'确认编号',maxlength:48});
  try {
    restore.value = sessionStorage.getItem(recoveryKey) ?? '';
  } catch {
    restore.value = '';
  }
  const recover = action('找回单据',lookup,{id:'recover'});
  const controller = new AbortController();
  let dirty = 0;
  let loaded = false;
  let running = false;
  let active = null;
  let disposed = false;
  let recoveryId = 0;

  function controls() {
    if (disposed) return;
    place.disabled = running || !active;
    quote.disabled = running || !loaded || cart.count() === 0;
    destination.disabled = !loaded || running;
    day.disabled = running;
    for (const control of selection.querySelectorAll('input,button')) control.disabled = running;
  }

  function change() {
    dirty++;
    active = null;
    result.replaceChildren();
    if (loaded) status.textContent = '请按当前采购条件重新核算';
    controls();
  }

  function render() {
    const rows = cart.selection();
    const items = rows.map(row => {
      const quantity = element('input','',{type:'number',value:row.quantity,min:1,max:300,
        'aria-label':row.name+'采购量','data-quantity':row.sku});
      quantity.addEventListener('change',() => {
        if (!cart.set(row.sku,quantity.valueAsNumber)) quantity.value = row.quantity;
      });
      const count = element('td');
      count.append(quantity);
      const remove = element('td');
      remove.append(action('移除',() => cart.set(row.sku,0),{'aria-label':'移除'+row.name}));
      return [row.name,row.unit,count,remove];
    });
    selection.replaceChildren(items.length ? table(['展品','单位','采购量','操作'],items) :
      element('p','请先将展品加入采购单。'));
    controls();
  }

  function currentInput() {
    const lines = cart.selection().map(({sku,quantity}) => ({sku,quantity}));
    return {destination:destination.value,day:Number(day.value),lines};
  }

  async function refresh() {
    if (!loaded || running || !cart.count()) return;
    const token = ++dirty;
    active = null;
    running = true;
    controls();
    status.textContent = '正在核算';
    performance.mark('quote-submit');
    try {
      const version = await request('/api/quote',{data:currentInput(),signal:controller.signal});
      if (disposed || token !== dirty) return;
      result.replaceChildren(displayQuote(version));
      if (version.ready) {
        active = {requestId:'req-'+crypto.randomUUID(),pickup:version.pickup,proof:version.proof};
      }
      status.textContent = version.ready ? '可提交本次承诺' : '请调整采购量或配送条件';
      performance.mark('quote-result');
    } catch (error) {
      if (!disposed) status.textContent = error.message;
    } finally {
      running = false;
      controls();
    }
  }

  async function confirm() {
    if (!active || running) return;
    const pending = active;
    const token = ++dirty;
    running = true;
    controls();
    status.textContent = '正在确认库存承诺';
    performance.mark('confirm-submit');
    restore.value = pending.requestId;
    try {
      sessionStorage.setItem(recoveryKey,pending.requestId);
    } catch {
      // The visible receipt key remains available if storage is restricted.
    }
    try {
      const completed = await request('/api/orders',{data:pending,signal:controller.signal});
      if (disposed || token !== dirty) return;
      result.replaceChildren(displayReceipt(completed));
      active = null;
      status.textContent = completed.repeated ? '已找回原确认单据' : '已取得库存承诺';
      performance.mark('purchase-result');
    } catch (error) {
      if (disposed || token !== dirty) return;
      status.textContent = error.message;
      if (error.code === 'QUOTE_CHANGED') {
        active = null;
        result.replaceChildren(displayQuote(error.detail));
        status.textContent = '报价已变化，请核算后再次确认';
      }
    } finally {
      running = false;
      controls();
    }
  }

  async function lookup() {
    if (!restore.value) {
      status.textContent = '请填写确认编号';
      return;
    }
    const token = ++recoveryId;
    const version = dirty;
    try {
      const receipt = await request('/api/order/'+encodeURIComponent(restore.value.trim()),
        {signal:controller.signal});
      if (disposed || token !== recoveryId || version !== dirty) return;
      result.replaceChildren(displayReceipt(receipt,{onReviewChanged:refreshOrder,
        signal:controller.signal}));
      active = null;
      status.textContent = '已找回原确认单据';
      controls();
    } catch (error) {
      if (!disposed && token === recoveryId && version === dirty) status.textContent = error.message;
    }
  }

  // 接受补配后按同一确认编号重新取回单据，展示最新补配结果而不改动原凭据。
  async function refreshOrder() {
    const key = restore.value.trim();
    if (!key) return;
    try {
      const receipt = await request('/api/order/'+encodeURIComponent(key),{signal:controller.signal});
      if (disposed) return;
      result.replaceChildren(displayReceipt(receipt,{onReviewChanged:refreshOrder,
        signal:controller.signal}));
      status.textContent = '补配结果已更新';
      controls();
    } catch (error) {
      if (!disposed && error.name !== 'AbortError') status.textContent = error.message;
    }
  }

  const unsubscribe = cart.subscribe(() => {change(); render();});
  destination.addEventListener('change',change);
  day.addEventListener('change',change);
  host.replaceChildren(element('h2','采购单'),selection,
    labelled('配送地',destination),labelled('到货日',day),quote,place,status,result,
    element('h3','查询已确认单据'),labelled('确认编号',restore),recover);
  render();
  request('/api/delivery',{signal:controller.signal}).then(({destinations}) => {
    for (const item of destinations) destination.append(element('option',item.label,{value:item.id}));
    loaded = true;
    if (status.textContent === '正在准备配送选项') {
      status.textContent = '请选择配送条件并核算';
    }
    controls();
  }).catch(error => {
    if (!disposed) status.textContent = error.message;
  });
  return () => {
    disposed = true;
    controller.abort();
    unsubscribe();
  };
}export{mount};