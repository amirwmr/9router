// Shim → re-export from new SQLite-based DB layer (src/lib/db/)
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
  getDistinctApiKeys, getDistinctModels, getRequestLogStats, registerRequestLogObserver, flushRequestLogs,
} from "@/lib/db/index.js";
