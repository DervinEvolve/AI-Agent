import { describe, expect, it } from 'vitest';
import { BASELINE_TASK_IDS } from '../eval_baseline_blocked';
import {
  CONTINUATION_GATE_FILES,
  CONTINUATION_REPORTER_TITLES,
  assessContinuationGate,
  casesFromReporterOutput,
  gateFile,
  type CommandResult,
  type ContinuationGateEvidence,
  type GateCaseEvidence,
  type GateFileEvidence,
} from '../live_smoke_continuation_gate';

const HEAD = 'cccccccccccccccccccccccccccccccccccccccc';

function passedCommand(stdout: string): CommandResult {
  return { exitCode: 0, timedOut: false, elapsedMs: 20, stdout, stderr: '' };
}

function passingEvidence(): ContinuationGateEvidence {
  const files = CONTINUATION_GATE_FILES.map((name): GateFileEvidence => {
    const stdout = CONTINUATION_REPORTER_TITLES.map((title) => ` \u2713 ${name} > suite > ${title}`).join('\n');
    return gateFile(name, passedCommand(stdout), casesFromReporterOutput(stdout));
  });
  return {
    testedSha: HEAD,
    headSha: HEAD,
    treeClean: true,
    files,
    requiredFiles: CONTINUATION_GATE_FILES.map((name): string => name),
    requiredCases: CONTINUATION_REPORTER_TITLES.map((name): string => name),
  };
}

describe('continuation gate policy (not a live score)', () => {
  it('keeps six unexecuted tasks and a null pass count even when the gate passes', () => {
    const decision = assessContinuationGate(passingEvidence());
    expect(decision.classification).toBe('passed');
    expect(decision.reason).toBeNull();
    expect(decision.score_available).toBe(false);
    expect(decision.pass_count).toBeNull();
    expect(decision.liveArmExecuted).toBe(false);
    expect(decision.testedSha).toBe(HEAD);
    expect(decision.tasks.map((task) => task.task_id)).toEqual([...BASELINE_TASK_IDS]);
    expect(decision.tasks).toHaveLength(6);
    for (const task of decision.tasks) expect(task.executed).toBe(false);
  });

  it('does not treat a planned run with a null exit as a pass', () => {
    const planned = CONTINUATION_GATE_FILES.map((name): GateFileEvidence =>
      gateFile(name, { exitCode: null, timedOut: false, elapsedMs: 0, stdout: '', stderr: '' }, []),
    );
    const decision = assessContinuationGate({
      testedSha: HEAD,
      headSha: HEAD,
      treeClean: true,
      files: planned,
      requiredFiles: [...CONTINUATION_GATE_FILES],
      requiredCases: [...CONTINUATION_REPORTER_TITLES],
    });
    expect(decision.classification).toBe('blocked');
    expect(decision.reason).toBe('could_not_run');
    expect(decision.score_available).toBe(false);
    expect(decision.pass_count).toBeNull();
  });

  it('matches reporter titles and rejects a source title the reporter did not emit', () => {
    const stdout = [
      ' \u2713 src/runtime/__tests__/cap_provider_transcript_106_matrix.test.ts > suite > verifies request serializer exports are defined and functions',
      ' \u00d7 src/runtime/__tests__/cap_provider_transcript_106_matrix.test.ts > suite > missing from required set',
    ].join('\n');
    const parsed = casesFromReporterOutput(stdout);
    expect(parsed.map((item): string => item.status)).toEqual(['passed', 'failed']);
    const files = [
      gateFile(CONTINUATION_GATE_FILES[0], passedCommand(stdout), parsed),
      gateFile(CONTINUATION_GATE_FILES[1], passedCommand(' \u2713 unrelated'), casesFromReporterOutput(' \u2713 unrelated')),
    ];
    const decision = assessContinuationGate({
      testedSha: HEAD,
      headSha: HEAD,
      treeClean: true,
      files,
      requiredFiles: [...CONTINUATION_GATE_FILES],
      requiredCases: ['verifies request serializer exports are defined and functions', 'not emitted by reporter'],
    });
    expect(decision.classification).toBe('blocked');
    expect(decision.reason).toBe('title_mismatch');
  });

  it('blocks a missing manifest file and a non-finite elapsed time', () => {
    const onlyOne = [passingEvidence().files[0]];
    expect(assessContinuationGate({ ...passingEvidence(), files: onlyOne }).reason).toBe('missing_file');
    const slow = passingEvidence().files.map((file, index): GateFileEvidence => ({
      name: file.name,
      exitCode: file.exitCode,
      timedOut: file.timedOut,
      elapsedMs: index === 0 ? Number.POSITIVE_INFINITY : file.elapsedMs,
      stdout: file.stdout,
      stderr: file.stderr,
      cases: file.cases.map((item): GateCaseEvidence => ({ name: item.name, status: item.status })),
    }));
    expect(assessContinuationGate({ ...passingEvidence(), files: slow }).reason).toBe('could_not_run');
  });
});
