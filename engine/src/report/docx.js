// Minimal DOCX (WordprocessingML) builder for the hydraulic report. No dependencies:
// paragraphs with runs, numbered headings, tables with a repeated header row, PNG figures,
// numbered captions, a table of contents field, header and footer with page numbers.
// A4 portrait, 2,5 cm margins, Spanish (Chile) language tags.

import { zip } from "./zip-writer.js";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const EMU_PER_CM = 360000;
const TEXT_WIDTH_CM = 16; // 21 cm − 2 × 2,5 cm

/**
 * @typedef {string | { t: string, b?: boolean, i?: boolean, sub?: boolean, sup?: boolean, color?: string, size?: number }} Run
 */

function runXml(r) {
  if (typeof r === "string") r = { t: r };
  let pr = "";
  if (r.b) pr += "<w:b/>";
  if (r.i) pr += "<w:i/>";
  if (r.color) pr += `<w:color w:val="${r.color}"/>`;
  if (r.size) pr += `<w:sz w:val="${r.size}"/><w:szCs w:val="${r.size}"/>`;
  if (r.sub) pr += '<w:vertAlign w:val="subscript"/>';
  if (r.sup) pr += '<w:vertAlign w:val="superscript"/>';
  const parts = String(r.t ?? "").split("\n");
  return parts.map((t, k) => `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ""}${k ? "<w:br/>" : ""}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>`).join("");
}
const runsXml = (runs) => (Array.isArray(runs) ? runs : [runs]).map(runXml).join("");

function pXml(runs, o = {}) {
  let pr = "";
  if (o.style) pr += `<w:pStyle w:val="${o.style}"/>`;
  if (o.keepNext) pr += "<w:keepNext/>";
  if (o.pageBreakBefore) pr += "<w:pageBreakBefore/>";
  if (o.numId) pr += `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${o.numId}"/></w:numPr>`;
  if (o.spacingAfter != null) pr += `<w:spacing w:after="${o.spacingAfter}"/>`;
  if (o.align) pr += `<w:jc w:val="${o.align}"/>`;
  return `<w:p>${pr ? `<w:pPr>${pr}</w:pPr>` : ""}${runsXml(runs)}</w:p>`;
}

export class Docx {
  /** @param {{ title: string, header?: string, footer?: string, draft?: boolean, author?: string }} o */
  constructor(o) {
    this.o = o;
    this.body = [];
    this.media = [];
    this.counters = [0, 0, 0];
    this.tables = 0;
    this.figures = 0;
    // The same content as neutral blocks (HIDRO-CONTRACT §4.9, `memoria.blocks.json`): what another document —
    // the memoria of the whole obra — needs to carry these chapters without re-reading the runs. Recorded by the
    // public calls below; a call made from inside another (a table's caption and source) is not recorded twice.
    this.blocks = [];
    this.partName = "cover";
    this.depth = 0;
  }

  /** Which part of the document the next blocks belong to: cover, body or annex. */
  part(name) { this.partName = name; return this; }
  rec(block, fn) {
    if (this.depth === 0) this.blocks.push({ ...block, part: this.partName });
    this.depth++;
    try { return fn(); } finally { this.depth--; }
  }

  /** Cover title / subtitle lines. */
  title(text) { return this.rec({ t: "title", text }, () => { this.body.push(pXml(text, { style: "Title" })); return this; }); }
  subtitle(text) { return this.rec({ t: "subtitle", text }, () => { this.body.push(pXml(text, { style: "Subtitle" })); return this; }); }

  /** Numbered heading (1., 1.1, 1.1.1); returns the number string. */
  h(level, text, { pageBreak = false } = {}) {
    if (this.depth === 0) this.blocks.push({ t: "h", level, text, part: this.partName });
    this.counters[level - 1]++;
    for (let k = level; k < this.counters.length; k++) this.counters[k] = 0;
    const num = this.counters.slice(0, level).join(".") + (level === 1 ? "." : "");
    this.body.push(pXml(`${num} ${text}`, { style: `Heading${level}`, pageBreakBefore: pageBreak }));
    return num;
  }

  /** Unnumbered heading (annexes, table of contents). */
  hPlain(level, text, { pageBreak = false } = {}) { return this.rec({ t: "hPlain", level, text }, () => { this.body.push(pXml(text, { style: `Heading${level}`, pageBreakBefore: pageBreak })); return this; }); }

