/** The id of the My Data entry in the home list. It is the hub's own page, so it has no website sign-in. */
export const MY_DATA_SITE_ID = 'my-data';

export interface HomeSite { id: string; name: string; startUrl: string | null; homeUrl: string | null }

/** Puts My Data first in the home list. Every signed-in person has it, admins included. */
export function withMyData(sites: HomeSite[], label: string): HomeSite[] {
  return [{ id: MY_DATA_SITE_ID, name: label, startUrl: null, homeUrl: null }, ...sites];
}

/**
 * Where the hub's home link goes for a signed-in person, or null for the list of sites. A normal user with at most one
 * website goes to My Data (the vault). A normal user with two or more websites, and every admin, sees the list.
 */
export function autoOpenSite(isAdmin: boolean, sites: HomeSite[]): HomeSite | null {
  if (isAdmin) return null;
  const websites = sites.filter((s) => s.id !== MY_DATA_SITE_ID).length;
  if (websites > 1) return null;
  return sites.find((s) => s.id === MY_DATA_SITE_ID) ?? null;
}
