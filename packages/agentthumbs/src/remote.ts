/**
 * The remote side of agentthumbs without drivers or native modules: protocol
 * types, MCP tools over any PhoneService, and the relay. Import this from
 * servers that relay phones but never touch one ("@appeeky/agentthumbs/remote").
 */
export * from "./protocol.js";
export { errorCode, fromWireError, InvocationError, toWireError } from "./errors.js";
export { canElicit, elicitApproval } from "./elicit.js";
export {
  downloadPackage,
  MAX_PACKAGE_BYTES,
  normalizeLocale,
  validatePrepare,
  type DownloadOptions,
  type PrepareInvocation,
  type PreparePlan,
} from "./prepare.js";
export {
  INSTRUCTIONS,
  registerPhoneTools,
  toToolResult,
  VERSION,
  type PhoneService,
  type RegisterPhoneToolsOptions,
  type ToolHost,
} from "./tools.js";
export {
  CLOSE_DISCONNECTED,
  DEFAULT_TENANT,
  RelayHub,
  runRelay,
  tokensMatch,
  type ConnectorInfo,
  type InvokeOptions,
  type RelayHubOptions,
  type RelayIdentity,
  type RelayServerOptions,
} from "./relay.js";
