import type { GeoJSONFeatureCollection } from '@gis/shared';
import type { Queryable } from './db.js';
import { geomExpr, idCol, propsExpr, type Registry, tableRef } from './registry.js';

/** Registered layer as GeoJSON in EPSG:4326 for the map (read-only, no agent involvement). */
export async function layerGeoJSON(db: Queryable, registry: Registry, layerId: string): Promise<GeoJSONFeatureCollection> {
  const layer = registry.get(layerId);
  const { rows } = await db.query(
    `SELECT ${idCol(layer, 't')} AS id, ST_AsGeoJSON(ST_Transform(${geomExpr(registry, layer, 't')}, ${registry.displaySrid}), 6)::json AS geometry,
            ${propsExpr(layer, 't')} AS properties
     FROM ${tableRef(layer)} t ORDER BY ${idCol(layer, 't')}`,
  );
  return {
    type: 'FeatureCollection',
    features: rows.map((r) => ({ type: 'Feature', id: r.id, geometry: r.geometry, properties: r.properties })),
  };
}
