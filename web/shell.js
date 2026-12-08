const markup = `<main>
  <header class="hero">
    <div><p class="brand">本地农交会</p><h1>农品订货台</h1><p class="intro">浏览展品，按到货日和批次余量安排采购。</p></div>
    <button id="cart-open" class="primary" type="button">采购单 <span id="count">0</span></button>
  </header>
  <form id="search-form" role="search">
    <label>查找商品<input type="search" id="keyword" maxlength="100" placeholder="商品名称或编号"></label>
    <label>分类<select id="group">
      <option value="">全部分类</option><option value="grain">高原杂粮</option>
      <option value="fresh">鲜食玉米</option><option value="roots">薯类产品</option>
    </select></label>
    <button type="submit">查询</button>
  </form>
  <p id="status" role="status">正在加载展品</p>
  <section id="products" aria-label="展品目录"></section>
  <section id="panel" hidden aria-label="采购详情"></section>
  <footer class="site-foot">
    <a href="/corrections" id="correction-entry-link">场务 · 批次到期更正入口</a>
    <span>更正办理为独立工作台，普通目录浏览不会加载更正工具及其办理数据。</span>
  </footer>
</main>`;

export function shell({entry,style}) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'+
    '<meta name="viewport" content="width=device-width, initial-scale=1">'+
    '<title>农品订货台</title><link rel="stylesheet" href="/assets/'+style+'"></head>'+
    '<body>'+markup+'<script type="module" src="/assets/'+entry+'"></script></body></html>';
}

const correctionMarkup = `<main id="correction-page">
  <header class="hero correction-hero">
    <div>
      <p class="brand">发运前复核 · 场务工作台</p>
      <h1>批次到期更正</h1>
      <p class="intro">登记批次标签到期日更正，核对已承诺订货行的保质期影响；原确认凭据保留，受影响单据由买手核对并接受补配。</p>
    </div>
    <a class="button-link" href="/">返回订货台目录</a>
  </header>
  <p id="correction-status" class="correction-status" role="status">正在加载更正办理数据</p>
  <section id="correction-form-card" class="correction-card" aria-label="登记到期更正"></section>
  <section id="correction-records" class="correction-card" aria-label="更正登记记录"></section>
  <section id="correction-impact" aria-label="订货行影响清单"></section>
</main>`;

export function correctionShell(manifest) {
  const entry = manifest.entries?.correction ?? manifest.correctionEntry ?? manifest.entry;
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'+
    '<meta name="viewport" content="width=device-width, initial-scale=1">'+
    '<title>场务批次到期更正台</title><link rel="stylesheet" href="/assets/'+manifest.style+'"></head>'+
    '<body>'+correctionMarkup+
    '<script type="module" src="/assets/'+entry+'"></script></body></html>';
}
