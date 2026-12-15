/**
 * 生成「调解协议登记表」xlsx 模板：以案管导入表为样式底，重建表头与列定义。
 * 用法：node tools/gen-agreement-template.mjs
 * 产物：resources/templates/agreement-register.xlsx + 桌面副本（开发态）
 */
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate'
import fs from 'node:fs'
import path from 'node:path'

const SRC = 'C:/Users/Haitang/Desktop/测/默认表.xlsx'
const OUT_DIR = 'F:/Code_Project/Tool_Files/LingyuStudio/apps/lingyu/src-tauri/resources/templates'
const DESKTOP_COPY = 'C:/Users/Haitang/Desktop/测/调解协议登记表.xlsx'

const FIXED = [
  ['案件编号', 18, 'org'], ['调解组织', 30, 'org'], ['委派法院', 24, 'org'],
  ['调号', 22, 'org'], ['法院案号', 22, 'org'], ['案由', 18, 'org'], ['调解员', 12, 'org'],
  ['调解来源', 12, 'org'], ['协议签订日期', 15, 'org'], ['协议生效日期', 15, 'org'],
  ['履行开始日期', 15, 'org'], ['履行截止日期', 15, 'org'], ['是否司法确认', 13, 'org'],
  ['司法确认期限（日）', 16, 'org'], ['调解结果', 14, 'org'],
]
const PARTY = ['姓名', '主体类型', '性别', '民族', '出生日期', '证件类型', '证件号码', '联系电话', '住宅地址', '户籍地址', '管辖区']
const APPL_N = 3
const DEF_N = 5
const AGENT_N = 2
const AGENT = ['姓名', '身份', '执业证号', '所在单位', '联系电话', '联系地址', '证件号码']
const MONEY = [
  ['欠款本金', 14], ['利息', 14], ['律师费', 12], ['其他费用', 12], ['合计金额', 14],
  ['利率标准', 26], ['利息起算日', 15], ['利息截止日', 15], ['还款方式', 14],
  ['分期期数', 10], ['首期金额', 12], ['首期日期', 14], ['末期金额', 12], ['末期日期', 14],
  ['履约情况', 14], ['违约条款', 30], ['放弃其他请求', 26], ['生效条件', 26],
  ['其他约定', 30], ['备注', 24],
]

/** 列宽：按字段语义给宽度 */
const widthOf = (name, base) => {
  if (/地址|所在单位|条款|约定|利率标准|放弃|生效条件|备注|调解组织/.test(name)) return Math.max(base, 26)
  if (/姓名|性别|民族|身份证|证件号码|电话|管辖区|日期|金额|期数|编号|期限/.test(name)) return Math.max(base, 13)
  return base
}

const cols = []
const push = (name, w, block) => cols.push({ name, w: widthOf(name, w), block })

for (const [n, w, b] of FIXED) push(n, w, b)
for (let i = 1; i <= APPL_N; i++) for (const f of PARTY) push(`申请人${i}${f}`, 14, 'appl')
for (let i = 1; i <= DEF_N; i++) {
  for (const f of PARTY) push(`被申请人${i}${f}`, 14, 'def')
  push(`被申请人${i}与申请人关系`, 16, 'def')
}
for (let i = 1; i <= AGENT_N; i++) for (const f of AGENT) push(`代理人${i}${f}`, 16, 'agent')
for (const [n, w] of MONEY) push(n, w, 'money')

const N = cols.length
const numToCol = (n) => {
  let s = ''
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26) }
  return s
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** 表头样式：沿用底模板 cellXfs 索引（3 深蓝灰 / 9 浅绿 / 12 浅蓝绿 / 13 紫灰 / 14 橙灰） */
const HEADER_STYLE = { org: 3, appl: 9, def: 12, agent: 13, money: 14 }
const DATA_STYLE = 15

const colXml = cols.map((c, i) =>
  `<col min="${i + 1}" max="${i + 1}" width="${c.w}" style="2" customWidth="1"/>`).join('')
const row1 = cols.map((c, i) =>
  `<c r="${numToCol(i + 1)}1" s="${HEADER_STYLE[c.block]}" t="inlineStr"><is><t xml:space="preserve">${esc(c.name)}</t></is></c>`).join('')
const row2 = cols.map((c, i) => `<c r="${numToCol(i + 1)}2" s="${DATA_STYLE}"/>`).join('')
const last = numToCol(N)

const files = unzipSync(new Uint8Array(fs.readFileSync(SRC)))
let xml = strFromU8(files['xl/worksheets/sheet1.xml'])

const headEnd = xml.indexOf('<cols>')
if (headEnd < 0) throw new Error('模板缺少 <cols>')
let head = xml.slice(0, headEnd)
head = head.replace(/<dimension ref="[^"]*"\/>/, `<dimension ref="A1:${last}2"/>`)

let tail = xml.slice(xml.indexOf('</sheetData>') + '</sheetData>'.length)
// 新表不复用旧表的数据验证与表格保护（它们绑定在旧列位上）
tail = tail.replace(/<sheetProtection[^>]*\/>/g, '').replace(/<dataValidations[\s\S]*?<\/dataValidations>/g, '')

const sheet = `${head}<cols>${colXml}</cols><sheetData>`
  + `<row r="1" s="1" customFormat="1" ht="42" customHeight="1" spans="1:${N}">${row1}</row>`
  + `<row r="2" customHeight="1" spans="1:${N}">${row2}</row>`
  + `</sheetData>${tail}`

files['xl/worksheets/sheet1.xml'] = strToU8(sheet)
// 子表名改成业务名（沿用底模板的 workbook.xml，只换 name）
if (files['xl/workbook.xml']) {
  const wb = strFromU8(files['xl/workbook.xml']).replace(/(<sheet\b[^>]*\bname=")[^"]*(")/, '$1调解协议登记$2')
  files['xl/workbook.xml'] = strToU8(wb)
}
const out = zipSync(files, { level: 6 })

fs.mkdirSync(OUT_DIR, { recursive: true })
fs.writeFileSync(path.join(OUT_DIR, 'agreement-register.xlsx'), out)
fs.writeFileSync(DESKTOP_COPY, out)
console.log(`columns=${N} lastCol=${last} bytes=${out.length}`)
console.log(cols.slice(0, 16).map((c) => c.name).join(' | '))
console.log('...', cols.slice(-6).map((c) => c.name).join(' | '))
