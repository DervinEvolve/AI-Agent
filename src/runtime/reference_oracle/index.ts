export type {
  CandidateResolution,
  CitationCheck,
  CompareMode,
  ComparisonUnavailableReason,
  NotRunReason,
  OracleCoMount,
  OracleExecPort,
  OracleExecRequest,
  OracleExecResult,
  OracleExecRole,
  OracleHostSeams,
  OracleRefusalCode,
  OracleRunGate,
  OracleWorkspacePort,
  ProbeClassification,
  ProbeEntry,
  ProbeReferenceTool,
  ProbeReport,
  ProbeReportHeader,
  ProbeToolResult,
  ProbeVerdict,
  ReferenceBundle,
  ReferenceOracleConfig,
  RevealMode,
} from './types';
export { compareOutputs, normalizeTrimTrailingWhitespace, type CompareResult } from './compare';
export {
  ORACLE_LIMITS,
  ORACLE_RESULT_LABEL,
  OracleStartupError,
  checkProbeCitation,
  classifyProbeReference,
  createProbeReferenceTool,
  type OracleStartupCode,
} from './probe_tool';
export {
  ORACLE_BUNDLE_FILE,
  ORACLE_BUNDLE_TARGET,
  createDockerOracleExecPort,
  type DockerOracleOptions,
  type OracleDockerCli,
} from './docker_port';
export {
  ORACLE_REQUIRED_RUNTIME_SEAMS,
  referenceOracleMountStatus,
  type OracleMountStatus,
  type OracleRequiredRuntimeSeam,
} from './seams';
