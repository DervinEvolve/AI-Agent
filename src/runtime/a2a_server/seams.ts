/**
 * Startup seam probe for cap_a2a_server_91.
 *
 * The published A2A v1.0.0 server must bind each caller to a real runtime
 * principal, reserve step/token/cost through a shared admission controller,
 * render inbound text through an existing untrusted-data seam, ingest data-mode
 * text through IFC, and cancel only through the host abort seam.
 *
 * None of those seams are exported from AgentRuntime or elsewhere on this
 * tree. This module records that fact. It does not invent substitutes.
 */

export const A2A_SERVER_REQUIRED_SEAMS = [
  'principal_binding',
  'shared_step_token_cost_admission',
  'untrusted_data_rendering',
  'ifc_source_ingestion',
  'host_abort',
] as const;

export type A2AServerRequiredSeam = (typeof A2A_SERVER_REQUIRED_SEAMS)[number];

export interface A2AServerSeamProbe {
  present: readonly A2AServerRequiredSeam[];
  missing: readonly A2AServerRequiredSeam[];
}

/**
 * Inspects the live runtime module surface. AgentRuntime exports a class with
 * a single `run(task, adapter, hostConfig)` method and no principal, admission,
 * untrusted-render, IFC, or abort members. Absence is the blocked condition.
 */
export function probeRuntimeSeams(runtimeModule: object): A2AServerSeamProbe {
  const bag = runtimeModule as Record<string, unknown>;
  const present: A2AServerRequiredSeam[] = [];
  const missing: A2AServerRequiredSeam[] = [];
  const markers: Record<A2AServerRequiredSeam, unknown> = {
    principal_binding: bag.bindPrincipal ?? bag.PrincipalBinding,
    shared_step_token_cost_admission: bag.admitProcessBudget ?? bag.SharedAdmission,
    untrusted_data_rendering: bag.renderUntrustedData ?? bag.UntrustedDataRenderer,
    ifc_source_ingestion: bag.ingestUntrustedSource ?? bag.IfcIngestion,
    host_abort: bag.abortRun ?? bag.HostAbort,
  };
  for (const name of A2A_SERVER_REQUIRED_SEAMS) {
    if (typeof markers[name] === 'function') present.push(name);
    else missing.push(name);
  }
  return { present, missing };
}
