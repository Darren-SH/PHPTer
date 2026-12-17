/** GraphQL operations used by the hub pages. Keep in step with sso-hub/src/Graphql/Schema.php. */
export const ME = `query { me { id username isAdmin } }`;

export const LOGIN_REQUEST = `query($id: ID!) { loginRequest(id: $id) { siteName status } }`;

export const VERIFY_TAG = `mutation($input: TagProofInput!, $requestId: ID) {
  verifyTag(input: $input, requestId: $requestId) { signedIn redirectUrl user { id username } }
}`;

export const LOGOUT = `mutation { logout }`;

export interface Viewer {
  id: string;
  username: string;
  isAdmin: boolean;
}

export interface LoginResultData {
  signedIn: boolean;
  redirectUrl: string | null;
  user: Viewer;
}

export const LOGIN_REQUEST_WITH_CODE = `query($id: ID!) { loginRequest(id: $id) { siteName status checkCode } }`;

export const START_QR_LOGIN = `mutation($id: ID!) { startQrLogin(requestId: $id) { pollToken checkCode qrUrl } }`;

export const QR_STATUS = `query($id: ID!, $pollToken: String!) {
  qrStatus(requestId: $id, pollToken: $pollToken) { status redirectUrl }
}`;

export const APPROVE_QR_LOGIN = `mutation($id: ID!, $input: TagProofInput!) {
  approveQrLogin(requestId: $id, input: $input)
}`;

export interface QrLoginStart {
  pollToken: string;
  checkCode: string;
  qrUrl: string;
}

export const REGISTRATION_INVITE = `query($token: String!) {
  registrationInvite(token: $token) { username siteName expiresAt formatVersion keyId }
}`;

export const COMPLETE_REGISTRATION = `mutation($token: String!, $input: TagRegistrationInput!) {
  completeRegistration(token: $token, input: $input) { username }
}`;

export const START_HUB_QR = `mutation { startHubQr { pollToken checkCode qrUrl } }`;

export const COMPLETE_HUB_QR = `mutation($requestId: ID!, $pollToken: String!) {
  completeHubQr(requestId: $requestId, pollToken: $pollToken) { signedIn }
}`;

export const ADMIN_DATA = `query {
  adminWebsites { id name returnUrls startUrl homeUrl canCreateUsers disabled }
  adminUsers { id username websiteName isAdmin }
}`;

export const SET_WEBSITE_ENABLED = `mutation($id: ID!, $enabled: Boolean!) { setWebsiteEnabled(id: $id, enabled: $enabled) }`;
export const SET_WEBSITE_RETURN_URLS = `mutation($id: ID!, $returnUrls: [String!]!) { setWebsiteReturnUrls(id: $id, returnUrls: $returnUrls) }`;
export const DELETE_WEBSITE = `mutation($id: ID!) { deleteWebsite(id: $id) }`;
export const SET_WEBSITE_CAN_CREATE = `mutation($id: ID!, $allowed: Boolean!) { setWebsiteCanCreateUsers(id: $id, allowed: $allowed) }`;
export const SET_USER_ADMIN = `mutation($userId: ID!, $admin: Boolean!) { setUserAdmin(userId: $userId, admin: $admin) }`;

export const ADD_WEBSITE = `mutation($name: String!, $returnUrls: [String!]!, $canCreateUsers: Boolean!, $startUrl: String) {
  addWebsite(name: $name, returnUrls: $returnUrls, canCreateUsers: $canCreateUsers, startUrl: $startUrl) { id secret }
}`;

export const SET_WEBSITE_HOME_URL = `mutation($id: ID!, $homeUrl: String) { setWebsiteHomeUrl(id: $id, homeUrl: $homeUrl) }`;
export const SET_WEBSITE_START_URL = `mutation($id: ID!, $startUrl: String) { setWebsiteStartUrl(id: $id, startUrl: $startUrl) }`;

/** The hub's home page for a signed-in person: their websites as buttons. */
export const HUB_HOME = `query { hubHome { username isAdmin sites { id name startUrl homeUrl } } }`;
export const OPEN_SITE = `mutation($websiteId: ID!) { openSite(websiteId: $websiteId) }`;
/** iPhone: the page waits for the tag's link to open in this browser and finish a website's sign-in. */
export const EXPECT_TAG = `mutation($requestId: ID!) { expectTag(requestId: $requestId) }`;
export const EXPECTED_SIGN_IN = `query { expectedSignIn { siteName } }`;
export const COMPLETE_EXPECTED_SIGN_IN = `mutation($input: TagProofInput!) { completeExpectedSignIn(input: $input) { signedIn redirectUrl } }`;
export const CONTINUE_WITH_SESSION = `mutation($requestId: ID!) { continueWithSession(requestId: $requestId) { signedIn redirectUrl } }`;

export const VAULT_CHECK = `query { vaultCheck { iv ct } }`;
export const VAULT_ENTRIES = `query($offset: Int, $limit: Int) { vaultEntries(offset: $offset, limit: $limit) { total items { id parentId iv ct apiKey expiresOn itemType } } }`;
export const SET_VAULT_CHECK = `mutation($iv: String!, $ct: String!) { setVaultCheck(iv: $iv, ct: $ct) }`;
export const SAVE_VAULT_ENTRY = `mutation($id: ID, $parentId: ID, $iv: String!, $ct: String!, $apiKey: Boolean, $expiresOn: String, $itemType: String) { saveVaultEntry(id: $id, parentId: $parentId, iv: $iv, ct: $ct, apiKey: $apiKey, expiresOn: $expiresOn, itemType: $itemType) { id parentId iv ct apiKey expiresOn itemType } }`;
export const MOVE_VAULT_ENTRY = `mutation($id: ID!, $parentId: ID) { moveVaultEntry(id: $id, parentId: $parentId) }`;
export const DELETE_VAULT_ENTRY = `mutation($id: ID!) { deleteVaultEntry(id: $id) }`;

