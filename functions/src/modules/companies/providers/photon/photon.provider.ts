/**
 * Photon (OpenStreetMap) fallback when Overpass returns nothing.
 * Reverse-geocodes the point to a city, then searches company names in that city
 * and keeps only places inside the requested radius.
 */

import { CareerSearchConfig, RawNearbyOrganization } from '../../company.types';
import { calculateDistanceKm } from '../../geo/geo.util';
import { OrganizationLocationProvider } from '../organization-provider.interface';
import { logger } from '../../../../shared/logger';

interface NominatimAddress {
  city?: string;
  town?: string;
  village?: string;
  state_district?: string;
  municipality?: string;
}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    osm_type?: string;
    osm_id?: number | string;
    osm_key?: string;
    osm_value?: string;
    type?: string;
    name?: string;
    street?: string;
    housenumber?: string;
    postcode?: string;
    city?: string;
    state?: string;
  };
}

interface PlaceCacheEntry {
  place: string;
  expiresAt: number;
}

interface NominatimLookup {
  osm_type?: string;
  osm_id?: number | string;
  extratags?: {
    website?: string;
    url?: string;
    'contact:website'?: string;
  };
}

export class PhotonProvider implements OrganizationLocationProvider {
  private static readonly TIMEOUT_MS = 8000;
  private static readonly PLACE_TTL_MS = 60 * 60 * 1000;
  private readonly placeCache = new Map<string, PlaceCacheEntry>();

  public async searchNearby(
    latitude: number,
    longitude: number,
    radius: number,
    searchConfig: CareerSearchConfig
  ): Promise<RawNearbyOrganization[]> {
    const place = await this.resolvePlaceName(latitude, longitude);
    const queries = this.buildQueries(searchConfig, place);
    const maxKm = radius / 1000;

    logger.info('[PhotonProvider] Searching nearby organizations', {
      place: place || 'unknown',
      queries,
      domainId: searchConfig.domainId,
    });

    const batches = await Promise.all(
      queries.map((query) => this.searchPhoton(query, latitude, longitude))
    );

    const seen = new Set<string>();
    const organizations: RawNearbyOrganization[] = [];

    for (const feature of batches.flat()) {
      const mapped = this.toOrganization(feature, latitude, longitude, maxKm);
      if (!mapped || seen.has(mapped.id)) {
        continue;
      }
      seen.add(mapped.id);
      organizations.push(mapped);
    }

    await this.attachWebsites(organizations);

    logger.info('[PhotonProvider] Search finished', {
      place: place || 'unknown',
      resultCount: organizations.length,
      withWebsite: organizations.filter((org) => !!org.website).length,
    });

    return organizations;
  }

