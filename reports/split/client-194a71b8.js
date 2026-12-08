function money(minor) {
  return '¥' + (minor / 100).toFixed(2);
}

function businessDay(day) {
  return new Intl.DateTimeFormat('zh-CN',{
    timeZone:'Asia/Shanghai', month:'long', day:'numeric',
  }).format(new Date(Date.UTC(2026, 10, 15 + day)));
}function element(tag,text='',attrs={}) {
  const item = document.createElement(tag);
  item.textContent = text;
  for (const [name,value] of Object.entries(attrs)) item.setAttribute(name,value);
  return item;
}

function action(text,handler,attrs={}) {
  const button = element('button',text,{type:'button',...attrs});
  button.addEventListener('click',handler);
  return button;
}

function labelled(label,input) {
  const wrap = element('label',label);
  wrap.append(input);
  return wrap;
}

async function request(path, {data,signal} = {}) {
  const response = await fetch(path,{
    signal,
    ...(data ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)} : {}),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.message),result,{status:response.status});
  return result;
}

function table(headings,rows) {
  const output = element('table');
  const head = element('thead');
  const fields = element('tr');
  for (const title of headings) fields.append(element('th',title,{scope:'col'}));
  head.append(fields);
  const body = element('tbody');
  for (const row of rows) {
    const record = element('tr');
    for (const value of row) record.append(value instanceof HTMLElement ? value : element('td',String(value)));
    body.append(record);
  }
  output.append(head,body);
  return output;
}

function totals(goods,freight,total) {
  const detail = element('dl','',{class:'totals'});
  for (const [title,value] of [['商品小计',goods],['发运费用',freight],['合计',total]]) {
    detail.append(element('dt',title),element('dd',money(value)));
  }
  return detail;
}export{action as a,businessDay as b,totals as c,element as e,labelled as l,money as m,request as r,table as t};