export const CREATE_HUB_INVITE = `mutation($username: String!, $defaultFolders: [String!]) { createHubInvite(username: $username, defaultFolders: $defaultFolders) { registrationUrl expiresAt } }`;
export const ADMIN_DEFAULT_FOLDERS = `query { adminDefaultFolders { name contains } }`;
export const SAVE_DEFAULT_FOLDERS = `mutation($folders: [DefaultFolderInput!]!) { saveDefaultFolders(folders: $folders) { name contains } }`;
/** The folders a website's new accounts get. Same shape as the hub list above. */
export const ADMIN_WEB_DEFAULT_FOLDERS = `query { adminWebDefaultFolders { name contains } }`;
export const SAVE_WEB_DEFAULT_FOLDERS = `mutation($folders: [DefaultFolderInput!]!) { saveWebDefaultFolders(folders: $folders) { name contains } }`;
export const PENDING_DEFAULT_FOLDERS = `query { pendingDefaultFolders { name contains } }`;
export const MARK_DEFAULT_FOLDERS_APPLIED = `mutation { markDefaultFoldersApplied }`;

export const START_PROXY_TAP = `mutation($purpose: String!) { startProxyTap(purpose: $purpose) }`;
export const PROXY_TAP_RESULT = `query($id: ID!) { proxyTapResult(id: $id) }`;
export const PROXY_TAP_INFO = `query($id: ID!) { proxyTapInfo(id: $id) }`;
export const COMPLETE_PROXY_TAP = `mutation($id: ID!, $input: TagProofInput!, $blob: String!) { completeProxyTap(id: $id, input: $input, blob: $blob) }`;

export const LINK_REGISTRATION = `mutation($token: String!, $input: TagProofInput!) { linkRegistration(token: $token, input: $input) { username } }`;

export const CURRENT_TAG_KEY = `query { currentTagKey { formatVersion keyId } }`;
export const PRELOADED_KEY_STATUS = `query($input: TagProofInput!) { preloadedKeyStatus(input: $input) }`;
export const CLAIM_PRELOADED_KEY = `mutation($input: TagProofInput!, $username: String!) { claimPreloadedKey(input: $input, username: $username) { userId username } }`;
export const RESERVE_PRELOADED_KEY = `mutation($input: TagRegistrationInput!) { reservePreloadedKey(input: $input) }`;
export const BACKUP_KEY_TAG = `query($input: TagProofInput!) { backupKeyTag(input: $input) }`;
export const CREATE_BACKUP_KEY = `mutation($input: TagRegistrationInput!) { createBackupKey(input: $input) }`;
export const PRELOADED_KEYS = `query { preloadedKeys { id status createdAt username } }`;
export const REVOKE_PRELOADED_KEY = `mutation($id: ID!) { revokePreloadedKey(id: $id) }`;

export const SSH_KEYS = `query($offset: Int, $limit: Int) { sshKeys(offset: $offset, limit: $limit) { total items { id parentId name publicKey iv ct } } }`;
export const SAVE_SSH_KEY = `mutation($id: ID, $parentId: ID, $name: String!, $publicKey: String!, $iv: String!, $ct: String!) { saveSshKey(id: $id, parentId: $parentId, name: $name, publicKey: $publicKey, iv: $iv, ct: $ct) { id parentId name publicKey iv ct } }`;
export const MOVE_SSH_KEY = `mutation($id: ID!, $parentId: ID) { moveSshKey(id: $id, parentId: $parentId) }`;
export const DELETE_SSH_KEY = `mutation($id: ID!) { deleteSshKey(id: $id) }`;

export const MY_DATA_LIST = `query($parentId: ID) { myDataList(parentId: $parentId) { id parentId kind metaIv metaCt createdAt updatedAt contains fileType } }`;
export const MY_DATA_BODY = `query($id: ID!) { myDataBody(id: $id) { iv ct } }`;
export const SAVE_MY_DATA_ITEM = `mutation($id: ID, $parentId: ID, $kind: String!, $metaIv: String!, $metaCt: String!, $bodyIv: String, $bodyCt: String, $contains: String, $fileType: String) { saveMyDataItem(id: $id, parentId: $parentId, kind: $kind, metaIv: $metaIv, metaCt: $metaCt, bodyIv: $bodyIv, bodyCt: $bodyCt, contains: $contains, fileType: $fileType) { id parentId kind metaIv metaCt createdAt updatedAt contains fileType } }`;

/** Records the type of an item the hub does not have yet, or has a different one for. kind is vault or mydata. */
export const DECLARE_ITEM_TYPE = `mutation($kind: String!, $id: ID!, $itemType: String!) { declareItemType(kind: $kind, id: $id, itemType: $itemType) }`;
export const MOVE_MY_DATA_ITEM = `mutation($id: ID!, $parentId: ID) { moveMyDataItem(id: $id, parentId: $parentId) }`;
export const DELETE_MY_DATA_ITEM = `mutation($id: ID!) { deleteMyDataItem(id: $id) }`;

export const LOG_APPS = `query { logApps { name errorsLast24h errorsTotal latestAt } }`;
export const LOG_ENTRIES = `query($app: String!, $limit: Int, $before: Float, $beforeId: ID) { logEntries(app: $app, limit: $limit, before: $before, beforeId: $beforeId) { id time firstTime count level app requestId op exc msg location } }`;
export const CLEAR_LOG_ENTRIES = `mutation($app: String, $until: Float) { clearLogEntries(app: $app, until: $until) }`;
