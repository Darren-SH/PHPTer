import { locale, t } from './i18n';
import { Injectable } from '@angular/core';

/** An error from the hub's GraphQL API. `code` is one of the codes in design §7. */
export class HubError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

/**
 * Minimal GraphQL client for the hub. The custom header is required by the server's CSRF check (design §8).
 */
@Injectable({ providedIn: 'root' })
export class HubApi {
  async request<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    // Relative, so it follows the deployment's base href (/sso/ or /sso-test/).
    const response = await fetch('graphql', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-phpter-csrf': '1', 'x-phpter-locale': locale() },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) {
      throw new HubError('HTTP_' + response.status, t('errors.requestFailed'));
    }
    const json = (await response.json()) as {
      data?: T;
      errors?: { message: string; extensions?: { code?: string; retryAfter?: number } }[];
    };
    if (json.errors?.length) {
      const error = json.errors[0];
      throw new HubError(error.extensions?.code ?? 'INTERNAL', error.message, error.extensions?.retryAfter);
    }

    return json.data as T;
  }
}
