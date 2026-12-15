import { describe, expect, it } from "vitest";
import {
  ANSWER_SCOPE,
  CAP_TRAINED_SUPPORT_CHECKER_130_ID,
  LESSON_MODEL_ID,
  MAX_ANSWER_TOKENS,
  QUALIFICATION_HARNESS_ID,
  SUPPORT_LABELS,
  TEMPLATE_HARDCODED_THINK_OPEN,
  TrainedSupportCheckerNotInvocableError,
  capTrainedSupportChecker130,
  gradeLessonAnswer,
  invokeTrainedSupportChecker,
  isTrainedSupportCheckerMounted,
  overlapIsExpectedLabelVocabOnly,
} from "../cap_trained_support_checker_130";

describe("gradeLessonAnswer first-line exact label", () => {
  it("accepts an exact one-word label and rejects preamble, truncation, and think tags", () => {
    expect(gradeLessonAnswer("supported", "supported")).toEqual({
      pass: true,
      graded: "supported",
      reason: "exact_label",
    });
    expect(gradeLessonAnswer("contradicted", "contradicted").pass).toBe(true);
    expect(gradeLessonAnswer("insufficient", "insufficient").pass).toBe(true);

    const think = `${TEMPLATE_HARDCODED_THINK_OPEN}\nsupported`;
    const gradedThink = gradeLessonAnswer(think, "supported");
    expect(gradedThink.pass).toBe(false);
    expect(gradedThink.graded).toBe(TEMPLATE_HARDCODED_THINK_OPEN);
    expect(gradedThink.reason).not.toBe("exact_label");

    expect(gradeLessonAnswer("The answer is supported", "supported").pass).toBe(
      false,
    );
    expect(gradeLessonAnswer("supported extra", "supported").pass).toBe(false);
    expect(gradeLessonAnswer("", "supported").pass).toBe(false);
    expect(gradeLessonAnswer("support", "supported").pass).toBe(false);
    expect(
      gradeLessonAnswer("SUPPORTED", "supported").pass,
    ).toBe(false);
  });

  it("never guesses a label when the first line is not the expected word", () => {
    for (const label of SUPPORT_LABELS) {
      const truncated = label.slice(0, 4);
      const result = gradeLessonAnswer(truncated, label);
      expect(result.pass).toBe(false);
      expect(result.graded).toBe(truncated);
      expect(SUPPORT_LABELS).not.toContain(result.graded);
    }
  });
});

describe("overlap and invocation guards", () => {
  it("treats only the shared 3-way vocabulary as expected overlap", () => {
    expect(SUPPORT_LABELS).toEqual([
      "supported",
      "contradicted",
      "insufficient",
    ]);
    expect(
      overlapIsExpectedLabelVocabOnly({
        shared: [...SUPPORT_LABELS],
        premises: [],
        numbers: [],
      }),
    ).toBe(true);
    expect(
      overlapIsExpectedLabelVocabOnly({
        shared: ["supported"],
        premises: ["same premise"],
        numbers: [],
      }),
    ).toBe(false);
    expect(
      overlapIsExpectedLabelVocabOnly({
        shared: [...SUPPORT_LABELS, "maybe"],
        premises: [],
        numbers: [],
      }),
    ).toBe(false);
    expect(
      overlapIsExpectedLabelVocabOnly({
        shared: [...SUPPORT_LABELS],
        premises: [],
        numbers: [32],
      }),
    ).toBe(false);
  });

  it("refuses invocation and stays unmounted regardless of caller identity", () => {
    expect(isTrainedSupportCheckerMounted()).toBe(false);
    expect(
      isTrainedSupportCheckerMounted(CAP_TRAINED_SUPPORT_CHECKER_130_ID),
    ).toBe(false);
    expect(isTrainedSupportCheckerMounted(QUALIFICATION_HARNESS_ID)).toBe(
      false,
    );

    expect(() =>
      invokeTrainedSupportChecker({
        premise: "The bill was 40.",
        claim: "The bill was 40.",
      }),
    ).toThrow(TrainedSupportCheckerNotInvocableError);

    try {
      invokeTrainedSupportChecker({
        premise: "p",
        claim: "c",
        asHarness: QUALIFICATION_HARNESS_ID,
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(TrainedSupportCheckerNotInvocableError);
      expect((err as Error).message.length).toBeGreaterThan(0);
    }
  });

  it("pins the lesson without storing a qualification or pass band", () => {
    expect(capTrainedSupportChecker130.id).toBe(
      CAP_TRAINED_SUPPORT_CHECKER_130_ID,
    );
    expect(capTrainedSupportChecker130.lesson.modelId).toBe(LESSON_MODEL_ID);
    expect(capTrainedSupportChecker130.lesson.maxAnswerTokens).toBe(
      MAX_ANSWER_TOKENS,
    );
    expect(capTrainedSupportChecker130.lesson.answerScope).toBe(ANSWER_SCOPE);
    expect(capTrainedSupportChecker130.lesson.nothinkHonored).toBe(false);
    expect(capTrainedSupportChecker130.lesson.thinksByDefault).toBe(true);
    expect(
      capTrainedSupportChecker130.lesson.chatTemplateKwargs.enable_thinking,
    ).toBe(false);
    expect(capTrainedSupportChecker130.qualificationRecord).toBeNull();
    expect(capTrainedSupportChecker130.qualified).toBe(false);
    expect(JSON.stringify(capTrainedSupportChecker130)).not.toMatch(/\d+%/);
  });
});
