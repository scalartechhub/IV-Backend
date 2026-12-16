/**
 * OpenStreetMap Overpass API Provider.
 * Queries Overpass API with resilience, automatic fallback endpoints, and timeouts.
 */

import { CareerSearchConfig, RawNearbyOrganization } from '../../company.types';
import { logger } from '../../../../shared/logger';
import { OrganizationLocationProvider } from '../organization-provider.interface';

import { osmQueryBuilder, OsmQueryBuilder } from './osm.query-builder';
import {
  organizationNormalizerService,
  OrganizationNormalizerService,
} from '../../organizations/organization-normalizer.service';
import { OverpassResponse } from './osm.types';

export class OsmProvider implements OrganizationLocationProvider {
  private static readonly DEFAULT_TIMEOUT_MS = 12000;
  private static readonly MAX_ATTEMPTS_PER_ENDPOINT = 2;
  /** Public mirrors that still answer when the default Overpass host is down. */
  private static readonly MIRROR_ENDPOINTS = [
    'https://overpass.osm.ch/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  ];

  constructor(
    private readonly queryBuilder: OsmQueryBuilder = osmQueryBuilder,
    private readonly normalizer: OrganizationNormalizerService = organizationNormalizerService
  ) {}

  public async searchNearby(
    latitude: number,
    longitude: number,
    radius: number,
    searchConfig: CareerSearchConfig
  ): Promise<RawNearbyOrganization[]> {
    const query = this.queryBuilder.buildQuery(latitude, longitude, radius, searchConfig);
    const endpoints = this.getEndpoints();

    let lastError: Error | null = null;
    const startTime = Date.now();

    for (const endpoint of endpoints) {
      for (let attempt = 1; attempt <= OsmProvider.MAX_ATTEMPTS_PER_ENDPOINT; attempt++) {
        try {
          logger.info(`[OsmProvider] Querying Overpass endpoint`, {
            endpoint,
            attempt,
            domainId: searchConfig.domainId,
            roleId: searchConfig.roleId,
          });

          const elements = await this.executeOverpassQuery(endpoint, query);
          const executionTimeMs = Date.now() - startTime;

          logger.info(`[OsmProvider] Query successful`, {
            endpoint,
            attempt,
            rawCount: elements.length,
            executionTimeMs,
          });

          if (elements.length === 0) {
            throw new Error('Overpass returned no elements');
          }

          return this.normalizer.normalizeMany(elements, searchConfig);
        } catch (err: unknown) {
          lastError = err instanceof Error ? err : new Error(String(err));
          logger.warn(`[OsmProvider] Attempt ${attempt} failed on endpoint ${endpoint}`, {
            error: lastError.message,
          });

          // A 502 or an HTML error page will not succeed on an immediate retry.
          if (!this.isRetryable(lastError)) {
            break;
          }
          if (attempt < OsmProvider.MAX_ATTEMPTS_PER_ENDPOINT) {
            await this.sleep(300);
          }
        }
      }
    }

    logger.error(`[OsmProvider] All Overpass endpoints failed`, {
      error: lastError?.message,
      executionTimeMs: Date.now() - startTime,
    });

    throw new Error('External organization provider temporarily unavailable.');
  }

  private async executeOverpassQuery(endpoint: string, query: string) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), OsmProvider.DEFAULT_TIMEOUT_MS);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': 'AIInterviewer/1.0 (NearbyCompanyService)',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal,
      });

      const body = await response.text();
      if (!response.ok) {
        throw new Error(
          `Overpass HTTP ${response.status}: ${this.describeFailureBody(body) || response.statusText}`,
        );
      }

      return this.parseOverpassElements(body);
    } finally {
      clearTimeout(timeout);
    }
  }

  private getEndpoints(): string[] {
    const primary =
      process.env.OSM_OVERPASS_URL ||
      process.env.OVERPASS_API_URL ||
      'https://overpass-api.de/api/interpreter';

    const fallback =
      process.env.OSM_OVERPASS_FALLBACK_URL ||
      process.env.OVERPASS_FALLBACK_API_URL ||
      'https://overpass.kumi.systems/api/interpreter';

    return Array.from(
      new Set([primary, fallback, ...OsmProvider.MIRROR_ENDPOINTS]),
    ).filter(Boolean);
  }

  private parseOverpassElements(body: string) {
    const trimmed = body.trim();
    if (!trimmed) {
      throw new Error('Empty Overpass response');
    }
    if (trimmed.startsWith('<')) {
      throw new Error(this.describeFailureBody(trimmed));
    }

    let data: OverpassResponse;
    try {
      data = JSON.parse(trimmed) as OverpassResponse;
    } catch {
      throw new Error('Overpass response was not JSON');
    }
    if (!data || !Array.isArray(data.elements)) {
      throw new Error('Invalid response structure from Overpass API');
    }

    const stamp = data.osm3s?.timestamp_osm_base ?? '';
    if (!/^\d{4}-\d{2}-\d{2}/.test(stamp)) {
      throw new Error('Overpass database is unavailable');
    }

    return data.elements;
  }

  private describeFailureBody(body: string): string {
    const remark =
      /Error<\/strong>:\s*([^<]+)/i.exec(body)?.[1] ??
      /<remark>([^<]+)<\/remark>/i.exec(body)?.[1];
    if (remark?.trim()) {
      return remark.trim();
    }
    return 'Overpass returned an error page';
  }

  private isRetryable(error: Error): boolean {
    return /network|fetch failed/i.test(error.message);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export const osmProvider = new OsmProvider();
