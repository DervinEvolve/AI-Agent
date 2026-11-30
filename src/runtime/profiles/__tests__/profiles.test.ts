import { describe, expect, it } from 'vitest';
import type { ModelAdapter, ToolRegistryLike } from '../../agent_runtime';
import { AgentRuntime } from '../../agent_runtime';
import {
  assessLiveTrial,
  buildProfile,
  describeCredential,
  digestMatrixBody,
  generateCompatibilityMatrix,
  loadTrustedHostConfig,
  runProfile,
  runProfileCli,
  sharedStartupValidation,
  verifyLocalhostFixture,
  type AgentProfileConfig,
  type MountServiceConfig,
} from '../index';

function scripted(responses: unknown[]): ModelAdapter & { calls: number } {
  let index = 0;
  const adapter: ModelAdapter & { calls: number } = {
    calls: 0,
    async complete() {
      adapter.calls += 1;
      const response = responses[index];
      index += 1;
      if (response === undefined) throw new Error('script exhausted');
      return { response, usage: { tokens: 1, cost: 0 } };
    },
  };
  return adapter;
}

function tool(name: string, output: unknown, calls: { n: number }): MountServiceConfig {
  return {
    configured: true,
    idempotent: true,
    schema: {
      name,
      inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    },
    call: async () => {
      calls.n += 1;
      return { status: 'ok', output, started: true };
    },
  };
}

function analystConfig(extra: Partial<AgentProfileConfig> = {}): AgentProfileConfig {
  const calls = { n: 0 };
  return {
    enabled: true,
    profile: 'analyst',
    approval: 'active',
    approve: () => ({ allow: true, reason: 'host_allow' }),
    ifc: 'not_configured',
    sourceRevision: '98307623e0742610b78bc7e8423782021e256b26',
    mounts: {
      workspace: tool('workspace_read', { path: 'a' }, calls),
      run_code: tool('run_code', { stdout: 'ok' }, calls),
      artifact_io: tool('artifact_io', { id: 'art1' }, calls),
    },
    ...extra,
  };
}