  /**
   * Logo.dev needs a company domain. Photon does not return websites, so look
   * them up from the same OpenStreetMap objects in one Nominatim request.
   */
  private async attachWebsites(organizations: RawNearbyOrganization[]): Promise<void> {
    const ids = organizations
      .filter((org) => org.osmId && org.osmType)
      .map((org) => `${this.osmPrefix(org.osmType)}${org.osmId}`);
    if (ids.length === 0) {
      return;
    }

    try {
      const url =
        'https://nominatim.openstreetmap.org/lookup?format=json&extratags=1' +
        `&osm_ids=${ids.slice(0, 50).join(',')}`;
      const rows = await this.getJson<NominatimLookup[]>(url);
      const websites = new Map<string, string>();

      for (const row of rows) {
        const website = (
          row.extratags?.website ||
          row.extratags?.['contact:website'] ||
          row.extratags?.url ||
          ''
        ).trim();
        if (!website || !row.osm_type || row.osm_id == null) {
          continue;
        }
        websites.set(`${row.osm_type}:${row.osm_id}`, website);
      }

      for (const org of organizations) {
        const website = websites.get(`${org.osmType}:${org.osmId}`);
        if (website) {
          org.website = website;
        }
      }
    } catch (err: unknown) {
      logger.warn('[PhotonProvider] Website lookup failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private osmPrefix(osmType: RawNearbyOrganization['osmType']): string {
    if (osmType === 'way') return 'W';
    if (osmType === 'relation') return 'R';
    return 'N';
  }

  private buildQueries(searchConfig: CareerSearchConfig, place: string): string[] {
    const domain = `${searchConfig.domainId} ${searchConfig.domainLabel}`.toLowerCase();
    const technology =
      domain.includes('technology') ||
      domain.includes('information') ||
      domain.includes('software');

    const terms = technology
      ? ['software', 'technologies', 'infotech', 'it park']
      : this.genericTerms(searchConfig);

    const suffix = place ? ` ${place}` : '';
    return terms.map((term) => `${term}${suffix}`);
  }

  private genericTerms(searchConfig: CareerSearchConfig): string[] {
    const terms = [
      searchConfig.domainLabel,
      searchConfig.roleLabel,
      ...searchConfig.domainKeywords,
    ];
    const unique = new Set<string>();
    for (const term of terms) {
      const cleaned = (term || '').trim();
      if (cleaned.length >= 3 && cleaned.length <= 40) {
        unique.add(cleaned);
      }
      if (unique.size >= 4) {
        break;
      }
    }
    return unique.size > 0 ? [...unique] : ['company'];
  }

  private async resolvePlaceName(latitude: number, longitude: number): Promise<string> {
    const key = `${latitude.toFixed(2)}:${longitude.toFixed(2)}`;
    const cached = this.placeCache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.place;
    }

    try {
      const url =
        `https://nominatim.openstreetmap.org/reverse?format=json` +
        `&lat=${encodeURIComponent(String(latitude))}` +
        `&lon=${encodeURIComponent(String(longitude))}`;
      const body = await this.getJson<{ address?: NominatimAddress }>(url);
      const address = body.address;
      const place = (
        address?.city ||
        address?.state_district ||
        address?.municipality ||
        address?.town ||
        address?.village ||
        ''
      ).trim();

      this.placeCache.set(key, {
        place,
        expiresAt: Date.now() + PhotonProvider.PLACE_TTL_MS,
      });
      return place;
    } catch (err: unknown) {
      logger.warn('[PhotonProvider] Reverse geocode failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return '';
    }
  }

  private async searchPhoton(
    query: string,
    latitude: number,
    longitude: number
  ): Promise<PhotonFeature[]> {
    try {
      const url =
        `https://photon.komoot.io/api/?limit=15` +
        `&lat=${encodeURIComponent(String(latitude))}` +
        `&lon=${encodeURIComponent(String(longitude))}` +
        `&q=${encodeURIComponent(query)}`;
      const body = await this.getJson<{ features?: PhotonFeature[] }>(url);
      return Array.isArray(body.features) ? body.features : [];
    } catch (err: unknown) {
      logger.warn('[PhotonProvider] Query failed', {
        query,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  private toOrganization(
    feature: PhotonFeature,
    originLat: number,
    originLon: number,
    maxKm: number
  ): RawNearbyOrganization | null {
    const props = feature.properties;
    const coordinates = feature.geometry?.coordinates;
    if (!props || !coordinates || coordinates.length < 2) {
      return null;
    }

    const name = (props.name || '').trim();
    if (name.length < 2) {
      return null;
    }
    if (props.osm_key === 'highway' || props.type === 'street') {
      return null;
    }

    const longitude = Number(coordinates[0]);
    const latitude = Number(coordinates[1]);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return null;
    }
    if (calculateDistanceKm(originLat, originLon, latitude, longitude) > maxKm) {
      return null;
    }

    const osmType = this.mapOsmType(props.osm_type);
    const osmId = String(props.osm_id ?? name);
    const tag =
      props.osm_key && props.osm_value ? `${props.osm_key}=${props.osm_value}` : '';
    const street = [props.housenumber, props.street].filter(Boolean).join(' ').trim();

    return {
      id: `${osmType}:${osmId}`,
      name,
      type: props.osm_value || 'company',
      category: props.osm_key || 'office',
      latitude,
      longitude,
      address: street || undefined,
      city: props.city,
      postcode: props.postcode,
      osmType,
      osmId,
      source: 'openstreetmap',
      matchedTags: tag ? [tag] : [],
    };
  }

  private mapOsmType(value: string | undefined): 'node' | 'way' | 'relation' {
    const normalized = (value || '').toUpperCase();
    if (normalized === 'W' || normalized === 'WAY') return 'way';
    if (normalized === 'R' || normalized === 'RELATION') return 'relation';
    return 'node';
  }

  private async getJson<T>(url: string): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PhotonProvider.TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'InterviewUp/1.0 (nearby companies)',
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return (await response.json()) as T;
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const photonProvider = new PhotonProvider();
