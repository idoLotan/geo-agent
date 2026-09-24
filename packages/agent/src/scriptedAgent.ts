import type { BBox, GeoJSONGeometry, MapContext, SuitabilityResult } from '@gis/shared';
import type { TurnExecutor } from './executor.js';

/**
 * Offline "scripted" planner used when no LLM API key is configured (and in tests).
 * It is NOT a replacement for the LLM: it recognizes a handful of demo intents with
 * simple rules, then drives exactly the same MCP GIS tools and UI tools through the
 * same executor, so the architecture, streaming, map actions and PDF all work
 * end-to-end without network access.
 */

const HEBREW = /[֐-׿]/;

// Offline lexicon: words -> registry layer ids (the LLM mode needs none of this).
const LAYER_WORDS: [string, RegExp][] = [
  ['major_roads', /major roads?|main roads?|highways?|arterial|כביש(ים)? ראשי(ים)?|דרכים ראשיות/i],
  ['public_land', /public land|public parcels?|קרקע ציבורית|קרקעות ציבוריות|שטחים? ציבורי(ים)?/i],
  ['kindergartens', /kindergartens?|preschools?|daycares?|גן ילדים|גני ילדים|גני הילדים|גנים|מעונות?/i],
  ['schools', /schools?|בית ספר|בתי ספר|בתי הספר|בית הספר/i],
  ['parcels', /parcels?|plots?|lots?|חלקות|חלקה|מגרשים|מגרש/i],
  ['population', /population|residents|children|statistical areas?|אוכלוסי|תושבים|אזורים? סטטיסטי/i],
  ['neighborhoods', /neighbou?rhoods?|שכונות|שכונה|שכונת/i],
  ['land_use', /land[- ]use|zoning|ייעוד|יעוד|שימושי קרקע/i],
  ['roads', /roads?|streets?|כבישים|כביש|רחובות|רחוב/i],
];

function layersMentioned(text: string): { id: string; index: number }[] {
  const found: { id: string; index: number }[] = [];
  let rest = text;
  for (const [id, re] of LAYER_WORDS) {
    const m = rest.match(re);
    if (m && m.index !== undefined) {
      found.push({ id, index: m.index });
      // blank out the match so e.g. "major roads" is not also counted as "roads"
      rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  אחת: 1, אחד: 1, שתי: 2, שני: 2, שתיים: 2, שלוש: 3, שלושה: 3, ארבע: 4, ארבעה: 4, חמש: 5, חמישה: 5, שש: 6,
};

function alternativesCount(text: string): number | undefined {
  const digit = text.match(/(\d+)\s*(alternatives|options|candidates|sites|locations|areas|places|חלופות|אפשרויות|אתרים|מקומות|אזורים|מיקומים)/i);
  if (digit) return Number(digit[1]);
  for (const [w, n] of Object.entries(NUMBER_WORDS)) {
    if (new RegExp(`(^|\\s)${w}\\s+(alternatives|options|candidates|sites|locations|areas|places|חלופות|אפשרויות|אתרים|מקומות|אזורים|מיקומים)`, 'i').test(text)) return n;
  }
  return undefined;
}

function distanceMeters(text: string): number | undefined {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(km|ק"מ|קילומטר|m\b|meters?|metres?|מטר|מ')/i);
  if (!m) return undefined;
  const v = Number(m[1]);
  return /km|ק"מ|קילומטר/i.test(m[2]) ? v * 1000 : v;
}

const bboxPolygon = (b: BBox): GeoJSONGeometry => ({
  type: 'Polygon',
  coordinates: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]]],
});