  p(runs, o = {}) { return this.rec({ t: "p", runs }, () => { this.body.push(pXml(runs, o)); return this; }); }
  note(runs) { return this.rec({ t: "note", runs }, () => { this.body.push(pXml(runs, { style: "Nota" })); return this; }); }
  warn(runs) { return this.rec({ t: "warn", runs }, () => { this.body.push(pXml(runs, { style: "Alerta" })); return this; }); }
  bullets(items) { return this.rec({ t: "bullets", items }, () => { for (const it of items) this.body.push(pXml(it, { style: "Vineta", numId: 1 })); return this; }); }
  pageBreak() { this.body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>'); return this; }

  /** Table of contents field (Word fills it on open; LibreOffice on update). */
  toc(label = "Índice") {
    if (this.depth === 0) this.blocks.push({ t: "toc", part: this.partName });
    this.body.push(pXml(label, { style: "TituloIndice" }));
    this.body.push(
      '<w:p><w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-2" \\h \\z \\u </w:instrText></w:r>' +
      '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' + runXml({ t: "Actualice el índice (clic derecho → Actualizar campo).", i: true, color: "6B7B88" }) +
      '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>');
    return this;
  }

  caption(kind, text) {
    const n = kind === "Tabla" ? ++this.tables : ++this.figures;
    this.body.push(pXml([{ t: `${kind} ${n}: `, b: true }, text], { style: "Caption", keepNext: kind === "Tabla" }));
    return n;
  }

  /**
   * @param {{ head: string, w?: number, align?: "left"|"right"|"center" }[]} cols widths in cm (scaled to the text width)
   * @param {(Run|Run[])[][]} rows @param {{ caption?: string, source?: string, small?: boolean }} [o]
   */
  table(cols, rows, o = {}) { return this.rec({ t: "table", cols, rows, caption: o.caption ?? null, source: o.source ?? null, small: !!o.small }, () => this.tableXml(cols, rows, o)); }
  tableXml(cols, rows, o) {
    if (o.caption) this.caption("Tabla", o.caption);
    const total = cols.reduce((a, c) => a + (c.w ?? 1), 0);
    const tw = cols.map((c) => Math.round(((c.w ?? 1) / total) * TEXT_WIDTH_CM * 567));
    const size = o.small ? 16 : 18;
    const cell = (content, k, head) => {
      const al = cols[k].align ?? "left";
      const runs = (Array.isArray(content) ? content : [content]).map((r) => (typeof r === "string" ? { t: r, size, b: head } : { size, b: head, ...r }));
      return `<w:tc><w:tcPr><w:tcW w:w="${tw[k]}" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="DCE6EE"/>' : ""}</w:tcPr>` +
        `<w:p><w:pPr><w:spacing w:before="20" w:after="20"/><w:jc w:val="${al}"/></w:pPr>${runsXml(runs)}</w:p></w:tc>`;
    };
    const head = `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${cols.map((c, k) => cell(c.head, k, true)).join("")}</w:tr>`;
    const body = rows.map((r) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${r.map((c, k) => cell(c, k, false)).join("")}</w:tr>`).join("");
    this.body.push(`<w:tbl><w:tblPr><w:tblStyle w:val="TablaNxh"/><w:tblW w:w="${tw.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr>` +
      `<w:tblGrid>${tw.map((w) => `<w:gridCol w:w="${w}"/>`).join("")}</w:tblGrid>${head}${body}</w:tbl>`);
    if (o.source) this.note(o.source);
    else this.body.push(pXml("", { spacingAfter: 60 }));
    return this;
  }

  /** PNG figure scaled to `widthCm` (default the text width), with a numbered caption below. */
  image(png, pxW, pxH, caption, widthCm = TEXT_WIDTH_CM) {
    return this.rec({ t: "image", file: `figura-${this.media.length + 1}.png`, pxW, pxH, caption: caption ?? null, widthCm }, () => this.imageXml(png, pxW, pxH, caption, widthCm));
  }
  imageXml(png, pxW, pxH, caption, widthCm) {
    const id = this.media.length + 1;
    this.media.push({ name: `image${id}.png`, data: png });
    const cx = Math.round(widthCm * EMU_PER_CM), cy = Math.round((cx * pxH) / pxW);
    const rid = `rIdImg${id}`;
    this.body.push(`<w:p><w:pPr><w:keepNext/><w:jc w:val="center"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">` +
      `<wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Figura ${id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
      `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="image${id}.png"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>` +
      `</wp:inline></w:drawing></w:r></w:p>`);
    if (caption) this.caption("Figura", caption);
    return this;
  }

  /** @returns {Buffer} */
  build() {
    const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
    const sect = '<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/><w:footerReference w:type="default" r:id="rIdFooter"/>' +
      '<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1418" w:right="1418" w:bottom="1418" w:left="1418" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr>';
    const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${NS}><w:body>${this.body.join("")}${sect}</w:body></w:document>`;
    const hdrRuns = [{ t: this.o.header ?? this.o.title, size: 16, color: "6B7B88" }];
    if (this.o.draft) hdrRuns.push({ t: "    BORRADOR — revisar alertas de trazabilidad", size: 16, b: true, color: "B03A2E" });
    const header = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:hdr ${NS}>${pXml(hdrRuns, { style: "Encabezado" })}</w:hdr>`;
    const fld = (code) => `<w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:t>1</w:t></w:r><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r>`;
    const footer = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:ftr ${NS}><w:p><w:pPr><w:pStyle w:val="Encabezado"/><w:jc w:val="right"/></w:pPr>` +
      `${runXml({ t: `${this.o.footer ?? ""}    página `, size: 16, color: "6B7B88" })}${fld("PAGE")}${runXml({ t: " de ", size: 16, color: "6B7B88" })}${fld("NUMPAGES")}</w:p></w:ftr>`;
    const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '<Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
      '<Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
      '<Relationship Id="rIdHeader" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>' +
      '<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>' +
      this.media.map((m, k) => `<Relationship Id="rIdImg${k + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.name}"/>`).join("") +
      "</Relationships>";
    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
      `<dc:title>${esc(this.o.title)}</dc:title><dc:creator>${esc(this.o.author ?? "nxh (nodex-harness)")}</dc:creator><dc:language>es-CL</dc:language>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`;
    const app = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>nxh (nodex-harness)</Application></Properties>`;
    return zip([
      { name: "[Content_Types].xml", data: CONTENT_TYPES },
      { name: "_rels/.rels", data: ROOT_RELS },
      { name: "docProps/core.xml", data: core },
      { name: "docProps/app.xml", data: app },
      { name: "word/document.xml", data: document },
      { name: "word/styles.xml", data: STYLES },
      { name: "word/settings.xml", data: SETTINGS },
      { name: "word/numbering.xml", data: NUMBERING },
      { name: "word/header1.xml", data: header },
      { name: "word/footer1.xml", data: footer },
      { name: "word/_rels/document.xml.rels", data: rels },
      ...this.media.map((m) => ({ name: `word/media/${m.name}`, data: m.data })),
    ]);
  }
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`;

const SETTINGS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:updateFields w:val="true"/><w:defaultTabStop w:val="708"/><w:decimalSymbol w:val=","/><w:listSeparator w:val=";"/></w:settings>`;

const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="357" w:hanging="357"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;

const heading = (id, name, size, before, outline, color = "1F4E6B") =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
  `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${before}" w:after="120"/><w:outlineLvl w:val="${outline}"/></w:pPr>` +
  `<w:rPr><w:b/><w:color w:val="${color}"/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="es-CL"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:jc w:val="both"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="2400" w:after="240"/><w:jc w:val="left"/></w:pPr><w:rPr><w:b/><w:color w:val="1F4E6B"/><w:sz w:val="52"/><w:szCs w:val="52"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="120"/><w:jc w:val="left"/></w:pPr><w:rPr><w:color w:val="3D5566"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>
${heading("Heading1", "heading 1", 30, 360, 0)}
${heading("Heading2", "heading 2", 25, 240, 1)}
${heading("Heading3", "heading 3", 22, 200, 2, "3D5566")}
<w:style w:type="paragraph" w:styleId="TituloIndice"><w:name w:val="TOC Heading"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:spacing w:before="360" w:after="120"/><w:jc w:val="left"/></w:pPr><w:rPr><w:b/><w:color w:val="1F4E6B"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="60" w:after="60"/><w:jc w:val="left"/></w:pPr><w:rPr><w:color w:val="3D5566"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Nota"><w:name w:val="Nota"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="40" w:after="160"/><w:jc w:val="left"/></w:pPr><w:rPr><w:color w:val="6B7B88"/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Alerta"><w:name w:val="Alerta"/><w:basedOn w:val="Normal"/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="6" w:color="C0792B"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="FBF3E8"/><w:spacing w:before="60" w:after="60"/><w:ind w:left="180"/><w:jc w:val="left"/></w:pPr><w:rPr><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Vineta"><w:name w:val="Viñeta"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="60"/><w:jc w:val="left"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Encabezado"><w:name w:val="header"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0"/><w:jc w:val="left"/></w:pPr></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
<w:style w:type="table" w:styleId="TablaNxh"><w:name w:val="Tabla nxh"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="6" w:space="0" w:color="7F95A6"/><w:left w:val="nil"/><w:bottom w:val="single" w:sz="6" w:space="0" w:color="7F95A6"/><w:right w:val="nil"/><w:insideH w:val="single" w:sz="2" w:space="0" w:color="C9D3DB"/><w:insideV w:val="nil"/></w:tblBorders><w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
</w:styles>`;
