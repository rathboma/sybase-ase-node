/**
 * A pure TypeScript driver for SAP (Sybase) Adaptive Server Enterprise,
 * speaking TDS 5.0 directly. Open a connection with {@link connect}, or
 * share connections with {@link createPool}. Errors are {@link AseError}s.
 *
 * @module sybase-ase-node
 */

export { type IconvLite, iconvLiteCodecs } from './charset/iconv-lite.ts';
export type { CharsetCodec, CodecHook } from './charset/index.ts';
export type { ConnectOptions, SessionOptions, TlsOptions } from './config.ts';
export {
  type Connection,
  type ConnectionEvents,
  type ConnectionState,
  connect,
} from './connection.ts';
export {
  type DebugEvent,
  type DebugHook,
  type DebugToken,
  type PacketEvent,
  QUERY_CHANNEL,
  type QueryTraceContext,
  type SkippedDebugToken,
  type StateEvent,
  type TokenEvent,
} from './diagnostics.ts';
export {
  AseError,
  type AseErrorCode,
  isAseError,
  ServerError,
  type ServerMessage,
} from './errors.ts';
export {
  type AcquireOptions,
  createPool,
  type Pool,
  type PoolConnectionError,
  type PoolErrorPhase,
  type PoolEvents,
  type PooledConnection,
  type PoolOptions,
  type PoolStats,
  type ReleaseMode,
  type ValidateMode,
} from './pool.ts';
export type { ParameterMetadata, PreparedStatement } from './prepared.ts';
export type { Capabilities } from './protocol/capabilities.ts';
export type {
  BatchOptions,
  BatchResult,
  BatchRowError,
  BeginTransactionOptions,
  ColumnsEvent,
  ComputeInfo,
  DoneEvent,
  ErrorMode,
  Execution,
  PingOptions,
  ProcedureOptions,
  ProcedureResult,
  QueryResult,
  RequestOptions,
  ResultEvent,
  ResultSet,
  ReturnStatusEvent,
  RollbackOptions,
  Row,
  RowEvent,
  RowMode,
  ServerMessageEvent,
  TransactionOptions,
} from './result.ts';
export type { ProcedureParams } from './session/procedure.ts';
export type { PasswordEncryption, ServerInfo, SessionState } from './session/session.ts';
export { IsolationLevel } from './session/transaction.ts';
export type { Params } from './sql/placeholders.ts';
export { type SqlTag, type Statement, sql } from './sql/statement.ts';
export type { SocketFactory, SocketOptions } from './transport/socket.ts';
export type { AseTypeName, ColumnMetadata, ComputeAggregate } from './types/column-metadata.ts';
export type {
  ParamTypeName,
  SqlType,
  SqlTypeFactory,
  SqlTypes,
  TypedParam,
} from './types/param-types.ts';
export type {
  BigintMode,
  DateTimeMode,
  DecimalMode,
  TimeZoneMode,
  TypeOptions,
} from './types/type-options.ts';
export { parseConnectionUrl } from './url.ts';
export { version } from './version.ts';
