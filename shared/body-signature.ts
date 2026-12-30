import { num, parseProto, sub, subs, text } from "./protobuf";

/**
 * The source's request body-signature handshake (verified live 2026-12-31
 * from the current entry-page bundle, 02a4be18a14.js).
 *
 * `/api/match/live` and `/api/match/detail` no longer answer the old
 * placeholder path (`/sfver%3Ctoken%3E/...` -> 423 Locked). The client asks
 * the matching `/api/common/bs/<page>` endpoint for signatures first:
 *
 *   /api/common/bs/home?sportType=<sportType>   -> codes 100/101/190
 *   /api/common/bs/match?matchId=<id>&sportType=<sportType> -> codes 102-107
 *
 * The protobuf answer (root field 10, repeated entries of field 1 = code,
 * field 2 = token) carries one token per endpoint code. Every signed API
 * path is then `/sfver<token><path>`; the token replaces the 6-char param
 * hash the earlier generation appended. The old bundle's `k_bs` session
 * cache is the same map, and the tokens work across data hosts and sports.
 */
export type BodySignatureSpec = {
  /** Signing endpoint on the same data-host family. */
  path: "/api/common/bs/home" | "/api/common/bs/match";
  /** Query string for the signing endpoint. */
  query: string;
  /** Code of the token the following request needs. */
  code: number;
};

/** Request code table mirrored from the source bundle (`V` in 02a4be18a14.js). */
const LIVE_CODE = 100;
const DETAIL_CODE = 102;

/** The signature request for a signed API path and its query string. */
export const bodySignatureSpec = (path: string, query: string): BodySignatureSpec | null => {
  const params = new URLSearchParams(query);
  if (path === "/api/match/live") {
    const sportType = params.get("sportType");
    if (sportType === null) return null;
    return { path: "/api/common/bs/home", query: `sportType=${sportType}`, code: LIVE_CODE };
  }
  if (path === "/api/match/detail") {
    const matchId = params.get("matchId");
    const sportType = params.get("sportType");
    if (matchId === null || sportType === null) return null;
    return {
      path: "/api/common/bs/match",
      query: `matchId=${matchId}&sportType=${sportType}`,
      code: DETAIL_CODE,
    };
  }
  return null;
};

/** Extracts the token for `code` from a PBBodySignatureResp payload. */
export const parseBodySignature = (payload: Uint8Array, code: number): string | null => {
  const root = parseProto(payload);
  if (root === null) return null;
  const data = sub(root, 10);
  if (data === null) return null;
  for (const entry of subs(data, 1)) {
    if (num(entry, 1) !== code) continue;
    const token = text(entry, 2);
    if (token !== null && /^[A-Za-z0-9._~-]+$/.test(token)) return token;
  }
  return null;
};

/** The signed path prefix the data host expects. */
export const signedPath = (token: string, path: string): string => `/sfver${token}${path}`;
