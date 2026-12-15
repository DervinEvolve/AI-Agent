import { describe, expect, it } from "vitest";
import {
  CAP_TRAINED_SUPPORT_CHECKER_130_ID,
  LESSON_MODEL_ID,
  MAX_ANSWER_TOKENS,
  QUALIFICATION_HARNESS_ID,
  SUPPORT_LABELS,
  TrainedSupportCheckerNotInvocableError,
  capTrainedSupportChecker130,
  gradeLessonAnswer,
  invokeTrainedSupportChecker,
  isTrainedSupportCheckerMounted,
  overlapIsExpectedLabelVocabOnly,
} from "../cap_trained_support_checker_130";

describe("cap_trained_support_checker_130 registry row", () => {
  it("is exploratory, unqualified, and not invocable or mounted", () => {
    expect(capTrainedSupportChecker130.id).toBe(
      CAP_TRAINED_SUPPORT_CHECKER_130_ID,
    );
    expect(capTrainedSupportChecker130.status).toBe("exploratory");
    expect(capTrainedSupportChecker130.qualified).toBe(false);
    expect(capTrainedSupportChecker130.deployable).toBe(false);
    expect(capTrainedSupportChecker130.invocable).toBe(false);
    expect(capTrainedSupportChecker130.mounted).toBe(false);
    expect(capTrainedSupportChecker130.skill).toBe(false);
    expect(capTrainedSupportChecker130.improvementClaim).toBe(false);
    expect(capTrainedSupportChecker130.reliabilityClaim).toBe(false);
    expect(capTrainedSupportChecker130.description).toMatch(/not qualified/);
    expect(capTrainedSupportChecker130.description).toMatch(
      /not an improvement/,
    );
    expect(isTrainedSupportCheckerMounted()).toBe(false);
    expect(isTrainedSupportCheckerMounted(CAP_TRAINED_SUPPORT_CHECKER_130_ID)).toBe(
      false,
    );
  });

  it("does not store pass-band numbers and points at existing status docs", () => {
    const blob = JSON.stringify(capTrainedSupportChecker130);
    expect(blob).not.toMatch(/pass[- ]?band/i);
    expect(blob).not.toMatch(/\d+%/);
    expect(capTrainedSupportChecker130.relatedStatusDocs).toEqual([
      "docs/claim-support-preflight-blocker.md",
      "docs/held-candidate-pipeline-status.md",
    ]);
  });

  it("records that cap_checker_qualification_71 is absent and cannot mint a record", () => {
    const q = capTrainedSupportChecker130.qualification;
    expect(q.harnessId).toBe(QUALIFICATION_HARNESS_ID);
    expect(q.harnessId).toBe("cap_checker_qualification_71");
    expect(q.harnessPresent).toBe(false);
    expect(q.canMintQualificationRecord).toBe(false);
    expect(q.passingRecordMinted).toBe(false);
  });

  it("pins the Qwen3.5-4B lesson and refuses invocation", () => {
    const lesson = capTrainedSupportChecker130.lesson;
    expect(lesson.modelId).toBe(LESSON_MODEL_ID);
    expect(lesson.modelId).toBe("Qwen/Qwen3.5-4B");
    expect(lesson.chatTemplateKwargs).toEqual({ enable_thinking: false });
    expect(lesson.maxAnswerTokens).toBe(MAX_ANSWER_TOKENS);
    expect(lesson.maxAnswerTokens).toBe(32);
    expect(lesson.answerScope).toBe("first_line");
    expect(lesson.thinksByDefault).toBe(true);
    expect(lesson.nothinkHonored).toBe(false);
    expect(lesson.templateHardcodesThinkOpen).toBe(true);
    expect(lesson.neverStripOrGuess).toBe(true);

    expect(() => invokeTrainedSupportChecker("p", "c")).toThrow(
      TrainedSupportCheckerNotInvocableError,
    );
  });

  it("limits expected overlap to the shared 3-way labels", () => {
    expect(capTrainedSupportChecker130.overlap.sharedLabelStrings).toEqual([
      ...SUPPORT_LABELS,
    ]);
    expect(capTrainedSupportChecker130.overlap.premisesDisjoint).toBe(true);
    expect(capTrainedSupportChecker130.overlap.numbersDisjoint).toBe(true);
    expect(
      capTrainedSupportChecker130.overlap.labelVocabOverlapIsNotLeakageWaiver,
    ).toBe(true);

    expect(
      overlapIsExpectedLabelVocabOnly({
        sharedStrings: ["supported", "contradicted", "insufficient"],
        sharedPremises: [],
        sharedNumbers: [],
      }),
    ).toBe(true);
    expect(
      overlapIsExpectedLabelVocabOnly({
        sharedStrings: ["supported"],
        sharedPremises: ["same premise"],
        sharedNumbers: [],
      }),
    ).toBe(false);
    expect(
      overlapIsExpectedLabelVocabOnly({
        sharedStrings: ["insufficient"],
        sharedPremises: [],
        sharedNumbers: ["42"],
      }),
    ).toBe(false);
    expect(
      overlapIsExpectedLabelVocabOnly({
        sharedStrings: ["supported", "extra-scenario"],
        sharedPremises: [],
        sharedNumbers: [],
      }),
    ).toBe(false);
  });
});

describe("gradeLessonAnswer", () => {
  it("accepts an exact first-line label and nothing else", () => {
    expect(gradeLessonAnswer("supported")).toEqual({
      ok: true,
      label: "supported",
    });
    expect(gradeLessonAnswer("contradicted\n")).toEqual({
      ok: true,
      label: "contradicted",
    });
    expect(gradeLessonAnswer("insufficient")).toEqual({
      ok: true,
      label: "insufficient",
    });
  });

  it("fails preamble and think tags without stripping or guessing", () => {
    expect(gradeLessonAnswer("<think>\nsupported")).toEqual({
      ok: false,
      reason: "preamble",
    });
    expect(gradeLessonAnswer("</think>\nsupported")).toEqual({
      ok: false,
      reason: "preamble",
    });
    expect(gradeLessonAnswer("/nothink\nsupported")).toEqual({
      ok: false,
      reason: "preamble",
    });
    expect(gradeLessonAnswer("supported extra")).toEqual({
      ok: false,
      reason: "preamble",
    });
    expect(gradeLessonAnswer(" supported")).toEqual({
      ok: false,
      reason: "preamble",
    });
    expect(gradeLessonAnswer("label: supported")).toEqual({
      ok: false,
      reason: "preamble",
    });
  });

  it("fails truncation and non-exact labels rather than completing them", () => {
    expect(gradeLessonAnswer("support", { truncated: true })).toEqual({
      ok: false,
      reason: "truncated",
    });
    expect(gradeLessonAnswer("supported", { truncated: true })).toEqual({
      ok: false,
      reason: "truncated",
    });
    expect(gradeLessonAnswer("support")).toEqual({
      ok: false,
      reason: "not_exact_label",
    });
    expect(gradeLessonAnswer("Supported")).toEqual({
      ok: false,
      reason: "not_exact_label",
    });
    expect(gradeLessonAnswer("")).toEqual({ ok: false, reason: "empty" });
    expect(gradeLessonAnswer("supported\nstill thinking")).toEqual({
      ok: false,
      reason: "multi_line_not_first_line_label",
    });
  });
});
