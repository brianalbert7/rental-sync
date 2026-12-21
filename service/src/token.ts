/**
 * `npm run token`: makes an API token. The token is printed once, for the
 * client; the hash goes into the service's API_TOKEN_HASHES.
 */

import { hashToken, newToken } from "./api/tokens.js";

const token = newToken();
console.log(`Token, for the client only. It is not shown again:\n  ${token}`);
console.log(`Its hash, for API_TOKEN_HASHES:\n  ${hashToken(token)}`);
