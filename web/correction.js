import {businessDay} from '../market/contract.js';
import {action,element,request,table} from './client.js';

const statusLine = document.querySelector('#correction-status');
const formCard = document.querySelector('#correction-form-card');
const recordsCard = document.querySelector('#correction-records');
const impactSection = document.querySelector('#correction-impact');

function setStatus(text) {
  statusLine.textContent = text;
}

function bandLabel(band) {
  return band === 'chilled' ? '冷藏' : '常温';
}

function stateLabel(state) {
  return {
    ORIGINAL_OK:'可照原安排履行',
    PENDING:'受影响 · 待补配',
    REPLACED:'已补配',
  }[state] ?? state;
}

function stateClass(state) {
  return state === 'ORIGINAL_OK' || state === 'REPLACED' ? 'ok' : 'bad';
}

function buildForm(board, onSaved) {
  formCard.replaceChildren();
  const heading = element('h2','登记批次标签到期更正');
  const lotSelect = element('select','',{id:'correction-lot',required:''});
  const grouped = new Map();
  for (const batch of board.batches) {
    if (!grouped.has(batch.sku)) grouped.set(batch.sku,{name:batch.skuName,band:batch.band,items:[]});
    grouped.get(batch.sku).items.push(batch);
  }
  for (const [sku,group] of grouped) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = group.name+'（'+bandLabel(group.band)+' · '+sku+'）';
    for (const batch of group.items) {
      const option = element('option',
        batch.id+' · 标签到期 '+businessDay(batch.labelExpiry)+
        (batch.corrected ? ' · 已更正为 '+businessDay(batch.effectiveExpiry) : '')+
        ' · 账面 '+batch.quantity+' '+batch.unit,
        {value:batch.id});
      option.dataset.expiry = String(batch.labelExpiry);
      optgroup.append(option);
    }
    lotSelect.append(optgroup);
  }
  const expiry = element('input','',{id:'correction-expiry',type:'number',min:'0',max:'120',
    step:'1',required:'',placeholder:'展会日序，例如 3'});
  const expiryPreview = element('span','',{id:'correction-expiry-date',class:'date-preview'});
  const note = element('input','',{id:'correction-note',type:'text',maxlength:'200',
    placeholder:'更正原因或复核说明（可选）'});
  const preview = () => {
    const value = Number(expiry.value);
    expiryPreview.textContent = Number.isInteger(value) && value >= 0 && value <= 120
      ? '对应日期 '+businessDay(value) : '请输入 0–120 的整数日序';
  };
  expiry.addEventListener('input',preview);
  preview();
  const submit = action('登记更正',async () => {
    const value = Number(expiry.value);
    if (!lotSelect.value || !Number.isInteger(value) || value < 0 || value > 120) {
      setStatus('请选择批次并填写 0–120 的更正到期日序');
      return;
    }
    submit.disabled = true;
    setStatus('正在登记到期更正');
    const payload = {
      id:'corr-'+crypto.randomUUID(),
      lot:lotSelect.value, expiry:value, note:note.value.trim(),
    };
    try {
      const record = await request('/api/corrections',{data:payload});
      setStatus('已登记更正 '+record.id+'：'+record.lot+' 到期日更正为 '+businessDay(record.expiry)+
        '，影响清单已更新');
      expiry.value = '';
      note.value = '';
      preview();
      await onSaved();
    } catch (error) {
      setStatus(error.message);
      submit.disabled = false;
    }
  },{id:'correction-submit',class:'primary'});
  const form = element('form','',{id:'correction-form'});
  form.append(
    element('p','更正以展会首日（11月15日）为第 0 日；到期日按同一日序填写，系统按“更正到期日 − 到货日 ≥ 商品售卖天数”复核。'),
    (() => { const label = element('label','涉事批次'); label.append(lotSelect); return label; })(),
    (() => { const label = element('label','更正后到期日序'); label.append(expiry,expiryPreview); return label; })(),
    (() => { const label = element('label','备注'); label.append(note); return label; })(),
    submit,
  );
  form.addEventListener('submit',event => {
    event.preventDefault();
    if (!submit.disabled) submit.click();
  });
  formCard.append(heading,form);
}

