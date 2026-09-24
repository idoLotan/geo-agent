import { existsSync } from 'node:fs';
import PDFDocument from 'pdfkit';
import type { Criterion, SuitabilityResult } from '@gis/shared';
import { geomExpr, quoteIdent, type Pool, type Registry, tableRef } from '@gis/gis';

/**
 * PDF report for a suitability analysis. Everything in it comes from the stored
 * analysis (criteria, provenance, PostGIS-measured values) - the map is drawn as
 * vectors directly from PostGIS geometry in EPSG:2039.
 */

const LIMITATIONS =
  'This analysis is a decision-support analysis based on the available GIS layers and selected criteria. It does not replace statutory planning, engineering, legal or professional review.';

const FONT_DIRS = [process.env.REPORT_FONT_DIR, '/usr/share/fonts/truetype/dejavu'].filter(Boolean) as string[];
const HEBREW = /[֐-׿]/;

const COLORS = { ink: '#0f172a', muted: '#64748b', line: '#cbd5e1', accent: '#0f766e', candidate: '#ea580c', header: '#f1f5f9' };

interface ReportInput {
  result: SuitabilityResult;
  request?: string;
  narrative?: string;
  createdAt?: string;
}

function findFonts(): { regular?: string; bold?: string } {
  for (const dir of FONT_DIRS) {
    const regular = `${dir}/DejaVuSans.ttf`;
    const bold = `${dir}/DejaVuSans-Bold.ttf`;
    if (existsSync(regular)) return { regular, bold: existsSync(bold) ? bold : regular };
  }
  return {};
}

/**
 * Right-to-left (Hebrew) paragraphs. pdfkit has no bidi support, but fontkit shapes each
 * word correctly. So we wrap lines ourselves (logical order) and place the words of each
 * line one by one from the right margin to the left.
 */
