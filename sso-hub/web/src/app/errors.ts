import { HubError } from './hub-api';

/** Turns a hub error into text for the user. Tag failures never say why (design §7). */
export function messageFor(error: unknown): string {
  if (error instanceof HubError) {
    switch (error.code) {
      case 'AUTH_FAILED':
        return 'That tag was not recognised for an active account.';
      case 'RATE_LIMITED':
        return `Too many attempts. Try again in ${error.retryAfter ?? 60} seconds.`;
      case 'FLOW_EXPIRED':
        return 'This sign-in link has expired or was already used. Start again from the website.';
      case 'FORBIDDEN':
        return 'This website cannot sign people in right now.';
      case 'UNAUTHENTICATED':
        return 'Please tap your tag to sign in.';
      default:
        return error.message;
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return 'Something went wrong. Try again.';
}
