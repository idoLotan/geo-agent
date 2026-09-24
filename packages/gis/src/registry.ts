import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LayerDefinition, LayerField, LayerInfo, LayerOperation, LayerRegistry } from '@gis/shared';
import { GisToolError } from './errors.js';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Invalid SQL identifier in layer registry: ${name}`);
  return `"${name}"`;
}

export function defaultRegistryPath(): string {
  if (process.env.LAYER_REGISTRY_PATH) return process.env.LAYER_REGISTRY_PATH;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../config/layer-registry.json');
}

/**
 * The layer registry is the allow-list of everything the agent may touch.
 * Table, column and geometry names used in SQL only ever come from here -
 * never from the LLM. The LLM refers to layers and fields by id, and those ids
 * are validated against this registry before any SQL is built.
 */
export class Registry {
  readonly analysisSrid: number;
  readonly displaySrid: number;
  private readonly layers = new Map<string, LayerDefinition>();

  constructor(def: LayerRegistry) {
    this.analysisSrid = def.analysisSrid;
    this.displaySrid = def.displaySrid;
    for (const layer of def.layers) {
      if (!IDENT.test(layer.id)) throw new Error(`Invalid layer id in registry: ${layer.id}`);
      // validate every identifier up-front so a bad registry fails fast at startup
      layer.table.split('.').forEach(quoteIdent);
      quoteIdent(layer.geometryColumn);
      quoteIdent(layer.idField);
      layer.fields.forEach((f) => quoteIdent(f.name));
      this.layers.set(layer.id, layer);
    }
  }

  static load(file = defaultRegistryPath()): Registry {
    return new Registry(JSON.parse(readFileSync(file, 'utf8')) as LayerRegistry);
  }

  list(): LayerDefinition[] {
    return [...this.layers.values()];
  }

  get(layerId: string, operation?: LayerOperation): LayerDefinition {
    const layer = this.layers.get(layerId);
    if (!layer) {
      throw new GisToolError(`Unknown layer "${layerId}". Available layers: ${[...this.layers.keys()].join(', ')}`);
    }
    if (operation && !layer.allowedOperations.includes(operation)) {
      throw new GisToolError(`Operation "${operation}" is not allowed on layer "${layerId}". Allowed: ${layer.allowedOperations.join(', ')}`);
    }
    return layer;
  }

  field(layer: LayerDefinition, fieldName: string): LayerField {
    const field = layer.fields.find((f) => f.name === fieldName);
    if (!field) {
      throw new GisToolError(`Field "${fieldName}" is not available on layer "${layer.id}". Allowed fields: ${layer.fields.map((f) => f.name).join(', ')}`);
    }
    return field;
  }

  info(layer: LayerDefinition): LayerInfo {
    return {
      id: layer.id,
      title: layer.title,
      description: layer.description,
      geometryType: layer.geometryType,
      fields: layer.fields,
      allowedOperations: layer.allowedOperations,
      visibleByDefault: layer.visibleByDefault ?? false,
      style: layer.style,
      group: layer.group,
      crs: layer.srid,
    };
  }
}

/** Fully-quoted table reference for a registered layer. */
export function tableRef(layer: LayerDefinition): string {
  return layer.table.split('.').map(quoteIdent).join('.');
}

/** Column reference, validated against the registry. */
export function col(registry: Registry, layer: LayerDefinition, alias: string, field: string): string {
  registry.field(layer, field);
  return `${alias}.${quoteIdent(field)}`;
}

export function idCol(layer: LayerDefinition, alias: string): string {
  return `${alias}.${quoteIdent(layer.idField)}`;
}

/** Geometry expression in the analysis CRS (EPSG:2039). Distances/areas are only computed on this. */
export function geomExpr(registry: Registry, layer: LayerDefinition, alias: string): string {
  const g = `${alias}.${quoteIdent(layer.geometryColumn)}`;
  return layer.srid === registry.analysisSrid ? g : `ST_Transform(${g}, ${registry.analysisSrid})`;
}

/** jsonb_build_object(...) of the layer's allowed fields. */
export function propsExpr(layer: LayerDefinition, alias: string): string {
  const parts = layer.fields.map((f) => `'${f.name}', ${alias}.${quoteIdent(f.name)}`);
  return `jsonb_build_object(${parts.join(', ')})`;
}