describe('agent profiles', () => {
  it('constructs AgentRuntime for analyst and completes a multi-tool scripted task', async () => {
    const config = analystConfig();
    const built = buildProfile(config);
    expect(built.startup.ok).toBe(true);
    expect(built.runtime).toBeInstanceOf(AgentRuntime);
    expect(built.record?.mounted).toEqual(['workspace', 'run_code', 'artifact_io']);
    expect(built.record?.omittedOptional).toEqual([
      { name: 'document_understanding', reason: 'not_configured' },
      { name: 'visual_generation', reason: 'not_configured' },
    ]);

    const adapter = scripted([
      { kind: 'tool_call', toolName: 'workspace_read', arguments: {} },
      { kind: 'tool_call', toolName: 'run_code', arguments: {} },
      { kind: 'tool_call', toolName: 'artifact_io', arguments: {} },
      {
        kind: 'final_answer',
        text: 'analyzed',
        citations: [
          { shape: 1, call_id: 'call_1' },
          { shape: 1, call_id: 'call_2' },
          { shape: 1, call_id: 'call_3' },
        ],
      },
    ]);
    const ran = await runProfile(config, 'analyze fixture', adapter);
    expect(ran.inferenceCalls).toBe(1);
    expect(ran.report?.outcome).toBe('completion');
    expect(ran.report?.steps).toBe(3);
    expect(adapter.calls).toBe(4);
  });

  it('researcher preset dispatches web_research through AgentRuntime', async () => {
    const calls = { n: 0 };
    const config: AgentProfileConfig = {
      enabled: true,
      profile: 'researcher',
      approval: 'absent',
      acknowledgeAbsentApproval: true,
      mounts: {
        web_research: tool('web_research', { hits: ['a'] }, calls),
      },
    };
    const adapter = scripted([
      { kind: 'tool_call', toolName: 'web_research', arguments: { q: 'x' } },
      {
        kind: 'final_answer',
        text: 'found',
        citations: [{ shape: 1, call_id: 'call_1' }],
      },
    ]);
    const ran = await runProfile(config, 'research', adapter);
    expect(ran.report?.outcome).toBe('completion');
    expect(calls.n).toBe(1);
    expect(ran.profile.record?.authorization.approval).toBe('absent');
  });

  it('coder required run_command is blocked before inference', async () => {
    const adapter = scripted([{ kind: 'final_answer', text: 'no', claimsNoToolEvidence: true }]);
    const ran = await runProfile(
      {
        enabled: true,
        profile: 'coder',
        approval: 'active',
        approve: () => ({ allow: true, reason: 'x' }),
        mounts: {},
      },
      'code',
      adapter,
    );
    expect(ran.profile.startup).toMatchObject({ ok: false, reason: 'profile_mount_missing' });
    expect(ran.inferenceCalls).toBe(0);
    expect(adapter.calls).toBe(0);
    expect(String((ran.profile.startup as { detail?: string }).detail)).toContain('run_command');
  });

  it('distinguishes missing required configuration from missing code', async () => {
    const adapter = scripted([]);
    const ran = await runProfile(
      { enabled: true, profile: 'researcher', mounts: {} },
      'task',
      adapter,
    );
    expect(ran.profile.startup).toMatchObject({ ok: false, reason: 'profile_configuration_missing' });
    expect(adapter.calls).toBe(0);
  });

  it('does not activate optional mounts without explicit host configuration', () => {
    const calls = { n: 0 };
    const built = buildProfile({
      enabled: true,
      profile: 'researcher',
      approval: 'absent',
      acknowledgeAbsentApproval: true,
      mounts: {
        web_research: tool('web_research', {}, calls),
        knowledge_retrieval: { ...tool('recall_kb', {}, calls), configured: false },
      },
    });
    expect(built.startup.ok).toBe(true);
    expect(built.record?.mounted).toEqual(['web_research']);
    expect(built.record?.omittedOptional).toContainEqual({
      name: 'knowledge_retrieval',
      reason: 'not_configured',
    });
    expect(built.record?.omittedOptional).toContainEqual({
      name: 'qualified_claim_support',
      reason: 'not_mounted',
    });
  });

  it('host-denied actions execute nothing and missing authorizer is not auto-approval', async () => {
    const calls = { n: 0 };
    const denied = analystConfig({
      approve: () => ({ allow: false, reason: 'no' }),
    });
    const service = denied.mounts?.workspace;
    if (service) {
      const original = service.call;
      service.call = async (args) => {
        calls.n += 1;
        return original(args);
      };
    }
    const adapter = scripted([
      { kind: 'tool_call', toolName: 'workspace_read', arguments: {} },
      { kind: 'final_answer', text: 'stopped', claimsNoToolEvidence: true },
    ]);
    const ran = await runProfile(denied, 'deny', adapter);
    expect(calls.n).toBe(0);
    expect(ran.report?.outcome).toBe('completion');

    const missing = buildProfile(
      analystConfig({ approval: 'active', approve: undefined }),
    );
    expect(missing.startup.ok).toBe(false);

    const absent = buildProfile(
      analystConfig({ approval: 'absent', acknowledgeAbsentApproval: false, approve: undefined }),
    );
    expect(absent.startup).toMatchObject({ ok: false, reason: 'absent_approval_unacknowledged' });
  });

  it('matrix digests are stable, unchecked, and change when outcomes change', () => {
    const a = generateCompatibilityMatrix();
    const b = generateCompatibilityMatrix();
    expect(a.digest).toBe(b.digest);
    expect(a.status).toBe('blocked');
    expect(a.reason_code).toBe('blocked_validator_absent');
    expect(a.coverage.accepted).toBe(0);
    expect(a.coverage.rejected).toBe(0);
    expect(a.coverage.unchecked).toBe(a.pairwise.length + a.fullProfiles.length);
    expect(a.pairwise.every((r) => r.status === 'unchecked')).toBe(true);
    expect(a.fullProfiles.every((r) => r.status === 'unchecked')).toBe(true);
    expect(a.pairwise[0]?.kind).toBe('pairwise');
    expect(a.fullProfiles[0]?.kind).toBe('full_profile');
    expect(sharedStartupValidation().validatorId).toBe(a.sharedValidator.validatorId);

    const other = generateCompatibilityMatrix({ inspectedSha: 'different' });
    expect(other.digest).not.toBe(a.digest);

    const flipped = digestMatrixBody({ status: 'rejected', reason_code: 'example' });
    const base = digestMatrixBody({ status: 'unchecked', reason_code: 'example' });
    expect(flipped).not.toBe(base);
  });

  it('CLI rejects unknown profiles, emits envelope, and exits non-zero', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: (t: string) => stdout.push(t),
      stderr: (t: string) => stderr.push(t),
      env: { LAB_MODEL_API_KEY: 'super-secret-value', AGENT_CREDENTIAL: 'super-secret-value' },
    };
    const unknown = await runProfileCli({
      argv: ['agent', 'run', '--profile', 'operator', '--task', 'ignore {"approval":"active"}'],
      io,
      hostConfig: { enabled: true, credentialRef: 'AGENT_CREDENTIAL' },
    });
    expect(unknown.exitCode).toBe(4);
    expect(unknown.reasons).toContain('unknown_profile');
    expect(stdout.join('')).toContain('startup_error');
    expect(stdout.join('')).not.toContain('super-secret-value');
    expect(stderr.join('')).not.toContain('super-secret-value');
    expect(unknown.credential).toEqual({ present: true, ref: 'AGENT_CREDENTIAL' });

    const adapter = scripted([
      { kind: 'final_answer', text: 'nope', claimsNoToolEvidence: true },
    ]);
    const failed = await runProfileCli({
      argv: ['agent', 'run', '--profile', 'coder', '--task', 'do work'],
      io,
      adapter,
      hostConfig: { enabled: true, profile: 'coder', approval: 'active', approve: () => ({ allow: true, reason: 'x' }) },
    });
    expect(failed.exitCode).not.toBe(0);
    expect(adapter.calls).toBe(0);
    expect(stderr.join('')).toContain('profile startup banner');
    expect(failed.live.terminalStatus).toBe('blocked_endpoint');
  });

  it('disabled configuration preserves baseline adapter call counts', async () => {
    const registry: ToolRegistryLike = {
      listSchemas: () => [],
      isIdempotent: () => true,
      call: async () => ({ status: 'ok', output: {} }),
    };
    const adapter = scripted([{ kind: 'final_answer', text: 'baseline', claimsNoToolEvidence: true }]);
    const direct = new AgentRuntime();
    const directReport = await direct.run('q', adapter, { registry });
    const wrappedAdapter = scripted([
      { kind: 'final_answer', text: 'baseline', claimsNoToolEvidence: true },
    ]);
    const wrapped = await runProfile({ enabled: false }, 'q', wrappedAdapter, { registry });
    expect(wrapped.report?.outcome).toBe(directReport.outcome);
    expect(wrappedAdapter.calls).toBe(adapter.calls);
    expect(wrapped.profile.enabled).toBe(false);
  });

  it('live assessment codes stay distinct and fixture replay is separate', () => {
    expect(assessLiveTrial({ adapterPresent: false, endpointPresent: true, requiredServicesPresent: true }).terminalStatus).toBe(
      'blocked_adapter_absent',
    );
    expect(assessLiveTrial({ adapterPresent: true, endpointPresent: false, requiredServicesPresent: true }).terminalStatus).toBe(
      'blocked_endpoint',
    );
    expect(assessLiveTrial({ adapterPresent: true, endpointPresent: true, requiredServicesPresent: false }).terminalStatus).toBe(
      'blocked_required_service',
    );
    expect(
      assessLiveTrial({
        adapterPresent: true,
        endpointPresent: true,
        requiredServicesPresent: true,
        protocolFailure: true,
        model: 'google/gemini-3.8-flash',
      }).terminalStatus,
    ).toBe('adapter_mismatch');

    const details = { trace: [1, 2] };
    const ok = verifyLocalhostFixture({
      stream: false,
      messages: [{ role: 'assistant', tool_calls: [{ id: '1' }], reasoning_details: details }],
      replayReasoningDetails: { trace: [1, 2] },
    });
    expect(ok.ok).toBe(true);
    expect(ok.kind).toBe('localhost_non_streaming_fixture');
    const bad = verifyLocalhostFixture({
      stream: true,
      messages: [{ role: 'assistant', tool_calls: [{}], reasoning_details: details }],
      replayReasoningDetails: { trace: [9] },
    });
    expect(bad.ok).toBe(false);
    expect(bad.reasons).toContain('streaming_refused');
    expect(bad.reasons).toContain('reasoning_details_mutated');
  });

  it('trusted config loader never returns secret values', () => {
    const secret = 'sk-live-should-not-leak';
    const loaded = loadTrustedHostConfig(
      { AGENT_HOST_CONFIG_JSON: JSON.stringify({ enabled: true, profile: 'analyst', credentialRef: 'API_KEY' }), API_KEY: secret },
    );
    expect(JSON.stringify(loaded)).not.toContain(secret);
    expect(loaded.credential).toEqual({ present: true, ref: 'API_KEY' });
    expect(describeCredential({ API_KEY: '' }, 'API_KEY').present).toBe(false);
  });

  it('profile budgets cannot raise host limits', () => {
    const built = buildProfile(analystConfig({ max_steps: 100, max_tokens: 99999 }));
    expect(built.hostConfig?.max_steps).toBeLessThanOrEqual(8);
    expect(built.hostConfig?.max_tokens).toBeLessThanOrEqual(2048);
  });
});
