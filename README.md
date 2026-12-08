# 农品订货台

农交会批发买手可按目录查看展品，查阅一件商品的可发货日和批次余量，再对整份采购单核算到货资格、分批供货与运费。示例中展馆可自提，大同集散点仅承接常温货，杭州城区有单独的冷藏运费和停运日。商品、时间、价格、库存与订单为本地合成样本。

报价明确列出批次、到期时间、商品金额和按温层合并的发运费用。提交时服务会核对这些承诺；因并发下单导致批次变化后，买手需重新核算并确认。已确认单据可用确认编号找回，也可下载供货清单。演示服务只监听回环地址，适用于本地单进程订货。

## 本地运行

在使用 Node.js 22.23.4 与锁定依赖的环境中运行：

```sh
npm test
npm run build
npm start
```

浏览器访问 `http://127.0.0.1:4173`。可设置 `PORT`、`HARVEST_ARCHIVE`。服务使用订单档案保留已确认承诺，无需网络或第三方服务。确认编号用于复查单据，应由买手保管。

`npm run acceptance` 用固定 Chromium 比较两种真实 Rollup 发布。用桌面与窄屏压力样本分别访问目录、按需打开批次及采购功能并争抢同一批次；输出浏览器时序、实际网络字节、脚本加载与供货清单核对结果。可用 `HARVEST_CHROMIUM` 指向对应的 Chromium 可执行文件。详细报告在 `reports/browser-report.json`。

`npm run correction-check` 用同一固定 Chromium 跑发运前到期更正复核：分别构造“更正后仍满足保质期”（第 0 日到货、批次到期更正到第 3 日，恰好保留 3 天售卖期）与“确实失效”（第 1 日到货、同一更正使边界批次失效）两个隔离归档场景，在 Chromium 中由场务登记更正、买手找回单据核对并正式接受补配，比较接受前后的页面显示、原供货清单与补配清单下载内容、请求与重复提交；随后重启同一归档核对更正记录、原供货清单和补配结果仍可分别查到；最后只浏览普通目录，断言不请求更正页面、更正工具脚本或 `/api/corrections`、`/api/replacements` 数据。证据写入 `reports/correction-report.json`。

## 到期更正与补配

发运前复核发现批次标签到期日需要更正时，场务使用独立工作台 `GET /corrections`（首页页脚有入口链接；该页面与 `correction-[hash].js` 是独立 Rollup 入口，普通目录首屏闭包不含它）：

- `GET /api/corrections` 返回全部更正记录、批次看板（标签到期日、更正后有效到期日、账面余量）以及每份已确认单据的逐行影响核对：每个承诺批次按“更正到期日 − 到货日 ≥ 商品售卖天数”判定，标明受影响数量与合格替代方案。
- `POST /api/corrections` 接收 `{id, lot, expiry, note}`，`expiry` 为展会日序整数（首日 11 月 15 日为 0）；同一 `id` 重试返回原记录。更正只改变复核口径，不重写已确认凭据。

买手在采购单中用确认编号找回单据时，`GET /api/order/<requestId>` 在原回执外附带 `review`：受影响行展示批次到期核对与替代批次方案（候选仍按原配送日、温层和售卖期承诺，并用当前库存核算）。

- `POST /api/replacements` 接收 `{id, requestId, proof}`，`proof` 是服务端方案指纹；接受时在串行账本队列中按最新库存与更正口径重算，候选被别单占用或条件变化时返回 409 `REPLACEMENT_CHANGED` 及新方案。同一 `id` 重复提交只返回原补配结果（200 `repeated`），不重复扣库存。
- `GET /api/replacement/<requestId>` 查补配结果；`GET /api/replacement-sheet/<requestId>` 下载与原供货清单分开的补配 CSV（`<order>-replacement.csv`）。
- 没有合格替代批次时，单据状态为 `PENDING`，原回执与原 `GET /api/packing/<requestId>` 供货清单保持不变，页面提示待处理。
- 更正、补配与原承诺一起原子写入订单档案（schema 2，兼容读取 schema 1）；重启回放后三类凭据均可分别查询。

## 业务入口

- `GET /api/catalog` 支持 `q` 和 `group`。商品批次通过 `GET /api/product/<sku>` 单独读取。
- `GET /api/delivery` 列出配送方案。`POST /api/quote` 接收 `destination`、`day`、`lines`。其中 `day` 从合成展会首日起算，`lines` 由 `sku` 与 `quantity` 组成。
- `POST /api/orders` 接收 `requestId`、`pickup` 和报价返回的 `proof`。报价对应的承诺变化时返回 409 及当前报价。相同确认请求可重试。
- `GET /api/order/<requestId>` 找回承诺（含到期更正复核 `review`），`GET /api/packing/<requestId>` 下载按温层分组的供货清单。
- 场务更正台：`GET /corrections`；更正数据 `GET/POST /api/corrections`；补配接受 `POST /api/replacements`、结果 `GET /api/replacement/<requestId>`、补配清单 `GET /api/replacement-sheet/<requestId>`。
