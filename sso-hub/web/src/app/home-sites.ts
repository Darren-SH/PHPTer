/** The id of the My Data entry in the home list. It is the hub's own page, so it has no website sign-in. */
export const MY_DATA_SITE_ID = 'my-data';

export interface HomeSite { id: string; name: string; startUrl: string | null; homeUrl: string | null }

/** Puts My Data first in the home list. Every signed-in person has it, admins included. */
export function withMyData(sites: HomeSite[], label: string): HomeSite[] {
  return [{ id: MY_DATA_SITE_ID, name: label, startUrl: null, homeUrl: null }, ...sites];
}

/**
 * The website to open straight away after sign-in, or null to show the list. Only a non-admin with exactly one entry
 * is taken there. With My Data counted, a non-admin with only SSO goes to My Data; one with My Data and a website sees
 * the list.
 */
export function autoOpenSite(isAdmin: boolean, sites: HomeSite[]): HomeSite | null {
  if (isAdmin || sites.length !== 1) return null;
  return sites[0];
}