function renderRecords(board) {
  recordsCard.replaceChildren();
  recordsCard.append(element('h2','更正登记记录（'+board.corrections.length+'）'));
  if (!board.corrections.length) {
    recordsCard.append(element('p','尚未登记更正。登记后此处保留全部更正凭据，重复编号提交不会产生重复记录。'));
    return;
  }
  recordsCard.append(table(['更正编号','批次','更正到期','备注','序号'],
    board.corrections.map(record => [
      element('code',record.id),
      record.lot,
      businessDay(record.expiry)+'（日序 '+record.expiry+'）',
      record.note || '—',
      String(record.seq),
    ])));
}

function renderImpact(board) {
  impactSection.replaceChildren();
  impactSection.append(element('h2','已承诺订货行影响核对（'+board.orders.length+' 单）'));
  if (!board.orders.length) {
    impactSection.append(element('p','账本中还没有已确认单据；先由买手完成采购确认，再进行发运前更正复核。'));
    return;
  }
  for (const review of board.orders) {
    const card = element('article','',{class:'impact-order','data-request-id':review.requestId,
      'data-order-number':review.number,'data-state':review.state});
    card.append(element('h3',review.number+' · '+review.destinationLabel+' · 到货 '+businessDay(review.day)));
    const head = element('p','',{class:'impact-head'});
    head.append(element('span','确认编号 '+review.requestId,{id:'impact-key'}),
      badge(stateLabel(review.state),stateClass(review.state)));
    card.append(head);
    const rows = review.lines.map(line => {
      const parcelText = line.parcels.map(parcel =>
        parcel.lot+'×'+parcel.quantity+'：'+businessDay(parcel.labelExpiry)+'→'+
        businessDay(parcel.effectiveExpiry)+(parcel.ok ? '✓' : '✗')).join('；');
      let plan = '—';
      if (line.status === 'AFFECTED') {
        if (line.proposal?.feasible) {
          plan = '可补配：'+line.proposal.allocation.map(item =>
            item.id+'×'+item.quantity).join('，');
        } else {
          plan = '无合格替代批次（可用 '+line.proposal?.available+'），待处理';
        }
      }
      return [
        line.name+'（'+line.sku+'）',
        line.quantity+' '+line.unit,
        badge(line.status==='AFFECTED' ? '受影响 '+line.affectedQuantity : '不受影响',
          line.status==='AFFECTED' ? 'bad' : 'ok'),
        parcelText,
        plan,
      ];
    });
    card.append(table(['订货行','采购量','行状态','批次到期核对','补配建议'],rows));
    if (review.replacement) {
      card.append(element('p','补配已接受：'+review.replacement.id+'，补配批次 '+
        review.replacement.lines.flatMap(line => line.allocations.map(a => a.id+'×'+a.quantity)).join('，'),
        {class:'impact-replaced'}));
    } else if (review.state === 'PENDING' && review.proposal?.feasible) {
      card.append(element('p','已有合格补配方案；买手在订货台“找回单据”后可核对并接受。',{class:'impact-hint'}));
    } else if (review.state === 'PENDING') {
      card.append(element('p','暂无合格补配；原单据保留原承诺并提示待处理。',{class:'impact-pending'}));
    }
    impactSection.append(card);
  }
}

function badge(text,kind) {
  return element('span',text,{class:'review-badge review-badge-'+kind});
}

async function load() {
  try {
    const board = await request('/api/corrections');
    document.body.dataset.correctionReady = 'true';
    buildForm(board,load);
    renderRecords(board);
    renderImpact(board);
    setStatus('已载入 '+board.batches.length+' 个批次与 '+board.orders.length+' 份已确认单据');
  } catch (error) {
    setStatus('更正数据加载失败：'+error.message);
  }
}

void load();
