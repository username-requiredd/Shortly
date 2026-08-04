import { open } from 'maxmind';
import type { CityResponse, Reader } from 'maxmind';

export interface GeoFacts {
  countryCode: string | null;
  region: string | null;
  city: string | null;
  latitude: number | null;
  longitude: number | null;
}

const EMPTY: GeoFacts = {
  countryCode: null,
  region: null,
  city: null,
  latitude: null,
  longitude: null,
};

/**
 * City-level geo from a memory-mapped MaxMind database.
 *
 * The whole reason this is a local file rather than an API: a lookup is a few microseconds
 * of pointer chasing with no network call. At ten thousand events a second, an HTTP geo
 * service would be both the bottleneck and a new dependency that can take the pipeline
 * down.
 *
 * City-level and no finer, on purpose. Latitude and longitude come from the database's
 * city centroid — they are not the visitor's location, and storing anything more precise
 * would be collecting data the product has no use for.
 */
export class GeoResolver {
  private reader: Reader<CityResponse> | null = null;

  private constructor(reader: Reader<CityResponse> | null) {
    this.reader = reader;
  }

  static async load(
    path: string | undefined,
    onWarn: (message: string) => void,
  ): Promise<GeoResolver> {
    if (path === undefined || path === '') {
      onWarn('GEOIP_DB_PATH not set: geo enrichment disabled, country and city will be null');
      return new GeoResolver(null);
    }

    try {
      return new GeoResolver(await open<CityResponse>(path));
    } catch (error) {
      // Degrade rather than refuse to start. Events without geo are still events; a
      // pipeline that will not run because an optional data file is missing is worse.
      onWarn(
        `could not open ${path}, geo enrichment disabled: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return new GeoResolver(null);
    }
  }

  get enabled(): boolean {
    return this.reader !== null;
  }

  lookup(ip: string | null): GeoFacts {
    if (this.reader === null || ip === null || ip === '') {
      return EMPTY;
    }

    let result: CityResponse | null;
    try {
      result = this.reader.get(ip);
    } catch {
      // Malformed address. Not worth failing an event over.
      return EMPTY;
    }

    if (result === null) {
      return EMPTY;
    }

    return {
      countryCode: result.country?.iso_code ?? result.registered_country?.iso_code ?? null,
      region: result.subdivisions?.[0]?.names.en ?? null,
      city: result.city?.names.en ?? null,
      latitude: result.location?.latitude ?? null,
      longitude: result.location?.longitude ?? null,
    };
  }
}