const INTENTS = {
  siteSelection: /(kindergarten|preschool|daycare|גן ילדים|גני ילדים|גן חדש|גנים חדשים)/i,
  siteVerb: /(find|suggest|locate|where|site|location|place|alternative|candidate|best|suitable|מצא|תמצא|הצע|תציע|איתור|אתר|מקום|מיקום|חלופ|מתאים|אזורים)/i,
  count: /(how many|number of|count|כמה|מספר ה)/i,
  zoom: /(zoom|fit|focus|התמקד|זום|הגדל|תתמקד|קרב)/i,
  show: /(show|display|draw|highlight|list|הצג|תציג|הראה|תראה|הצג לי|סמן|תסמן|הדלק)/i,
  hide: /(hide|remove|turn off|הסתר|תסתיר|כבה|תכבה|הורד)/i,
  view: /(looking at|in (the|this) (area|view)|current view|on (the )?screen|visible area|שאני מסתכל|שאני רואה|במסך|בתצוגה|באזור הזה|האזור הזה)/i,
  drawn: /(i (drew|marked|selected|drawn)|drawn area|marked area|selected area|polygon|שסימנתי|שציירתי|שבחרתי|הפוליגון|השטח המסומן)/i,
  within: /(within|near|close to|around|less than|בטווח|במרחק|ליד|קרוב|סמוך|עד)/i,
  beyond: /(further than|farther than|more than|beyond|at least|רחוק|יותר מ|מעל)/i,
  analyze: /(analy[sz]e|summari[sz]e|what is in|what's in|נתח|תנתח|ניתוח|סכם|מה יש)/i,
};

export class ScriptedAgent {
  async runTurn(ex: TurnExecutor, message: string, mapContext: MapContext | undefined): Promise<string> {
    const he = HEBREW.test(message);
    const t = (en: string, hebrew: string) => (he ? hebrew : en);
    const layers = layersMentioned(message);
    const ctx = mapContext ?? {};
    let out = '';
    const say = (text: string) => {
      out += text;
      ex.emit({ type: 'text_delta', text });
    };

    // --- 1. site selection (the main demo workflow) ------------------------------
    if (INTENTS.siteSelection.test(message) && (INTENTS.siteVerb.test(message) || !INTENTS.count.test(message))) {
      return this.siteSelection(ex, message, ctx, he, say).then(() => out);
    }

    // --- 2. zoom to results -------------------------------------------------------
    if (INTENTS.zoom.test(message) && layers.length === 0) {
      const r = await ex.call('zoom_to', {});
      say(r.ok ? t('Zoomed to the latest result.', 'ביצעתי זום לתוצאה האחרונה.') : t('There is no result to zoom to yet.', 'עדיין אין תוצאה לבצע אליה זום.'));
      return out;
    }

    // --- 3. within / beyond distance -----------------------------------------------
    const dist = distanceMeters(message);
    if (dist && layers.length >= 2 && (INTENTS.within.test(message) || INTENTS.beyond.test(message) || /of|from|מ/.test(message))) {
      const [source, target] = layers;
      const invert = INTENTS.beyond.test(message) && !/within|בטווח|less than|עד/i.test(message);
      const r = await ex.call('features_within_distance', {
        sourceLayer: source.id,
        targetLayer: target.id,
        distanceMeters: dist,
        invert,
        ...this.spatialFilter(message, ctx),
      });
      if (!r.ok) {
        say(t(`I could not run that query: ${r.text}`, `לא הצלחתי להריץ את השאילתה: ${r.text}`));
        return out;
      }
      await ex.call('show_on_map', { analysisId: r.json.analysisId });
      say(
        t(
          `Found **${r.json.featureCount}** ${source.id.replace('_', ' ')} ${invert ? 'further than' : 'within'} ${dist} m of ${target.id.replace('_', ' ')} (ST_DWithin, measured in EPSG:2039). The result is on the map.`,
          `נמצאו **${r.json.featureCount}** ${heName(source.id)} ${invert ? 'במרחק של יותר מ-' : 'בטווח של '}${dist} מ' מ${heName(target.id)} (ST_DWithin, נמדד ב-EPSG:2039). התוצאה מוצגת במפה.`,
        ),
      );
      return out;
    }

    // --- 4. counts ("how many schools are in this neighborhood?") -------------------------
    if (INTENTS.count.test(message) && layers.length >= 1) {
      const target = layers.find((l) => l.id !== 'neighborhoods') ?? layers[0];
      let sf = this.spatialFilter(message, ctx);
      let where = '';
      const hoodSel = ctx.selectedFeatures?.find((f) => f.layerId === 'neighborhoods');
      if (!sf.spatialFilter && hoodSel && /(this|that|selected|הזו|הזאת|הנבחרת|הזה)/i.test(message)) {
        sf = { spatialFilter: { type: 'feature', layerId: 'neighborhoods', featureId: hoodSel.featureId } };
        where = String(hoodSel.properties?.name ?? `#${hoodSel.featureId}`);
      }
      if (!sf.spatialFilter) {
        // a neighborhood named in the text?
        const hoods = await ex.call('query_features', { layerId: 'neighborhoods', title: 'Neighborhoods' });
        const named = hoods.ok ? (hoods.json.sample as { id: number; name: string }[]).find((h) => message.toLowerCase().includes(h.name.toLowerCase())) : undefined;
        if (named) {
          sf = { spatialFilter: { type: 'feature', layerId: 'neighborhoods', featureId: named.id } };
          where = named.name;
        }
      }
      if (sf.spatialFilter) {
        const r = await ex.call('query_features', { layerId: target.id, ...sf });
        if (r.ok) {
          await ex.call('show_on_map', { analysisId: r.json.analysisId });
          const area = where || t(sf.spatialFilter.type === 'bbox' ? 'the current map view' : 'the selected area', sf.spatialFilter.type === 'bbox' ? 'התצוגה הנוכחית' : 'השטח שנבחר');
          const names = (r.json.sample as Record<string, unknown>[]).map((s) => s.name).filter(Boolean).slice(0, 10);
          say(
            t(
              `There are **${r.json.featureCount}** ${target.id.replace('_', ' ')} in ${area}.${names.length ? `\n\n${names.map((n) => `- ${n}`).join('\n')}` : ''}`,
              `ב${area} יש **${r.json.featureCount}** ${heName(target.id)}.${names.length ? `\n\n${names.map((n) => `- ${n}`).join('\n')}` : ''}`,
            ),
          );
        } else say(r.text);
        return out;
      }
      // no area given -> count per neighborhood
      const r = await ex.call('summarize_by_zone', { pointLayer: target.id, zoneLayer: 'neighborhoods' });
      if (r.ok) {
        await ex.call('show_on_map', { analysisId: r.json.analysisId, zoom: false });
        const total = r.json.zones.reduce((s: number, z: { count: number }) => s + z.count, 0);
        say(
          t(
            `There are **${total}** ${target.id.replace('_', ' ')} in total. By neighborhood:\n\n${r.json.zones.map((z: any) => `- ${z.zoneName}: ${z.count}`).join('\n')}\n\nSelect a neighborhood on the map and ask again to count only inside it.`,
            `יש בסך הכל **${total}** ${heName(target.id)}. לפי שכונה:\n\n${r.json.zones.map((z: any) => `- ${z.zoneName}: ${z.count}`).join('\n')}\n\nאפשר לבחור שכונה במפה ולשאול שוב כדי לספור רק בתוכה.`,
          ),
        );
      } else say(r.text);
      return out;
    }

    // --- 5. hide a layer ----------------------------------------------------------------
    if (INTENTS.hide.test(message) && layers.length >= 1) {
      for (const l of layers) await ex.call('set_layer_visibility', { layerId: l.id, visible: false });
      say(t('Done - layer hidden.', 'בוצע - השכבה הוסתרה.'));
      return out;
    }

    // --- 6. show a layer ("Show me all schools") -----------------------------------------
    if (INTENTS.show.test(message) && layers.length >= 1) {
      const l = layers[0];
      const r = await ex.call('query_features', { layerId: l.id, ...this.spatialFilter(message, ctx) });
      if (!r.ok) {
        say(r.text);
        return out;
      }
      await ex.call('set_layer_visibility', { layerId: l.id, visible: true });
      await ex.call('show_on_map', { analysisId: r.json.analysisId });
      const names = (r.json.sample as Record<string, unknown>[]).map((s) => s.name ?? s.parcel_number ?? s.code).filter(Boolean);
      say(
        t(
          `Showing **${r.json.featureCount}** ${l.id.replace('_', ' ')} on the map.${names.length ? `\n\n${names.slice(0, 15).map((n) => `- ${n}`).join('\n')}` : ''}`,
          `מוצגים במפה **${r.json.featureCount}** ${heName(l.id)}.${names.length ? `\n\n${names.slice(0, 15).map((n) => `- ${n}`).join('\n')}` : ''}`,
        ),
      );
      return out;
    }

    // --- 7. "what is in the area I'm looking at / I marked" ------------------------------------
    const sf = this.spatialFilter(message, ctx);
    if (sf.spatialFilter && (INTENTS.analyze.test(message) || INTENTS.view.test(message) || INTENTS.drawn.test(message))) {
      const lines: string[] = [];
      for (const id of ['kindergartens', 'schools', 'public_land', 'parcels']) {
        const r = await ex.call('get_layer_statistics', { layerId: id, ...sf });
        if (r.ok) lines.push(`- ${t(id.replace('_', ' '), heName(id))}: ${r.json.count}`);
      }
      const pop = await ex.call('get_layer_statistics', { layerId: 'population', field: 'children_0_6', ...sf });
      if (pop.ok) lines.push(`- ${t('children 0-6 (statistical areas touching the area)', 'ילדים 0-6 (אזורים סטטיסטיים הנוגעים בשטח)')}: ${pop.json.sum ?? 0}`);
      const lu = await ex.call('calculate_area', { layerId: 'land_use', groupBy: 'land_use', ...sf });
      if (lu.ok) lines.push(`- ${t('land-use zones (by area)', 'אזורי ייעוד (לפי שטח)')}: ${lu.json.byGroup.map((g: any) => g.land_use).join(', ')}`);
      say(t(`In ${sf.spatialFilter.type === 'bbox' ? 'the current map view' : 'the area you marked'}:\n\n`, `ב${sf.spatialFilter.type === 'bbox' ? 'תצוגת המפה הנוכחית' : 'שטח שסימנת'}:\n\n`) + lines.join('\n'));
      say(t('\n\nYou can ask, for example, to find kindergarten sites only inside this area.', '\n\nאפשר לבקש, למשל, למצוא חלופות לגן ילדים רק בתוך השטח הזה.'));
      return out;
    }

    // --- 8. fallback: explain capabilities ------------------------------------------------------
    const cat = await ex.call('list_layers', {});
    const titles = cat.ok ? (cat.json as { title: string }[]).map((l) => l.title).join(', ') : '';
    say(
      t(
        `I'm running in offline demo mode (no LLM key configured), so I understand a limited set of requests. Try:\n\n- "Find 3 alternatives for a new kindergarten"\n- "Show me all schools"\n- "How many schools are in this neighborhood?" (select a neighborhood first)\n- "Show parcels within 500m of schools"\n- "Zoom to the results"\n- "What is in the area I'm looking at?"\n\nAvailable layers: ${titles}.`,
        `אני פועל במצב הדגמה לא מקוון (ללא מפתח LLM), ולכן מבין מספר מצומצם של בקשות. נסו:\n\n- "מצא לי שלוש חלופות להקמת גן ילדים חדש"\n- "הצג את כל בתי הספר"\n- "כמה בתי ספר יש בשכונה הזו?" (בחרו שכונה במפה)\n- "הצג חלקות במרחק 500 מטר מבתי ספר"\n- "זום לתוצאות"\n- "מה יש באזור שאני מסתכל עליו?"\n\nשכבות זמינות: ${titles}.`,
      ),
    );
    return out;
  }

  private spatialFilter(message: string, ctx: MapContext): { spatialFilter?: any } {
    if (ctx.selectedGeometry && (INTENTS.drawn.test(message) || /(marked|drew|השטח|שסימנתי)/i.test(message))) {
      return { spatialFilter: { type: 'geometry', geometry: ctx.selectedGeometry } };
    }
    if (ctx.bbox && INTENTS.view.test(message)) return { spatialFilter: { type: 'bbox', bbox: ctx.bbox } };
    return {};
  }

  private async siteSelection(ex: TurnExecutor, message: string, ctx: MapContext, he: boolean, say: (s: string) => void) {
    const t = (en: string, hebrew: string) => (he ? hebrew : en);

    // Discover data
    await ex.call('list_layers', {});
    const template = await ex.call('get_analysis_template', { useCase: 'kindergarten' });
    if (!template.ok) {
      say(template.text);
      return;
    }
    const tpl = template.json;
    const pct = (w: number) => `${Math.round(w * 100)}%`;
    const heLabels: Record<string, string> = {
      children: 'אוכלוסיית ילדים (0-6) ברדיוס 500 מ\'',
      service_gap: 'מרחק מגן ילדים קיים',
      public_ownership: 'קרקע בבעלות ציבורית',
      accessibility: 'נגישות לכביש מקומי',
      road_safety: 'מרחק מכבישים ראשיים',
    };
    say(
      t(
        `I'll run a site-suitability analysis based on these explicit criteria:\n\n${tpl.criteria.map((c: any) => `- ${c.label} - **${pct(c.weight)}**`).join('\n')}\n\nHard constraints: ${tpl.constraints.map((c: any) => c.label.toLowerCase()).join('; ')}.\n\nStarting the analysis...\n\n`,
        `אבצע ניתוח התאמה על בסיס הקריטריונים הגלויים הבאים:\n\n${tpl.criteria.map((c: any) => `- ${heLabels[c.id] ?? c.label} - **${pct(c.weight)}**`).join('\n')}\n\nאילוצים: ייעוד מגורים / מבני ציבור / שטח פתוח, חלקה לא בנויה, שטח של 1,000 מ"ר לפחות, יותר מ-500 מ' מגן קיים, יותר מ-100 מ' מכביש ראשי.\n\nמתחיל בניתוח...\n\n`,
      ),
    );

    // Examine the layers the criteria rely on
    for (const layerId of ['population', 'kindergartens', 'public_land', 'land_use', 'major_roads']) {
      await ex.call('describe_layer', { layerId });
    }
    await ex.call('summarize_by_zone', { pointLayer: 'kindergartens', zoneLayer: 'neighborhoods' });

    const count = alternativesCount(message) ?? tpl.candidateCount;
    let studyArea: GeoJSONGeometry | null = null;
    if (ctx.selectedGeometry && (INTENTS.drawn.test(message) || /(area|שטח|אזור)/i.test(message))) studyArea = ctx.selectedGeometry;
    else if (ctx.bbox && INTENTS.view.test(message)) studyArea = bboxPolygon(ctx.bbox);

    const run = await ex.call('run_suitability_analysis', {
      ...tpl,
      title: t(`Kindergarten site alternatives`, 'חלופות להקמת גן ילדים'),
      candidateCount: Math.min(Math.max(count, 1), 10),
      studyArea,
    });
    if (!run.ok) {
      say(t(`The analysis could not complete: ${run.text}`, `הניתוח לא הושלם: ${run.text}`));
      return;
    }
    say(explainSuitability(run.json as SuitabilityResult, he));
  }
}

const HE_NAMES: Record<string, string> = {
  schools: 'בתי ספר',
  kindergartens: 'גני ילדים',
  parcels: 'חלקות',
  public_land: 'חלקות קרקע ציבורית',
  population: 'אזורים סטטיסטיים',
  neighborhoods: 'שכונות',
  roads: 'כבישים מקומיים',
  major_roads: 'כבישים ראשיים',
  land_use: 'אזורי ייעוד',
};
const heName = (id: string) => HE_NAMES[id] ?? id;

/** Template explanation of a suitability result, built only from the numbers PostGIS returned. */
export function explainSuitability(r: SuitabilityResult, he: boolean): string {
  const t = (en: string, hebrew: string) => (he ? hebrew : en);
  const raw = (c: SuitabilityResult['candidates'][number], id: string) => c.scores.find((s) => s.criterionId === id);
  const lines: string[] = [];
  lines.push(
    t(
      `Found **${r.candidates.length} alternatives** (${r.provenance.candidatesEvaluated} parcels evaluated, ${r.provenance.candidatesAfterConstraints} passed the constraints):\n`,
      `מצאתי **${r.candidates.length} חלופות** (נבדקו ${r.provenance.candidatesEvaluated} חלקות, ${r.provenance.candidatesAfterConstraints} עמדו באילוצים):\n`,
    ),
  );
  for (const c of r.candidates) {
    const kids = raw(c, 'children');
    const gap = raw(c, 'service_gap');
    const pub = raw(c, 'public_ownership');
    const road = raw(c, 'road_safety');
    const top = [...c.scores].sort((a, b) => b.contribution - a.contribution).slice(0, 2);
    const heTop: Record<string, string> = {
      children: 'אוכלוסיית ילדים גבוהה',
      service_gap: 'מרחק גדול מגן קיים',
      public_ownership: 'קרקע ציבורית',
      accessibility: 'נגישות טובה לכביש מקומי',
      road_safety: 'מרחק מכבישים ראשיים',
    };
    const parts = [
      kids && t(`~${Math.round(kids.rawValue)} children aged 0-6 within 500 m`, `כ-${Math.round(kids.rawValue)} ילדים בני 0-6 ברדיוס 500 מ'`),
      gap && t(`${Math.round(gap.rawValue)} m from the nearest kindergarten`, `${Math.round(gap.rawValue)} מ' מהגן הקרוב`),
      pub && (pub.rawValue >= 0.5 ? t('public land', 'קרקע ציבורית') : t('private land', 'קרקע פרטית')),
      road && t(`${Math.round(road.rawValue)} m from a major road`, `${Math.round(road.rawValue)} מ' מכביש ראשי`),
    ].filter(Boolean);
    lines.push(
      t(
        `- **Alternative ${c.label}** - score **${c.totalScore}** (parcel ${c.attributes.parcel_number ?? c.featureId}, ${c.areaSqm.toLocaleString('en-US')} m²): mainly due to ${top.map((s) => s.label.toLowerCase()).join(' and ')}. ${parts.join(', ')}.`,
        `- **חלופה ${c.label}** - ציון **${c.totalScore}** (חלקה ${c.attributes.parcel_number ?? c.featureId}, ${c.areaSqm.toLocaleString('en-US')} מ"ר): בעיקר בזכות ${top.map((s) => heTop[s.criterionId] ?? s.label).join(' ו')}. ${parts.join(', ')}.`,
      ),
    );
  }
  lines.push(
    t(
      `\nI added the alternatives to the map as a new layer. The scores were computed deterministically from the criteria above - they are decision-support alternatives, not a statutory recommendation. Use **Generate report** for a PDF summary.`,
      `\nהוספתי את החלופות למפה כשכבה חדשה. הציונים חושבו באופן דטרמיניסטי לפי הקריטריונים שלמעלה - אלו חלופות לתמיכה בהחלטה, לא המלצה סטטוטורית. אפשר להפיק דוח PDF בכפתור **Generate report**.`,
    ),
  );
  return lines.join('\n');
}