function rtlParagraph(doc: PDFKit.PDFDocument, text: string, x: number, width: number) {
  const words = text.split(/\s+/).filter(Boolean);
  const space = doc.widthOfString(' ');
  const lines: string[][] = [];
  let cur: string[] = [];
  let curW = 0;
  for (const w of words) {
    const ww = doc.widthOfString(w);
    if (cur.length && curW + space + ww > width) {
      lines.push(cur);
      cur = [];
      curW = 0;
    }
    curW += (cur.length ? space : 0) + ww;
    cur.push(w);
  }
  if (cur.length) lines.push(cur);
  const lineH = doc.currentLineHeight(true);
  for (const line of lines) {
    const y = doc.y;
    let right = x + width;
    for (const w of line) {
      // mixed tokens like "מ-500": place Hebrew and non-Hebrew runs separately, right to left
      for (const run of w.match(/[\u0590-\u05FF"']+|[^\u0590-\u05FF]+/g) ?? [w]) {
        const rw = doc.widthOfString(run);
        doc.text(run, right - rw, y, { lineBreak: false });
        right -= rw;
      }
      right -= space;
    }
    doc.x = x;
    doc.y = y + lineH;
  }
}

const stripMd = (s: string) => s.replace(/\*\*/g, '').replace(/^#+\s*/gm, '');

function describeCriterion(c: Criterion): string {
  const s = c.spec;
  switch (s.kind) {
    case 'catchment_sum':
      return `Sum of ${s.layerId}.${s.field} within ${s.radiusMeters} m (area-weighted). Relative min-max scaling across candidates.`;
    case 'distance_to_nearest':
      return s.prefer === 'far'
        ? `Distance to nearest ${s.layerId}: 0 at ${s.minMeters} m, 100 at ${s.maxMeters} m or more.`
        : `Distance to nearest ${s.layerId}: 100 at ${s.minMeters} m or less, 0 at ${s.maxMeters} m.`;
    case 'overlaps_layer':
      return `100 if at least ${Math.round((s.minOverlapRatio ?? 0.5) * 100)}% of the site overlaps ${s.layerId}, else 0.`;
  }
}

function formatRaw(c: Criterion, v: number): string {
  switch (c.spec.kind) {
    case 'catchment_sum':
      return Math.round(v).toLocaleString('en-US');
    case 'distance_to_nearest':
      return `${Math.round(v).toLocaleString('en-US')} m`;
    case 'overlaps_layer':
      return v >= (c.spec.minOverlapRatio ?? 0.5) ? 'Yes' : 'No';
  }
}

async function loadMapLayers(db: Pool, registry: Registry, result: SuitabilityResult) {
  const catchment = result.criteria.find((c) => c.spec.kind === 'catchment_sum')?.spec as { layerId: string; field: string } | undefined;
  const ids = result.provenance.layersUsed.filter((id) => id !== result.provenance.layersUsed[0]); // skip dense candidate layer
  const layers = [];
  for (const id of ids) {
    const layer = registry.get(id);
    const valueField = catchment?.layerId === id ? catchment.field : null;
    const { rows } = await db.query(
      `SELECT ST_AsGeoJSON(${geomExpr(registry, layer, 't')}, 1)::json AS g ${valueField ? `, t.${quoteIdent(valueField)}::float8 AS v` : ''} FROM ${tableRef(layer)} t`,
    );
    layers.push({ layer, valueField, features: rows.map((r) => ({ g: r.g, v: r.v as number | undefined })) });
  }
  const cand = await db.query(
    `SELECT ST_AsGeoJSON(geom, 1)::json AS g, properties->>'label' AS label FROM agent_results.analysis_features WHERE analysis_id = $1`,
    [result.analysisId],
  );
  const ext = await db.query(
    `SELECT ST_XMin(e) AS x1, ST_YMin(e) AS y1, ST_XMax(e) AS x2, ST_YMax(e) AS y2 FROM (
       SELECT ST_Extent(${geomExpr(registry, registry.get(result.provenance.layersUsed[0]), 't')}) AS e FROM ${tableRef(registry.get(result.provenance.layersUsed[0]))} t) s`,
  );
  return { layers, candidates: cand.rows as { g: any; label: string }[], extent: ext.rows[0] as { x1: number; y1: number; x2: number; y2: number } };
}

type Doc = PDFKit.PDFDocument;

function drawMap(doc: Doc, x: number, y: number, w: number, h: number, data: Awaited<ReturnType<typeof loadMapLayers>>): number {
  const { extent } = data;
  const pad = 80;
  const ex1 = extent.x1 - pad, ey1 = extent.y1 - pad, ex2 = extent.x2 + pad, ey2 = extent.y2 + pad;
  const scale = Math.min(w / (ex2 - ex1), h / (ey2 - ey1));
  const ox = x + (w - (ex2 - ex1) * scale) / 2;
  const oy = y + (h - (ey2 - ey1) * scale) / 2;
  const P = ([px, py]: number[]) => [ox + (px - ex1) * scale, oy + (ey2 - py) * scale] as [number, number];

  const ring = (coords: number[][]) => {
    coords.forEach((c, i) => (i === 0 ? doc.moveTo(...P(c)) : doc.lineTo(...P(c))));
    doc.closePath();
  };
  const polygons = (g: any): number[][][][] => (g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : []);
  const lines = (g: any): number[][][] => (g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : []);
  const points = (g: any): number[][] => (g.type === 'Point' ? [g.coordinates] : g.type === 'MultiPoint' ? g.coordinates : []);

  doc.save().rect(x, y, w, h).fill('#f8fafc').restore();
  doc.save().rect(x, y, w, h).clip();

  const order = (t: string) => (t.includes('Polygon') ? 0 : t.includes('Line') ? 1 : 2);
  const sorted = [...data.layers].sort((a, b) => order(a.layer.geometryType) - order(b.layer.geometryType));
  for (const { layer, features, valueField } of sorted) {
    const color = layer.style.color;
    if (layer.geometryType.includes('Polygon')) {
      const vals = features.map((f) => f.v ?? 0);
      const max = Math.max(1, ...vals);
      for (const f of features) {
        for (const poly of polygons(f.g)) {
          poly.forEach(ring);
          const op = valueField ? 0.08 + 0.5 * ((f.v ?? 0) / max) : Math.max(0.15, layer.style.opacity ?? 0.3);
          doc.fillOpacity(op).strokeOpacity(0.6).lineWidth(0.4).fillAndStroke(color, layer.style.outlineColor ?? color);
        }
      }
    } else if (layer.geometryType.includes('Line')) {
      for (const f of features) {
        for (const l of lines(f.g)) {
          l.forEach((c, i) => (i === 0 ? doc.moveTo(...P(c)) : doc.lineTo(...P(c))));
          doc.strokeOpacity(0.9).lineWidth(Math.max(0.6, (layer.style.size ?? 2) / 2)).stroke(color);
        }
      }
    } else {
      for (const f of features) for (const p of points(f.g)) doc.fillOpacity(1).circle(...P(p), 2.2).fill(color);
    }
  }
  for (const c of data.candidates) {
    for (const poly of polygons(c.g)) {
      poly.forEach(ring);
      doc.fillOpacity(0.85).strokeOpacity(1).lineWidth(1.2).fillAndStroke(COLORS.candidate, '#7c2d12');
      const [cx, cy] = P(poly[0][0]);
      doc.fillOpacity(1).circle(cx, cy - 8, 7).fill('#7c2d12');
      doc.fillColor('#ffffff').fontSize(8).text(c.label, cx - 7, cy - 12, { width: 14, align: 'center' });
    }
  }
  doc.restore();
  doc.fillOpacity(1).strokeOpacity(1).lineWidth(0.5).rect(x, y, w, h).stroke(COLORS.line);

  // scale bar (1 km) + legend
  const barPx = 1000 * scale;
  doc.lineWidth(2).moveTo(x + 10, y + h - 12).lineTo(x + 10 + barPx, y + h - 12).stroke(COLORS.ink);
  doc.fillColor(COLORS.ink).fontSize(7).text('1 km', x + 10, y + h - 24);
  // legend below the map
  const legend = [
    ...data.layers.map((l) => ({ title: l.valueField ? `${l.layer.title} - shaded by ${l.valueField}` : l.layer.title, color: l.layer.style.color })),
    { title: 'Candidate sites', color: COLORS.candidate },
  ];
  let lx = x;
  let ly = y + h + 6;
  doc.fontSize(7.5);
  for (const item of legend) {
    const wItem = doc.widthOfString(item.title) + 22;
    if (lx + wItem > x + w) {
      lx = x;
      ly += 12;
    }
    doc.rect(lx, ly + 1, 9, 7).fill(item.color);
    doc.fillColor(COLORS.ink).text(item.title, lx + 12, ly, { lineBreak: false });
    lx += wItem;
  }
  return ly + 14 - y;
}

function table(doc: Doc, headers: string[], rows: string[][], widths: number[], opts: { fontSize?: number } = {}) {
  const fs = opts.fontSize ?? 8.5;
  const x0 = doc.page.margins.left;
  const rowH = (cells: string[]) => Math.max(...cells.map((c, i) => doc.fontSize(fs).heightOfString(c, { width: widths[i] - 8 }))) + 8;
  const drawRow = (cells: string[], header: boolean) => {
    const h = rowH(cells);
    if (doc.y + h > doc.page.height - doc.page.margins.bottom) doc.addPage();
    const y = doc.y;
    let x = x0;
    if (header) doc.rect(x0, y, widths.reduce((a, b) => a + b, 0), h).fill(COLORS.header);
    cells.forEach((c, i) => {
      doc.font(header ? 'bold' : 'regular').fillColor(COLORS.ink).fontSize(fs).text(c, x + 4, y + 4, { width: widths[i] - 8 });
      x += widths[i];
    });
    doc.moveTo(x0, y + h).lineTo(x, y + h).lineWidth(0.4).stroke(COLORS.line);
    doc.y = y + h;
  };
  drawRow(headers, true);
  rows.forEach((r) => drawRow(r, false));
  doc.x = x0;
  doc.moveDown(0.6);
}

export async function buildReport(db: Pool, registry: Registry, input: ReportInput): Promise<Buffer> {
  const { result } = input;
  const fonts = findFonts();
  const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `AI GIS Site Analysis - ${result.title}` } });
  const chunks: Buffer[] = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  doc.registerFont('regular', fonts.regular ?? 'Helvetica');
  doc.registerFont('bold', fonts.bold ?? 'Helvetica-Bold');
  const noHebrewFont = (s: string) => (fonts.regular ? s : s.replace(/[\u0590-\u05FF]+/g, '?'));
  const width = doc.page.width - 100;

  const h1 = (s: string) => {
    if (doc.y > doc.page.height - 140) doc.addPage();
    doc.moveDown(0.8).font('bold').fontSize(13).fillColor(COLORS.accent).text(s);
    doc.moveTo(50, doc.y + 2).lineTo(50 + width, doc.y + 2).lineWidth(0.6).stroke(COLORS.accent);
    doc.moveDown(0.5).font('regular').fontSize(9.5).fillColor(COLORS.ink);
  };
  const para = (s: string, size = 9.5, color: string = COLORS.ink) => {
    doc.font('regular').fontSize(size).fillColor(color);
    if (fonts.regular && HEBREW.test(s)) {
      rtlParagraph(doc, s, 50, width);
    } else {
      doc.text(noHebrewFont(s), 50, doc.y, { width });
    }
  };

  // ---- cover ------------------------------------------------------------------
  doc.font('bold').fontSize(22).fillColor(COLORS.ink).text('AI GIS Site Analysis', 50, 50);
  para(result.title, 13, COLORS.muted);
  doc.fontSize(8.5).text(`Analysis ${result.analysisId}  |  ${new Date(input.createdAt ?? Date.now()).toISOString().slice(0, 16).replace('T', ' ')} UTC  |  ${result.provenance.crs}`);
  doc.moveDown(0.3);

  // ---- 1. Request -------------------------------------------------------------------
  h1('1. Request');
  para(input.request ? `"${input.request}"` : `Site selection analysis: ${result.useCase}`);

  // ---- 2. Executive summary -----------------------------------------------------------
  h1('2. Executive summary');
  const best = result.candidates[0];
  const topCriteria = best ? [...best.scores].sort((a, b) => b.contribution - a.contribution).slice(0, 2).map((s) => s.label.toLowerCase()) : [];
  para(
    `The analysis evaluated ${result.provenance.candidatesEvaluated} candidate sites; ${result.provenance.candidatesAfterConstraints} satisfied all hard constraints. ` +
      `${result.candidates.length} alternatives were selected with a minimum separation between them. ` +
      (best ? `Alternative ${best.label} has the highest score (${best.totalScore}/100), driven mainly by ${topCriteria.join(' and ')}. ` : '') +
      `Scores were computed by a deterministic scoring engine from values measured in PostGIS; the AI agent selected the method and explained the results but did not compute them.`,
  );
  if (input.narrative) {
    doc.moveDown(0.4).font('bold').fontSize(9).fillColor(COLORS.muted).text("Agent's explanation (as given in the conversation):", 50, doc.y);
    doc.moveDown(0.2);
    for (const line of stripMd(input.narrative).split('\n').filter((l) => l.trim())) para(line.replace(/^\s*-\s*/, '• '));
  }

  // ---- 3. Data sources -----------------------------------------------------------------
  h1('3. Data sources');
  const srcRows: string[][] = [];
  for (const id of result.provenance.layersUsed) {
    const l = registry.get(id);
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${tableRef(l)}`);
    srcRows.push([l.id, l.title, l.description, l.geometryType, String(rows[0].n)]);
  }
  table(doc, ['Layer', 'Title', 'Description', 'Geometry', 'Features'], srcRows, [70, 90, 205, 70, 60]);

  // ---- 4. Analysis criteria -------------------------------------------------------------
  h1('4. Analysis criteria');
  table(
    doc,
    ['Criterion', 'Weight', 'Scoring rule', 'Rationale'],
    result.criteria.map((c) => [c.label, `${Math.round(c.weight * 100)}%`, describeCriterion(c), c.rationale ?? '']),
    [115, 45, 185, 150],
  );
  doc.font('bold').fontSize(9.5).text('Hard constraints');
  doc.font('regular');
  result.constraints.forEach((k) => para(`• ${k.label}`));

  // ---- 5. Methodology -------------------------------------------------------------------
  h1('5. Methodology');
  result.provenance.steps.forEach((s) => para(`${s.step}. ${s.description}${s.remainingCandidates !== undefined ? ` - ${s.remainingCandidates} remaining` : ''}`));
  doc.moveDown(0.3);
  para(`Score = Σ (weight × sub-score), each sub-score normalized to 0-100. All distances and areas were computed in ${result.provenance.crs}.`);
  para(`PostGIS operations: ${result.provenance.operations.join(', ')}.`);

  // ---- 6. Map ---------------------------------------------------------------------------
  doc.addPage();
  h1('6. Map');
  const mapData = await loadMapLayers(db, registry, result);
  const mapH = 380;
  const used = drawMap(doc, 50, doc.y, width, mapH, mapData);
  doc.y += used + 6;
  doc.x = 50;

  // ---- 7. Candidate locations -------------------------------------------------------------
  h1('7. Candidate locations');
  for (const c of result.candidates) {
    if (doc.y > doc.page.height - 200) doc.addPage();
    doc.font('bold').fontSize(10.5).fillColor(COLORS.candidate).text(`Alternative ${c.label}  -  score ${c.totalScore}/100`);
    doc.font('regular').fontSize(8.5).fillColor(COLORS.muted).text(
      `Feature ${c.featureId}${c.attributes.parcel_number ? ` (parcel ${c.attributes.parcel_number})` : ''}  |  ${c.areaSqm.toLocaleString('en-US')} m²  |  land use: ${c.attributes.land_use ?? '-'}  |  centroid ${c.centroid[1].toFixed(5)}, ${c.centroid[0].toFixed(5)}`,
    );
    doc.moveDown(0.3);
    table(
      doc,
      ['Criterion', 'Measured value', 'Sub-score', 'Weight', 'Contribution'],
      c.scores.map((s) => {
        const crit = result.criteria.find((k) => k.id === s.criterionId)!;
        return [s.label, formatRaw(crit, s.rawValue), s.score.toFixed(1), `${Math.round(s.weight * 100)}%`, s.contribution.toFixed(1)];
      }),
      [165, 100, 70, 60, 100],
    );
  }

  // ---- 8. Comparison table -------------------------------------------------------------------
  h1('8. Comparison table');
  const colW = Math.floor((width - 110) / result.criteria.length);
  table(
    doc,
    ['Candidate', 'Score', ...result.criteria.map((c) => c.label)],
    result.candidates.map((c) => [
      c.label,
      c.totalScore.toFixed(1),
      ...result.criteria.map((k) => formatRaw(k, c.scores.find((s) => s.criterionId === k.id)?.rawValue ?? 0)),
    ]),
    [60, 50, ...result.criteria.map(() => colW)],
  );

  // ---- 9. Limitations -------------------------------------------------------------------------
  h1('9. Limitations');
  para(LIMITATIONS);
  doc.moveDown(0.3);
  para('• Results depend on the completeness, accuracy and currency of the source layers.');
  para('• Catchment population assumes residents are evenly distributed within each statistical area.');
  para('• Criteria weights and thresholds are policy choices; different weights can change the ranking.');
  para('• Distances are straight-line (Euclidean) distances, not walking or driving network distances.');
  para('• Site-level conditions (topography, utilities, statutory plans, easements) were not assessed.');

  doc.end();
  return done;
}
