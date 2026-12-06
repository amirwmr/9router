import { HTTP_STATUS } from "../../config/runtimeConfig.js";

/** Bytes and tokens the token savers removed from one request, as the metrics expect them. */
export function saverStats(rtkStats, headroomStats) {
  return {
    rtkBytesSaved: rtkStats ? rtkStats.bytesBefore - rtkStats.bytesAfter : 0,
    headroomTokensSaved: headroomStats?.tokens_saved || 0,
  };
}

/** Status a failed upstream call counts as: 499 when the client went away, else 502. */
export function failureStatus(error) {
  return error.name === "AbortError" ? 499 : HTTP_STATUS.BAD_GATEWAY;
}
