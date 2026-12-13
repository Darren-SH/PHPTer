import { HubError } from './hub-api';
import { t } from './i18n';

/**
 * Turns a hub error into text for the user. Tag failures never say why (design §7).
 * Known codes use the web app's own text; any other hub error already arrives translated by the hub.
 */
export function messageFor(error: unknown): string {
  if (error instanceof HubError) {
    switch (error.code) {
      case 'AUTH_FAILED':
        return t('errors.authFailed');
      case 'RATE_LIMITED':
        return t('errors.rateLimited', { seconds: error.retryAfter ?? 60 });
      case 'FLOW_EXPIRED':
        return t('errors.flowExpired');
      case 'FORBIDDEN':
        return t('errors.websiteCannotSignIn');
      case 'UNAUTHENTICATED':
        return t('errors.tapToSignIn');
      default:
        return error.message;
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return t('errors.generic');
}
