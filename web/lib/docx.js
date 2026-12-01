'use strict';
/**
 * 手写最小 OOXML：用 Node 内置模块生成一个标准 .docx（Word / WPS 可直接打开）。
 * 零第三方依赖：自己实现 CRC32 + ZIP（store 模式）+ 最小 WordprocessingML 包。
 * 只做「错词本导出」这一类结构化表格文档，不追求覆盖 OOXML 全部特性。
 */
const fs = require('fs');
const path = require('path');
const store = require('./store');

/** 标准 CRC32（逐位实现，表格文档很小，性能足够）。 */
function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    let c = (crc ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = (c & 1) ? ((c >>> 1) ^ 0xEDB88320) : (c >>> 1);
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xffff, 0); return b; }
function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; }

/** DOS 日期/时间（固定用当前本地时间；不影响打开）。 */
function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  return { date, time };
}

/**
 * 打包 ZIP（store 模式，compression method = 0）。
 * entries: [{ name: 'word/document.xml', data: Buffer|string }]
 */
function zipStore(entries) {
  const { date, time } = dosDateTime(new Date());
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const dataBuf = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    const crc = crc32(dataBuf);
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(time), u16(date),
      u32(crc), u32(dataBuf.length), u32(dataBuf.length),
      u16(nameBuf.length), u16(0), nameBuf, dataBuf,
    ]);
    const central = Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(time), u16(date),
      u32(crc), u32(dataBuf.length), u32(dataBuf.length),
      u16(nameBuf.length), u16(0), u16(0), u16(0), u16(0), u32(0),
      u32(offset), nameBuf,
    ]);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0),
    u16(entries.length), u16(entries.length),
    u32(centralBuf.length), u32(localBuf.length), u16(0),
  ]);
  return Buffer.concat([localBuf, centralBuf, eocd]);
}

function xmlEsc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
    // 去掉 XML 1.0 不允许的控制字符
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function contentTypes() {
  return XML_DECL +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    '</Types>';
}

function rootRels() {
  return XML_DECL +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
    '</Relationships>';
}

function docRels() {
  return XML_DECL +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';
}

function stylesXml() {
  return XML_DECL +
    '<w:styles xmlns:w="' + NS_W + '">' +
    '<w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="SimSun" w:cs="Calibri"/>' +
    '<w:sz w:val="21"/><w:szCs w:val="21"/>' +
    '</w:rPr></w:rPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>' +
    '<w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style>' +
    '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/>' +
    '<w:tblPr><w:tblBorders>' +
    '<w:top w:val="single" w:sz="4" w:color="BFBFBF"/><w:left w:val="single" w:sz="4" w:color="BFBFBF"/>' +
    '<w:bottom w:val="single" w:sz="4" w:color="BFBFBF"/><w:right w:val="single" w:sz="4" w:color="BFBFBF"/>' +
    '<w:insideH w:val="single" w:sz="4" w:color="BFBFBF"/><w:insideV w:val="single" w:sz="4" w:color="BFBFBF"/>' +
    '</w:tblBorders></w:tblPr></w:style>' +
    '</w:styles>';
}

function coreXml(title) {
  const now = new Date().toISOString();
  return XML_DECL +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    '<dc:title>' + xmlEsc(title) + '</dc:title>' +
    '<dc:creator>七年级上册英语单词背记网页</dc:creator>' +
    '<cp:lastModifiedBy>单机版导出</cp:lastModifiedBy>' +
    '<dcterms:created xsi:type="dcterms:W3CDTF">' + now + '</dcterms:created>' +
    '<dcterms:modified xsi:type="dcterms:W3CDTF">' + now + '</dcterms:modified>' +
    '</cp:coreProperties>';
}

function appXml() {
  return XML_DECL +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ' +
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
    '<Application>Grade7 Word Recite (built-in OOXML writer)</Application>' +
    '</Properties>';
}

function para(text, opts) {
  const o = opts || {};
  const rPr = o.bold ? '<w:rPr><w:b/>' + (o.size ? '<w:sz w:val="' + o.size + '"/>' : '') + '</w:rPr>' : '';
  return '<w:p><w:pPr>' + (o.after ? '<w:spacing w:after="' + o.after + '"/>' : '') + '</w:pPr>' +
    '<w:r>' + rPr + '<w:t xml:space="preserve">' + xmlEsc(text) + '</w:t></w:r></w:p>';
}

function cell(text, width, header) {
  const shade = header ? '<w:shd w:val="clear" w:color="auto" w:fill="DCEAF7"/>' : '';
  const rPr = header ? '<w:rPr><w:b/></w:rPr>' : '';
  return '<w:tc><w:tcPr><w:tcW w:w="' + (width || 1600) + '" w:type="dxa"/>' + shade + '</w:tcPr>' +
    '<w:p><w:r>' + rPr + '<w:t xml:space="preserve">' + xmlEsc(text) + '</w:t></w:r></w:p></w:tc>';
}

function tableXml(headers, rows, widths) {
  const total = (widths || headers.map(() => 1600)).reduce((a, b) => a + b, 0);
  const grid = (widths || headers.map(() => 1600)).map((w) => '<w:gridCol w:w="' + w + '"/>').join('');
  const headRow = '<w:tr><w:trPr><w:tblHeader/></w:trPr>' +
    headers.map((h, i) => cell(h, (widths || [])[i] || 1600, true)).join('') + '</w:tr>';
  const bodyRows = rows.map((r) => '<w:tr>' +
    r.map((v, i) => cell(v, (widths || [])[i] || 1600, false)).join('') + '</w:tr>').join('');
  return '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/>' +
    '<w:tblW w:w="' + total + '" w:type="dxa"/>' +
    '<w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>' + grid + '</w:tblGrid>' +
    headRow + bodyRows + '</w:tbl>';
}

function documentXml({ title, subtitle, metaLines, headers, rows, widths, footer }) {
  let body = '';
  body += para(title, { bold: true, size: 36, after: 120 });
  if (subtitle) body += para(subtitle, { after: 160 });
  (metaLines || []).forEach((m) => { body += para(m, { after: 60 }); });
  body += para('', { after: 120 });
  if (headers && headers.length) body += tableXml(headers, rows || [], widths);
  if (footer) { body += para('', { after: 120 }); body += para(footer); }
  // 表格后必须有段落，否则部分 Word 版本会报「文档损坏」
  body += para('');
  body += '<w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>' +
    '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" ' +
    'w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>';
  return XML_DECL +
    '<w:document xmlns:w="' + NS_W + '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<w:body>' + body + '</w:body></w:document>';
}

/**
 * 生成 .docx Buffer。
 * opts: { title, subtitle, metaLines:[], headers:[], rows:[[...]], widths:[], footer }
 */
function buildDocx(opts) {
  const o = opts || {};
  const entries = [
    { name: '[Content_Types].xml', data: contentTypes() },
    { name: '_rels/.rels', data: rootRels() },
    { name: 'word/document.xml', data: documentXml(o) },
    { name: 'word/_rels/document.xml.rels', data: docRels() },
    { name: 'word/styles.xml', data: stylesXml() },
    { name: 'docProps/core.xml', data: coreXml(o.title || '导出文档') },
    { name: 'docProps/app.xml', data: appXml() },
  ];
  return zipStore(entries);
}

/** 写入 export 目录，返回绝对路径。 */
function writeDocx(filename, opts) {
  fs.mkdirSync(store.EXPORT_DIR, { recursive: true });
  const target = path.join(store.EXPORT_DIR, filename);
  fs.writeFileSync(target, buildDocx(opts));
  store.logLine('INFO', `导出 Word ${filename}`);
  return target;
}

module.exports = { crc32, zipStore, buildDocx, writeDocx, xmlEsc };
